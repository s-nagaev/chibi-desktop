<script lang="ts">
  /**
   * Composer (mockup `.composer`): auto-growing textarea, slash-command popup
   * with keyboard completion, model selector, context meter and send.
   * Backend-advertised commands gate the popup (design-doc §3.3); dispatch
   * goes through the chat chat (ordinary prompts, local `/clear`). The model
   * list is the backend catalog the screen passes down (never a local list).
   * Media capability adds the upload affordance: native picker → staged
   * uploads in the backend uploads dir → chips (copying/ready/error, per the
   * approved mockup) → `Request.attachments` on the send.
   */
  import { onMount } from 'svelte';
  import { ModelSelector } from '../../components';
  import {
    toGroupedModelOptions,
    totalModelOptions,
  } from '../../components/modelOptions';
  import { transport } from '../../transport';
  import {
    EVENT_UPLOAD_PROGRESS,
    EVENT_STT_MODEL_DOWNLOAD,
    type ModelEntry,
    type RequestAttachmentSpec,
  } from '../../transport/types';
  import type { ChatState } from './state.svelte';
  import { isLocalCommand, matchSlashCommands, parseSlash, SLASH_COMMANDS } from './slash';
  import {
    DictationController,
    appendTranscript,
    downloadLabel,
    formatElapsed,
  } from './dictation.svelte';
  import {
    MAX_ATTACHMENTS_PER_MESSAGE,
    MAX_REFERENCE_IMAGE_BYTES,
    basename,
    blobToBase64,
    buildRequestAttachments,
    canAddDescribeCopy,
    capErrorFor,
    createOffscreenSurface,
    guessMimeTypeFromName,
    kindFromMimeType,
    loadBitmap,
    needsDescribeCopy,
    renderDescribeCopy,
    wireEntryCount,
  } from './attachments';
  import type { ComposerAttachment } from './attachments';
  import {
    applyUploadProgress,
    findChip,
    newChipId,
    planComposerPick,
    updateChip,
  } from './composerAttachments';
  import ComposerAttachments from './ComposerAttachments.svelte';
  import ComposerSlashMenu from './ComposerSlashMenu.svelte';

  let {
    chat,
    models = [],
    advertised = [],
    disabled = false,
  }: {
    chat: ChatState;
    models?: ModelEntry[];
    advertised?: string[];
    /**
     * Read-only mode (split view): an inactive pane's composer cannot take
     * focus, send or dictate; clicking anywhere in the pane activates it
     * first (the shell wires that). The default keeps the classic behavior.
     */
    disabled?: boolean;
  } = $props();

  let value = $state('');
  let highlight = $state(-1);
  let textarea: HTMLTextAreaElement | undefined = $state();
  /** Esc pressed while the popup was open; typing again reopens it. */
  let dismissed = $state(false);
  /** The message's upload draft: one chip per staged file. */
  let attachments = $state<ComposerAttachment[]>([]);
  /** The native picker dialog is open; blocks a second invocation. */
  let picking = $state(false);
  /**
   * Describe-copy saves already committed to but not yet landed (their wire
   * entries appear only after `save_describe_copy` answers). Counted into
   * the describe-copy budget so concurrent renders cannot overshoot the
   * per-message wire cap.
   */
  let pendingCopies = 0;
  /**
   * Visible budget notice: pick rejections (the wire budget is full) or a
   * send-time invariant error. Never a silent drop.
   */
  let notice = $state<string | null>(null);

  // ---------------------------------------------------------------------
  // Dictation (STT chain task 7): mic button → capture → whisper → input.
  // The controller owns the idle/recording/transcribing state machine; the
  // composer registers the download-event listener and owns the insertion.
  // ---------------------------------------------------------------------
  const dictation = new DictationController();

  /** Transcript landing pad: append at the end of the draft, space-joined. */
  function insertTranscript(text: string): void {
    value = appendTranscript(value, text);
    autoGrow();
    textarea?.focus();
  }

  /** Determinate copy progress: the command streams the file in chunks and
   * emits `upload://progress`; the chip keyed by the picked path updates. */
  onMount(() => {
    const unlistenUpload = transport.on(EVENT_UPLOAD_PROGRESS, (event) => {
      attachments = applyUploadProgress(attachments, event);
    });
    const unlistenDownload = transport.on(EVENT_STT_MODEL_DOWNLOAD, (event) => {
      dictation.onDownloadEvent(event);
    });
    return () => {
      unlistenUpload();
      unlistenDownload();
      dictation.dispose();
    };
  });

  const matches = $derived(matchSlashCommands(value, advertised));
  const popupOpen = $derived(!dismissed && matches.length > 0 && value.startsWith('/'));
  const readyAttachments = $derived(attachments.filter((a) => a.state === 'ready'));
  const copyingCount = $derived(attachments.filter((a) => a.state === 'copying').length);
  /** Send waits for the in-flight copies: the metadata must be final. */
  const sendDisabled = $derived(
    copyingCount > 0 || (value.trim().length === 0 && readyAttachments.length === 0),
  );
  /** Meter always renders: 0k before the first response, the real value after. */
  const inputK = $derived(
    chat.lastUsage ? Math.max(1, Math.round((chat.lastUsage.inputTokens ?? 0) / 1000)) : 0,
  );

  /** Grouped by provider for the picker; value = model id, an unknown stored id stays. */
  const modelGroups = $derived(toGroupedModelOptions(models, chat.model));
  /** Honest selector state: loading, ready, or no catalog to offer. */
  const modelsState = $derived(
    !chat.modelsLoaded ? 'loading' : totalModelOptions(modelGroups) > 0 ? 'ready' : 'unsupported',
  );

  function autoGrow(): void {
    dismissed = false;
    if (!textarea) return;
    textarea.style.height = 'auto';
    textarea.style.height = `${Math.min(Math.max(textarea.scrollHeight, 24), 200)}px`;
  }

  function complete(name: string): void {
    value = `${name} `;
    highlight = -1;
    dismissed = false;
    textarea?.focus();
    autoGrow();
  }

  async function send(): Promise<void> {
    if (disabled) return;
    const text = value.trim();
    if (sendDisabled) return;
    if (isLocalCommand(text)) {
      chat.clearConversation();
      attachments = [];
      value = '';
      highlight = -1;
      notice = null;
      if (textarea) textarea.style.height = '';
      return;
    }
    let requestAttachments: RequestAttachmentSpec[] | null;
    try {
      requestAttachments = buildRequestAttachments(readyAttachments);
    } catch (err) {
      // Unreachable while the budget holds; if it ever fires, the user
      // learns instead of losing attachments silently.
      notice = err instanceof Error ? err.message : String(err);
      return;
    }
    const accepted = await chat.sendUserMessage(text, requestAttachments);
    // A failed submit keeps the draft (text + chips) so it can be retried;
    // an accepted send consumed the staged files (the backend renames them).
    if (accepted) {
      attachments = [];
      value = '';
      highlight = -1;
      notice = null;
      if (textarea) textarea.style.height = '';
    }
  }

  function onKeydown(event: KeyboardEvent): void {
    // A read-only (inactive pane) composer reacts to no keys at all: Escape
    // must never cancel another pane's in-flight request through it.
    if (disabled) return;
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      void send();
      return;
    }
    if (event.key === 'Escape') {
      if (popupOpen) {
        // Per the mockup: close the popup, keep the typed text.
        highlight = -1;
        dismissed = true;
      } else {
        void chat.cancel();
      }
      return;
    }
    if (!popupOpen) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      highlight =
        event.key === 'ArrowDown'
          ? (highlight + 1) % matches.length
          : (highlight - 1 + matches.length) % matches.length;
    } else if (event.key === 'Tab' && matches.length > 0) {
      event.preventDefault();
      const pick = highlight >= 0 ? matches[highlight] : matches[0];
      complete(pick.name);
    }
  }

  // ---------------------------------------------------------------------
  // Upload pipeline (media capability)
  // ---------------------------------------------------------------------

  /** Open the native picker and stage what comes back (dedup + budget aware). */
  async function pickFiles(): Promise<void> {
    if (picking || !chat.mediaEnabled) return;
    picking = true;
    notice = null;
    try {
      const paths = await transport.invoke('pick_upload_files', { title: 'Attach files' });
      if (paths.length === 0) return;
      const threadId = chat.ensureThreadId();
      const plan = planComposerPick(paths, attachments);
      if (plan.notice !== null) notice = plan.notice;
      for (const path of plan.accepted) {
        const entry: ComposerAttachment = {
          id: newChipId(),
          sourcePath: path,
          filename: basename(path),
          kind: 'file',
          state: 'copying',
        };
        attachments = [...attachments, entry];
        void stageEntry(entry, threadId);
      }
    } catch {
      // A failed picker round leaves the draft untouched; the next click retries.
    } finally {
      picking = false;
    }
  }

  /** Copy one pick into the backend uploads dir, then classify + cap-check. */
  async function stageEntry(entry: ComposerAttachment, threadId: string): Promise<void> {
    try {
      const staged = await transport.invoke('stage_upload', {
        sourcePath: entry.sourcePath,
        threadId,
      });
      const current = findChip(attachments, entry.id);
      if (!current || current.state !== 'copying') {
        // Removed while copying: the staged copy is orphaned, so discard it.
        void discardStaged(staged.path);
        return;
      }
      const mimeType = guessMimeTypeFromName(entry.filename);
      const kind = kindFromMimeType(mimeType);
      const capError = capErrorFor(kind, staged.size);
      if (capError !== null) {
        await discardStaged(staged.path);
        attachments = updateChip(attachments, entry.id, { state: 'error', error: capError });
        return;
      }
      attachments = updateChip(attachments, entry.id, { state: 'ready', staged, mimeType, kind });
      if (kind === 'image') void loadPreview(entry.id, staged.path);
      if (needsDescribeCopy(mimeType, staged.size)) {
        void makeDescribeCopy(entry.id, entry.filename, staged.path, threadId);
      }
    } catch (err) {
      if (findChip(attachments, entry.id)) {
        attachments = updateChip(attachments, entry.id, { state: 'error', error: String(err) });
      }
    }
  }

  /** Render the downscaled ≤10 MB jpeg copy of an oversized image. */
  async function makeDescribeCopy(
    id: string,
    filename: string,
    stagedPath: string,
    threadId: string,
  ): Promise<void> {
    try {
      // The synthetic copy shares the per-message wire budget with the
      // chips (the backend counts raw entries): skip the work when it
      // cannot fit, and re-check right before the save so concurrent
      // renders (tracked by `pendingCopies`) cannot overshoot the cap.
      if (!canAddDescribeCopy(wireEntryCount(attachments), pendingCopies)) return;
      const assetUri = await transport.invoke('attachment_asset_uri', { path: stagedPath });
      const bitmap = await loadBitmap(assetUri);
      const blob = await renderDescribeCopy(
        bitmap,
        MAX_REFERENCE_IMAGE_BYTES,
        createOffscreenSurface,
      );
      bitmap.close();
      // Silent degradation per the vision contract: no fitting copy → the
      // image attaches without a description; never an error chip.
      if (!blob || !findChip(attachments, id)) return;
      if (!canAddDescribeCopy(wireEntryCount(attachments), pendingCopies)) return;
      pendingCopies += 1;
      try {
        const dataBase64 = await blobToBase64(blob);
        const copy = await transport.invoke('save_describe_copy', {
          threadId,
          dataBase64,
          filename,
        });
        if (findChip(attachments, id)) {
          attachments = updateChip(attachments, id, {
            describeCopy: { path: copy.path, size: copy.size },
          });
        } else {
          // The chip was removed while the save was in flight: discard the
          // landing copy too (no orphaned files in the uploads dir).
          void discardStaged(copy.path);
        }
      } finally {
        pendingCopies -= 1;
      }
    } catch {
      // Degrade silently: the upload keeps its original bytes.
    }
  }

  /** Image chip thumbnail: the asset URI of the staged copy. */
  async function loadPreview(id: string, stagedPath: string): Promise<void> {
    try {
      const uri = await transport.invoke('attachment_asset_uri', { path: stagedPath });
      attachments = updateChip(attachments, id, { previewUrl: uri });
    } catch {
      // No thumbnail: the icon renders instead.
    }
  }

  /** Retry a failed copy: re-stage from the same picked source. */
  function retry(entry: ComposerAttachment): void {
    if (entry.state !== 'error') return;
    // The retry turns the chip back into a live wire entry: refused when the
    // budget is already full (the other chips hold every slot).
    if (wireEntryCount(attachments) >= MAX_ATTACHMENTS_PER_MESSAGE) {
      notice = `at most ${MAX_ATTACHMENTS_PER_MESSAGE} attachments per message`;
      return;
    }
    notice = null;
    const threadId = chat.ensureThreadId();
    attachments = updateChip(attachments, entry.id, { state: 'copying', error: undefined });
    void stageEntry(entry, threadId);
  }

  /** Remove a chip before send; staged (or later landing) copies are discarded. */
  function remove(entry: ComposerAttachment): void {
    const stagedPath = entry.staged?.path;
    const copyPath = entry.describeCopy?.path;
    attachments = attachments.filter((a) => a.id !== entry.id);
    notice = null;
    if (stagedPath) void discardStaged(stagedPath);
    if (copyPath) void discardStaged(copyPath);
  }

  async function discardStaged(path: string): Promise<void> {
    try {
      await transport.invoke('discard_upload', { path });
    } catch {
      // Cleanup is best effort; the backend never reads unregistered files.
    }
  }

  const hint = $derived.by(() => {
    const parsed = parseSlash(value);
    if (!parsed) return null;
    return SLASH_COMMANDS.find((cmd) => cmd.name === parsed.name) ?? null;
  });
</script>

<div class="composer">
  {#if popupOpen}
    <ComposerSlashMenu {matches} {highlight} onselect={complete} />
  {/if}

  <div class="composer-box">
    {#if attachments.length > 0}
      <ComposerAttachments {attachments} onretry={retry} onremove={remove} />
    {/if}
    <textarea
      bind:this={textarea}
      bind:value
      rows="1"
      placeholder={disabled ? 'Click this pane to type…' : 'Message chibi…  ( / for commands )'}
      aria-label="Message input"
      data-testid="composer-input"
      {disabled}
      oninput={autoGrow}
      onkeydown={onKeydown}
    ></textarea>
    <div class="composer-row" data-testid="composer-models" data-models-state={modelsState}>
      {#if chat.mediaEnabled}
        <button
          type="button"
          class="attach-btn"
          title="Attach file"
          aria-label="Attach file"
          disabled={picking || disabled}
          onclick={() => void pickFiles()}
          data-testid="attach-btn"
        >
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="M13 7.5l-4.6 4.6a3.4 3.4 0 01-4.8-4.8l5-5a2.3 2.3 0 013.2 3.2l-4.9 5a1.2 1.2 0 01-1.7-1.7L9.4 4.6" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>
        </button>
      {/if}
      <ModelSelector
        bind:value={chat.model}
        groups={modelGroups}
        label="Model"
        id="composer-model-select"
        disabled={disabled || totalModelOptions(modelGroups) === 0}
      />
      <button
        type="button"
        class="refresh-btn"
        class:busy={chat.modelsFetching}
        title="Refresh model list"
        aria-label="Refresh model list"
        disabled={chat.modelsFetching || disabled}
        onclick={() => void chat.refreshModels()}
        data-testid="models-refresh-btn"
      >
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M3 12a9 9 0 0 1 15.3-6.4L21 8" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/><path d="M21 3v5h-5" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>
      </button>
      <div class="composer-right">
        <span class="context-meter" data-testid="context-meter">
          <b>{inputK}k</b>
          {#if chat.lastUsage?.contextWindow}
            / {Math.round(chat.lastUsage.contextWindow / 1000)}k context
          {/if}
        </span>
        {#if dictation.phase === 'recording'}
          <span class="mic-timer" data-testid="dictation-timer" aria-live="off">
            {formatElapsed(dictation.elapsedSeconds)}
          </span>
        {/if}
        <button
          type="button"
          class="mic-btn"
          class:recording={dictation.phase === 'recording'}
          class:busy={dictation.phase === 'transcribing'}
          title={dictation.phase === 'recording'
            ? 'Stop recording and transcribe'
            : dictation.phase === 'transcribing'
              ? 'Transcribing…'
              : 'Dictate (click to record, click again to stop)'}
          aria-label={dictation.phase === 'recording'
            ? 'Stop recording and transcribe'
            : dictation.phase === 'transcribing'
              ? 'Transcribing'
              : 'Dictate'}
          aria-busy={dictation.phase === 'transcribing'}
          disabled={disabled || (dictation.phase === 'idle' && chat.inFlight)}
          onclick={() => void dictation.toggle(insertTranscript)}
          data-testid="dictation-btn"
        >
          {#if dictation.phase === 'transcribing'}
            <span class="mic-spin" aria-hidden="true"></span>
          {:else}
            <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true"><rect x="5.5" y="1.5" width="5" height="8.5" rx="2.5" stroke="currentColor" stroke-width="1.3"/><path d="M3 7.5a5 5 0 0 0 10 0M8 12.5v2" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>
          {/if}
        </button>
        <button
        type="button"
        class="send-btn"
        title="Send (Enter)"
        aria-label="Send"
        disabled={sendDisabled || disabled}
        onclick={() => void send()}
        data-testid="send-btn"
      >
        <svg width="14" height="14" viewBox="0 0 14 14" fill="none"><path d="M7 12V2M7 2L2.5 6.5M7 2l4.5 4.5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>
        </button>
      </div>
    </div>
  </div>

  {#if notice}
    <p class="composer-notice" role="alert" data-testid="composer-notice">{notice}</p>
  {/if}

  {#if dictation.notice}
    <p class="composer-notice dictation-notice" role="status" data-testid="dictation-notice">
      {dictation.notice}
      {#if dictation.offerDownload}
        <button
          type="button"
          class="dictation-download"
          disabled={dictation.downloading}
          onclick={() => void dictation.download()}
          data-testid="dictation-download"
        >
          Download model
        </button>
      {/if}
      {#if dictation.downloading}
        <span class="dictation-dl-progress">{downloadLabel(dictation.downloadProgress)}</span>
      {/if}
    </p>
  {/if}

  {#if hint}
    <p class="composer-hint" data-testid="slash-hint">{hint.name}: {hint.desc}</p>
  {:else}
    <p class="composer-hint">
      <span class="kbd">Enter</span> send &nbsp;&middot;&nbsp;
      <span class="kbd">Shift &#8679;</span>+<span class="kbd">Enter</span> newline &nbsp;&middot;&nbsp;
      <span class="kbd">Esc</span> interrupt
    </p>
  {/if}
</div>

<style>
  .composer {
    max-width: 780px;
    margin: 0 auto;
    position: relative;
  }

  .composer-box {
    border: 1px solid var(--border-strong);
    border-radius: var(--r-lg);
    background: var(--bg-input);
    transition: border-color 0.12s ease, box-shadow 0.12s ease;
  }

  .composer-box:focus-within {
    border-color: var(--accent);
    box-shadow: 0 0 0 3px var(--accent-dim);
  }

  textarea {
    display: block;
    width: 100%;
    resize: none;
    border: none;
    background: transparent;
    padding: var(--sp-3) var(--sp-4) var(--sp-2);
    font-family: var(--font-sans);
    font-size: var(--fs-md);
    line-height: 1.5;
    color: var(--text-primary);
    max-height: 200px;
    min-height: 24px;
  }

  textarea:focus {
    outline: none;
  }

  textarea::placeholder {
    color: var(--text-faint);
  }

  .composer-row {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    padding: 0 var(--sp-2) var(--sp-2) var(--sp-3);
  }

  .composer-right {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    margin-left: auto;
  }

  .context-meter {
    font-family: var(--font-mono);
    font-size: var(--fs-xs);
    color: var(--text-faint);
  }

  .context-meter b {
    color: var(--text-muted);
    font-weight: 500;
  }

  .refresh-btn {
    display: grid;
    place-items: center;
    width: 24px;
    height: 24px;
    flex: none;
    border: 1px solid transparent;
    border-radius: var(--r-full);
    background: transparent;
    color: var(--text-faint);
    cursor: pointer;
    transition: color 0.12s ease, border-color 0.12s ease;
  }

  .refresh-btn:hover:not(:disabled) {
    color: var(--text-primary);
    border-color: var(--border);
  }

  .refresh-btn:disabled {
    cursor: default;
    opacity: 0.4;
  }

  .refresh-btn.busy svg {
    animation: refresh-spin 0.8s linear infinite;
  }

  @keyframes refresh-spin {
    to {
      transform: rotate(360deg);
    }
  }

  .send-btn {
    display: grid;
    place-items: center;
    width: 32px;
    height: 32px;
    flex: none;
    border-radius: var(--r-md);
    background: var(--accent);
    color: var(--accent-ink);
    transition: background 0.12s ease, opacity 0.12s ease;
  }

  .send-btn:hover {
    background: var(--accent-hover);
  }

  .send-btn:disabled {
    opacity: 0.4;
    cursor: default;
  }

  .composer-hint {
    margin: var(--sp-2) auto 0;
    text-align: center;
    font-size: var(--fs-xs);
    color: var(--text-faint);
  }

  /* Budget notice (pick rejections, send-time invariant error). */
  .composer-notice {
    margin: var(--sp-2) auto 0;
    text-align: center;
    font-size: var(--fs-xs);
    color: var(--danger);
  }

  /* Dictation mic button (same family as the attach/refresh actions). */
  .mic-btn {
    display: grid;
    place-items: center;
    width: 26px;
    height: 26px;
    flex: none;
    border: 1px solid transparent;
    border-radius: var(--r-sm);
    background: transparent;
    color: var(--text-faint);
    cursor: pointer;
    transition: color 0.12s ease, border-color 0.12s ease;
  }

  .mic-btn:hover:not(:disabled) {
    color: var(--text-primary);
    background: var(--bg-elevated);
  }

  .mic-btn:disabled {
    cursor: default;
    opacity: 0.4;
  }

  /* Recording state: red with a soft pulse; the elapsed timer sits beside it. */
  .mic-btn.recording {
    color: var(--danger);
    border-color: var(--danger-border);
    animation: mic-pulse 1.4s ease-in-out infinite;
  }

  @keyframes mic-pulse {
    0%,
    100% {
      box-shadow: 0 0 0 0 var(--danger-bg);
    }
    50% {
      box-shadow: 0 0 0 3px var(--danger-bg);
    }
  }

  .mic-timer {
    font-family: var(--font-mono);
    font-size: var(--fs-xs);
    color: var(--danger);
    flex: none;
  }

  /* Transcribing state: spinner in the button, same ring as the copy chips. */
  .mic-btn.busy {
    color: var(--accent-text);
    cursor: default;
  }

  .mic-spin {
    width: 12px;
    height: 12px;
    border-radius: var(--r-full);
    border: 2px solid var(--accent-dim);
    border-top-color: var(--accent);
    animation: mic-spin 0.9s linear infinite;
  }

  @keyframes mic-spin {
    to {
      transform: rotate(360deg);
    }
  }

  .dictation-notice {
    color: var(--text-muted);
  }

  .dictation-download {
    margin-left: var(--sp-2);
    padding: 1px 8px;
    font-size: var(--fs-xs);
    border: 1px solid var(--border-strong);
    border-radius: var(--r-sm);
    background: var(--bg-elevated);
    color: var(--text-primary);
    cursor: pointer;
  }

  .dictation-download:hover:not(:disabled) {
    border-color: var(--accent);
  }

  .dictation-download:disabled {
    cursor: default;
    opacity: 0.5;
  }

  .dictation-dl-progress {
    margin-left: var(--sp-2);
    font-family: var(--font-mono);
    font-size: 10px;
    color: var(--text-faint);
  }

  /* Attach button (mockup `.attach-btn`, first in the composer row). */
  .attach-btn {    display: grid;
    place-items: center;
    width: 26px;
    height: 26px;
    flex: none;
    border: 1px solid transparent;
    border-radius: var(--r-sm);
    background: transparent;
    color: var(--text-faint);
    cursor: pointer;
    transition: color 0.12s ease, border-color 0.12s ease;
  }

  .attach-btn:hover:not(:disabled) {
    color: var(--text-primary);
    background: var(--bg-elevated);
  }

  .attach-btn:disabled {
    cursor: default;
    opacity: 0.4;
  }
</style>
