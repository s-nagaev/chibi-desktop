<script lang="ts">
  /**
   * One split view pane (the old single `.main` of ChatScreen): topbar with
   * the thread title, cwd chip and close button, the scroll-pinned
   * transcript, subagent panel, lost-request banner, activity line and the
   * composer. Everything here is per-chat: the pane owns its own context
   * menu, forward dialog and playback queue registration, driven by the
   * `chat` prop (a `ChatState` created and attached by the split view store).
   * The pane performs no global startup side effects: the shell runs those
   * once against the first pane after `restore()`.
   */
  import { onDestroy } from 'svelte';
  import { connection } from '../../stores/connection.svelte';
  import { playback, type PlaybackQueueEntry } from '../../stores/playback.svelte';
  import { transport } from '../../transport';
  import { asCmdError } from '../../transport/types';
  import PlaybackWidget from '../../components/PlaybackWidget.svelte';
  import MessageBubble from './MessageBubble.svelte';
  import MessageActions from './MessageActions.svelte';
  import MessageContextMenu from './MessageContextMenu.svelte';
  import ForwardDialog from './ForwardDialog.svelte';
  import SubagentPanel from './SubagentPanel.svelte';
  import Composer from './Composer.svelte';
  import { toStoredAttachment } from './media';
  import type { AttachmentView } from './media';
  import { payloadFromAttachment, type ForwardPayload } from './forward';
  import type { ChatMessage, ChatState } from './state.svelte';
  import { formatToolArgs } from './toolArgs';
  import { audioTracksInMessageOrder } from './audioQueue';
  import { rawSelectedTextIn, selectedTextIn } from './selection';
  import { speech } from '../../lib/speech.svelte';
  import { appSettings } from '../../stores/settings.svelte';
  import { splitView } from './splitView.svelte';

  let {
    chat,
    active,
    canClose,
    width,
    restoreSidebar,
    onRestoreSidebar,
    onActivate,
    onClose,
    onHideRequest,
  }: {
    chat: ChatState;
    /** The active pane owns the composer, Esc and the playback queue. */
    active: boolean;
    /** The close button shows only while more than one pane is open. */
    canClose: boolean;
    /** Fixed px width the store rebalanced for this pane (always >= its floor). */
    width: number;
    /** The leftmost pane hosts the sidebar restore button while it is hidden. */
    restoreSidebar: boolean;
    /** Show the sidebar again (the restore button's click). */
    onRestoreSidebar: () => void;
    onActivate: () => void;
    onClose: () => void;
    /** Ask the shell to confirm hiding the message (shell-owned dialog). */
    onHideRequest: (message: ChatMessage) => void;
  } = $props();

  // Backend-advertised slash commands (detection, not assumption, §3.3).
  const advertised = $derived(connection.ready?.commands ?? []);

  /**
   * Master-activity v1 slot (§8.3): the primary source is the latest open
   * `tool_event` start (name + formatted args); the honest status/subagent
   * text is the fallback when no tool is running. No fake names: the line
   * only ever reports what the stream actually delivered. Subagents that
   * outlive the main turn keep the line up too (Bug B): with no request in
   * flight but running rows in the panel, the turn is not idle.
   */
  type Activity = { kind: 'tool'; name: string; args: string } | { kind: 'status'; text: string };

  const activity = $derived.by<Activity | null>(() => {
    const tool = chat.inFlight ? chat.activeTool : null;
    if (tool) return { kind: 'tool', name: tool.name, args: formatToolArgs(tool.args) };
    const running = chat.subagentSummary.running;
    if (running > 0) {
      return {
        kind: 'status',
        text: chat.inFlight
          ? `Generating \u00b7 ${running} subagents running`
          : `${running} subagent${running === 1 ? '' : 's'} running`,
      };
    }
    return chat.inFlight ? { kind: 'status', text: 'Generating\u2026' } : null;
  });

  let conversation: HTMLElement | undefined = $state();
  /** The transcript content element: its height settles after the first paint. */
  let transcript: HTMLElement | undefined = $state();

  /** Distance from the bottom (px) that still counts as "reading the newest". */
  const NEAR_BOTTOM = 40;

  /** True while the view follows the newest content; false once the user scrolls up. */
  let pinned = $state(true);
  /** User-turn count and thread as of the last effect run (own-send detection). */
  let userTurns = -1;
  let lastThreadId = '';

  function isNearBottom(el: HTMLElement): boolean {
    return el.scrollHeight - el.scrollTop - el.clientHeight <= NEAR_BOTTOM;
  }

  // A cheap, passive proximity probe: the reader's position decides whether
  // arriving content is allowed to move the viewport.
  $effect(() => {
    const el = conversation;
    if (!el) return;
    const onScroll = (): void => {
      pinned = isNearBottom(el);
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    onScroll();
    return () => el.removeEventListener('scroll', onScroll);
  });

  // Keep the newest content in view while messages arrive or stream, but only
  // when the reader is at/near the bottom. A prompt this user just sent always
  // scrolls; streaming deltas never yank a scrolled-up reading position.
  $effect(() => {
    const messages = chat.messages;
    const last = messages[messages.length - 1];
    const threadId = chat.threadId;
    void messages.length;
    void last?.content.length;
    // A `tool_event` start/end reassigns the message's `toolCalls` list
    // without touching `content`, so track it: a tool-call block grows the
    // transcript exactly like a streaming delta does.
    void last?.toolCalls;
    if (!conversation) return;

    const turns = messages.reduce((n, m) => n + (m.role === 'user' ? 1 : 0), 0);
    const ownSend = turns > userTurns;
    // A different thread (or a loaded conversation) always opens at the bottom.
    const switched = threadId !== lastThreadId;
    userTurns = turns;
    lastThreadId = threadId;
    // The switch itself lands the viewport at the bottom, so following the
    // newest content re-arms with the switch: a scrolled-up reading position
    // in the outgoing thread must not suppress the anchor in the new one
    // (including before the switch scroll fires its own scroll event).
    if (switched) pinned = true;

    if (ownSend || switched || pinned) {
      // A divider drag rewraps the transcript every frame; the drag's own
      // end-of-drag re-anchor (below) lands the viewport once at the end
      // instead of fighting the rewrap with a write per frame.
      if (!splitView.resizing) conversation.scrollTop = conversation.scrollHeight;
    }
  });

  // A divider drag suppresses the per-frame re-anchors above; when it ends,
  // a pane that was pinned to the bottom lands on the newest content once.
  let wasPaneDragResizing = false;
  $effect(() => {
    const resizing = splitView.resizing;
    const dragEnded = wasPaneDragResizing && !resizing;
    wasPaneDragResizing = resizing;
    if (dragEnded && pinned && conversation) {
      conversation.scrollTop = conversation.scrollHeight;
    }
  });

  // Media blocks and rendered rich content (lazy images, video posters,
  // mermaid diagrams, highlighted code) learn their real height only after
  // the first paint: the bottom scroll fired by the thread switch lands on a
  // shorter document, and the growth below it leaves the reader stranded in
  // the middle of the history (media-heavy chats open mid-history). A
  // transcript resize re-anchors the viewport to the end while the reader is
  // pinned; a scrolled-up reading position is never moved. The observer
  // watches the content element, not the scroller, so moving `scrollTop`
  // (which changes no content height) cannot loop the observer. While a
  // divider drag runs, the re-anchor is suspended: the drag rewraps every
  // message each frame, and a per-frame `scrollTop` write against that
  // rewrap only produces scroll ping-pong (the end-of-drag re-anchor above
  // lands the viewport once when the drag finishes).
  $effect(() => {
    const el = transcript;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (splitView.resizing) return;
      if (pinned && conversation) conversation.scrollTop = conversation.scrollHeight;
    });
    observer.observe(el);
    return () => observer.disconnect();
  });

  // --- Audio auto-advance queue (global playback) ---
  // The ordered audio list of this pane's thread, registered with the
  // playback store while the pane is active: the single global channel
  // follows the pane the user is working in. The store advances to the next
  // track on a natural audio end; a video never queues. The registration
  // re-runs when the messages (or their attachments) change and when the
  // channel clears (a stop() wipes the queue state), so the open thread's
  // list stays current. Resolutions are per-path cached in the state, so the
  // re-runs cost no extra command round trips. A stale run (a thread switch
  // or a newer registration while one is in flight) is dropped by token.
  let queueToken = 0;
  $effect(() => {
    const chatId = chat.threadId;
    const tracks = audioTracksInMessageOrder(chat.messages);
    void playback.src;
    if (!active) return;
    if (chatId === '') return;
    const token = ++queueToken;
    void (async () => {
      const entries: PlaybackQueueEntry[] = [];
      for (const view of tracks) {
        const uri = view.source === 'url' ? view.payload : await chat.assetUri(view.payload);
        if (token !== queueToken) return;
        if (uri !== null) entries.push({ src: uri, label: view.filename });
      }
      playback.setQueue(chatId, entries);
    })();
  });

  // --- Message context menu and per-message actions (delete / forward) ---

  let menuMessage = $state<ChatMessage | null>(null);
  let menuX = $state(0);
  let menuY = $state(0);
  /**
   * The text highlighted inside the bubble when the menu opened: the raw
   * capture feeds the Copy / Copy as Markdown items (line breaks preserved),
   * the whitespace-collapsed capture arms "Read aloud" (plan task 3). Both
   * are empty when nothing is selected inside the bubble.
   */
  let menuSelection = $state('');
  let menuReadSelection = $state('');

  // Delegated on the transcript (a JS listener, like the scroll probe): any
  // right-click inside a bubble opens the menu at the cursor; right-clicks
  // elsewhere keep the native menu. A right-click on one attachment
  // (`[data-att-payload]`, tagged by MessageBubble) additionally arms the
  // single-file forward action for that attachment.
  function handleMessageContextMenu(event: MouseEvent): void {
    const target = event.target as Element | null;
    const bubble = target?.closest('[data-msg-id]');
    if (bubble === null || bubble === undefined) return;
    const message = chat.messages.find((m) => m.id === bubble.getAttribute('data-msg-id'));
    if (message === undefined) return;
    event.preventDefault();
    const tag = target?.closest('[data-att-payload]');
    menuAttachment =
      tag !== null && tag !== undefined
        ? (message.attachments?.find(
            (v) =>
              v.payload === tag.getAttribute('data-att-payload') &&
              v.filename === tag.getAttribute('data-att-filename'),
          ) ?? null)
        : null;
    menuMessage = message;
    menuX = event.clientX;
    menuY = event.clientY;
    const selection = typeof window !== 'undefined' ? window.getSelection() : null;
    menuSelection = rawSelectedTextIn(selection, bubble);
    menuReadSelection = selectedTextIn(selection, bubble);
  }

  function closeMessageMenu(): void {
    menuMessage = null;
    menuAttachment = null;
    menuSelection = '';
    menuReadSelection = '';
  }

  /** Speak the selection captured with the open menu (voice/rate from the app settings). */
  function speakSelection(): void {
    if (menuReadSelection === '') return;
    speech.speak(menuReadSelection, {
      voice: appSettings.settings?.ttsVoice ?? '',
      rate: appSettings.settings?.ttsRate ?? 1,
    });
    closeMessageMenu();
  }

  // --- Forward a chat message into a collection (desktop-local) ------------
  // The dialog itself is shared (`ForwardDialog`); both the context menu and
  // the per-message action row surface the same entry through it.

  let forwardPayload = $state<ForwardPayload | null>(null);

  /**
   * The attachment the open context menu was triggered on (right-click on one
   * media block), if any: it arms the single-file forward action.
   */
  let menuAttachment = $state<AttachmentView | null>(null);

  /** Snapshot a `ChatMessage` + its origin into a reusable forward payload. */
  function payloadFromMessage(message: ChatMessage): ForwardPayload {
    return {
      messageId: message.id,
      role: message.role,
      content: message.content,
      createdAt: message.createdAt,
      model: message.model,
      thoughts: message.thoughts,
      toolCalls: message.toolCalls?.length
        ? message.toolCalls.map((call) => ({
            id: call.id,
            name: call.name,
            args: call.args ?? null,
            ok: call.ok ?? null,
            resultPreview: call.resultPreview ?? null,
            running: call.running,
          }))
        : undefined,
      attachments: message.attachments?.length
        ? message.attachments.map(toStoredAttachment)
        : undefined,
      sourceThreadId: chat.threadId,
      sourceThreadTitle: chat.title,
    };
  }

  /**
   * Forward the message into a collection: snapshot it with its provenance
   * and open the shared picker dialog, which stores the entry (an existing
   * collection or a new one created inline). Used by both the context menu
   * and the per-message action row.
   */
  function forwardMessage(message: ChatMessage): void {
    closeMessageMenu();
    forwardPayload = payloadFromMessage(message);
  }

  /**
   * Forward the one attachment the context menu was opened on into a
   * collection: the entry carries exactly that file (provenance still names
   * the source thread), not the whole message.
   */
  function forwardAttachment(): void {
    const message = menuMessage;
    const attachment = menuAttachment;
    if (message === null || attachment === null) return;
    closeMessageMenu();
    forwardPayload = payloadFromAttachment(
      message,
      toStoredAttachment(attachment),
      chat.threadId,
      chat.title,
    );
  }

  // --- Save the attachment the context menu was opened on -------------------

  /** Brief non-modal feedback for the attachment save flow; auto-dismissed. */
  let saveToast = $state<string | null>(null);
  let saveToastKind = $state<'ok' | 'error'>('ok');
  let saveToastTimer: ReturnType<typeof setTimeout> | undefined;

  function showSaveToast(message: string, kind: 'ok' | 'error'): void {
    saveToast = message;
    saveToastKind = kind;
    if (saveToastTimer !== undefined) clearTimeout(saveToastTimer);
    saveToastTimer = setTimeout(() => {
      saveToast = null;
      saveToastTimer = undefined;
    }, 4000);
  }

  onDestroy(() => {
    if (saveToastTimer !== undefined) clearTimeout(saveToastTimer);
  });

  /** Guard against double-clicking Save while the dialog or copy is in flight. */
  let saving = $state(false);

  /**
   * Save the one attachment the context menu was opened on: native save
   * dialog (the shell starts it in the Downloads directory), then the
   * validated copy. Cancelling the dialog copies nothing and shows no
   * feedback. URL-sourced attachments have no local file to copy, so the
   * menu hides the action for them (and the caller passes no `onsavefile`).
   */
  async function saveAttachment(): Promise<void> {
    const attachment = menuAttachment;
    if (attachment === null || attachment.source !== 'file' || saving) return;
    closeMessageMenu();
    saving = true;
    try {
      const destination = await transport.invoke('pick_save_path', {
        title: 'Save attachment',
        defaultName: attachment.filename,
      });
      if (destination === null || destination === undefined || destination === '') return;
      await transport.invoke('download_attachment', {
        sourcePath: attachment.payload,
        destinationPath: destination,
      });
      showSaveToast(`Saved to ${destination}`, 'ok');
    } catch (err) {
      const cmdError = asCmdError(err);
      const reason = cmdError?.message ?? (err instanceof Error ? err.message : String(err));
      showSaveToast(`Could not save the attachment: ${reason}`, 'error');
    } finally {
      saving = false;
    }
  }

  $effect(() => {
    const el = conversation;
    if (!el) return;
    el.addEventListener('contextmenu', handleMessageContextMenu);
    return () => el.removeEventListener('contextmenu', handleMessageContextMenu);
  });

  // Scrolling the conversation away closes the menu with it.
  $effect(() => {
    if (menuMessage === null) return;
    const el = conversation;
    if (!el) return;
    const onScroll = (): void => closeMessageMenu();
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => el.removeEventListener('scroll', onScroll);
  });
</script>

<svelte:window
  onpointerdown={(event) => {
    const target = event.target as Element | null;
    if (menuMessage !== null && target?.closest('[data-msg-menu]') === null) {
      closeMessageMenu();
    }
  }}
  onkeydown={(event) => {
    if (event.key === 'Escape' && menuMessage !== null) closeMessageMenu();
  }}
/>

<!-- Clicking or focusing anywhere in the pane activates it (the composer of
     an inactive pane is read-only, so a click never types there first). -->
<section
  class="pane"
  class:active
  class:readonly={!active}
  role="group"
  aria-label="Chat pane"
  data-testid="chat-pane"
  data-pane-active={active}
  style="flex: 0 0 {width}px;"
  onpointerdown={onActivate}
  onfocusin={onActivate}
>
  <div class="main">
    <header class="topbar">
      <div class="topbar-group">
        <!-- Sidebar restore (approved mockup fix): an in-flow member of the
             title group, before the title, so it pushes the title right and
             can never sit on top of it. No fixed or absolute positioning. -->
        {#if restoreSidebar}
          <button
            type="button"
            class="pane-restore"
            title="Show sidebar"
            aria-label="Show sidebar"
            onclick={onRestoreSidebar}
            data-testid="sidebar-restore"
          >
            <svg width="11" height="11" viewBox="0 0 12 12" fill="none"><path d="M9.5 2.5v7" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/><path d="M3.5 2.5 7 6 3.5 9.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>
          </button>
        {/if}
        <h1 data-testid="thread-title">{chat.title}</h1>
        {#if chat.cwd}
          <span class="chip" title="Working directory sent with every request">
            <svg width="11" height="11" viewBox="0 0 12 12" fill="none"><path d="M1.5 3.5A1 1 0 012.5 2.5h2.2l1.2 1.4h4.1a1 1 0 011 1v4.6a1 1 0 01-1 1h-7.5a1 1 0 01-1-1v-6z" stroke="currentColor" stroke-width="1.1"/></svg>
            {chat.cwd}
          </span>
        {/if}
      </div>
      <div class="topbar-group topbar-right">
        <!-- Global playback widget (approved placement: right edge of the
             topbar). Only the active pane renders it, so the single global
             channel always has exactly one widget. Hidden entirely while no
             channel is active, so no space is reserved for it. -->
        {#if active}
          <PlaybackWidget />
        {/if}
        {#if canClose}
          <button
            type="button"
            class="pane-close"
            title="Close pane"
            aria-label="Close pane"
            onclick={onClose}
            data-testid="pane-close"
          >
            <svg width="11" height="11" viewBox="0 0 12 12" fill="none"><path d="M3 3l6 6M9 3l-6 6" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>
          </button>
        {/if}
      </div>
    </header>

    <div class="conversation" bind:this={conversation} data-testid="conversation">
      <div class="conv" bind:this={transcript}>
        {#if chat.messages.length === 0}
          <p class="empty" data-testid="chat-empty">Start a new conversation, or pick a thread from the sidebar.</p>
        {/if}
        {#if chat.hiddenMessageIds.length > 0}
          <div class="hidden-bar" data-testid="hidden-bar">
            <span>
              {chat.hiddenMessageIds.length}
              hidden {chat.hiddenMessageIds.length === 1 ? 'message' : 'messages'} (transcript
              only, history untouched)
            </span>
            <button type="button" class="btn" onclick={() => chat.unhideAll()} data-testid="hidden-restore">
              Restore
            </button>
          </div>
        {/if}
        {#each chat.visibleMessages as message (message.id)}
          <div class="msg-block">
            <MessageBubble {message} ownerChatId={chat.threadId} />
            <MessageActions
              {message}
              onhide={(m) => {
                closeMessageMenu();
                onHideRequest(m);
              }}
              onforward={forwardMessage}
            />
          </div>
        {/each}
      </div>
    </div>

    {#if chat.subagentsEnabled}
      <SubagentPanel {chat} />
    {/if}

    {#if chat.lostPrompt !== null}
      <div class="lost-banner" role="alert" data-testid="lost-banner">
        <span>
          Connection lost &middot; {chat.lostCount}
          {chat.lostCount === 1 ? 'request' : 'requests'} never completed.
        </span>
        <button type="button" class="btn" onclick={() => chat.resubmit()} data-testid="resubmit-btn">
          Re-submit last prompt
        </button>
      </div>
    {/if}

    <div class="composer-wrap">
      {#if activity}
        <div class="activity-line" aria-live="polite" data-testid="activity-line">
          <span class="activity-dot" aria-hidden="true"></span>
          {#if activity.kind === 'tool'}
            <span>Running tool:</span>
            <b data-testid="activity-tool">{activity.name}</b>
            {#if activity.args}
              <span class="activity-arg">{activity.args}</span>
            {/if}
          {:else}
            <span>{activity.text}</span>
          {/if}
        </div>
      {/if}
      <Composer {chat} {advertised} models={chat.models} disabled={!active} />
      {#if !active}
        <!-- Browsers do not dispatch pointer events from disabled form
             controls (and none bubble from them), so a click landing on the
             read-only composer, the pane's largest target, would never reach
             the section and never activate the pane. This transparent layer
             sits above the disabled controls while the pane is inactive and
             restores the click flow (mockup: clicking anywhere in the pane
             activates it). It disappears the moment the pane is active. -->
        <div class="activate-hit" data-testid="pane-activate-overlay" aria-hidden="true"></div>
      {/if}
    </div>
  </div>
</section>

{#if menuMessage !== null}
  <MessageContextMenu
    x={menuX}
    y={menuY}
    message={menuMessage}
    onclose={closeMessageMenu}
    ondelete={(m) => {
      closeMessageMenu();
      onHideRequest(m);
    }}
    onforward={forwardMessage}
    onforwardfile={menuAttachment !== null ? forwardAttachment : undefined}
    onsavefile={menuAttachment !== null && menuAttachment.source === 'file'
      ? saveAttachment
      : undefined}
    onreadaloud={speakSelection}
    selection={menuSelection}
    readSelection={menuReadSelection}
  />
{/if}

{#if forwardPayload !== null}
  <ForwardDialog
    payload={forwardPayload}
    mode="into-collection"
    {chat}
    onclose={() => (forwardPayload = null)}
  />
{/if}

{#if saveToast !== null}
  <div
    class="save-toast"
    class:toast-error={saveToastKind === 'error'}
    role="status"
    data-testid="chat-save-toast"
  >
    {saveToast}
  </div>
{/if}

<style>
  /* The pane strip member: a fixed flex-basis the store rebalanced so the
     panes plus the dividers fill the strip exactly. */
  .pane {
    display: flex;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
  }

  .main {
    flex: 1;
    display: flex;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
  }

  .topbar {
    display: flex;
    align-items: center;
    height: var(--topbar-h);
    flex: none;
    padding: 0 var(--sp-5);
    border-bottom: 1px solid var(--border);
    background: var(--bg-app);
  }

  /* Active pane (approved mockup): the title comes up to full strength and
     the topbar's bottom edge picks up the accent ring. */
  .pane .topbar h1 {
    color: var(--text-secondary);
  }

  .pane.active .topbar {
    box-shadow: inset 0 -1px 0 var(--accent-ring);
  }

  .pane.active .topbar h1 {
    color: var(--text-primary);
  }

  .pane.active .topbar .chip {
    color: var(--text-secondary);
  }

  /* Title and cwd chip sit against the left edge; the row is only centered
     vertically inside the topbar. A long title ellipsizes instead of
     overflowing. */
  .topbar-group {
    display: flex;
    align-items: center;
    gap: var(--sp-3);
    min-width: 0;
    max-width: 100%;
  }

  .topbar h1 {
    min-width: 0;
    font-size: var(--fs-md);
    font-weight: 600;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  /* The right slot (playback + pane close) hugs the edge; the title group
     keeps the left. A narrow window squeezes the title group first (it owns
     min-width: 0), so the row never wraps. */
  .topbar-right {
    margin-left: auto;
    justify-content: flex-end;
    flex: none;
  }

  /* Close (x) button, same weight as the other topbar icon buttons. */
  .pane-close {
    display: grid;
    place-items: center;
    width: 22px;
    height: 22px;
    flex: none;
    border-radius: var(--r-sm);
    color: var(--text-faint);
    line-height: 0;
  }

  .pane-close:hover {
    background: var(--bg-elevated);
    color: var(--text-primary);
  }

  /* Sidebar restore button (plan task 4): same weight as the pane close
     button. It stays a plain in-flow flex member of the title group, so it
     pushes the title right instead of overlaying it. */
  .pane-restore {
    display: grid;
    place-items: center;
    width: 22px;
    height: 22px;
    flex: none;
    border-radius: var(--r-sm);
    color: var(--text-faint);
    line-height: 0;
  }

  .pane-restore:hover {
    background: var(--bg-elevated);
    color: var(--text-primary);
  }

  .pane.readonly .pane-close {
    color: var(--text-muted);
  }

  .chip {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    padding: 3px 10px;
    border-radius: var(--r-full);
    border: 1px solid var(--border);
    background: var(--bg-panel);
    font-family: var(--font-mono);
    font-size: var(--fs-xs);
    color: var(--text-muted);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .conversation {
    flex: 1;
    overflow-y: auto;
    min-height: 0;
    overscroll-behavior: contain;
  }

  .conv {
    max-width: 780px;
    margin: 0 auto;
    padding: var(--sp-6) var(--sp-5) var(--sp-7);
  }

  .empty {
    color: var(--text-faint);
    font-size: var(--fs-sm);
    text-align: center;
    margin-top: var(--sp-7);
  }

  /* The per-message action row (MessageActions) is always visible at a muted
     opacity; hover or focus raises it to full opacity for keyboard use. */
  .msg-block:hover :global(.msg-actions),
  .msg-block:focus-within :global(.msg-actions) {
    opacity: 1;
  }

  /* One message block = one containment lane: a rewrapped bubble (a pane
     drag, a streaming delta) cannot dirty its siblings' layout or paint.
     Everything that visually escapes a bubble renders outside `.msg-block`
     (the context menu and the lightbox hang off the pane/shell), so paint
     containment clips nothing that matters. */
  .msg-block {
    contain: layout paint;
  }

  /* Restore affordance for UI-only hidden messages (transcript filter). */
  .hidden-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--sp-3);
    margin-bottom: var(--sp-4);
    padding: var(--sp-2) var(--sp-3);
    border: 1px dashed var(--border);
    border-radius: var(--r-md);
    color: var(--text-faint);
    font-size: var(--fs-xs);
  }

  .hidden-bar .btn {
    flex: none;
  }

  .lost-banner {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--sp-3);
    max-width: 780px;
    margin: 0 auto var(--sp-2);
    padding: var(--sp-2) var(--sp-3);
    border: 1px solid var(--danger-border);
    border-radius: var(--r-md);
    background: var(--danger-bg);
    color: var(--text-primary);
    font-size: var(--fs-sm);
  }

  .composer-wrap {
    position: relative;
    flex: none;
    padding: 0 var(--sp-5) var(--sp-4);
    background: linear-gradient(to top, var(--bg-app) 78%, transparent);
  }

  /* The inactive pane's click-through layer over the read-only composer:
     pointer events swallowed by the disabled controls land here instead and
     bubble to the section's activation handler. */
  .pane.readonly .activate-hit {
    position: absolute;
    inset: 0;
    z-index: 10;
    cursor: default;
  }

  .activity-line {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    max-width: 780px;
    margin: 0 auto var(--sp-2);
    padding: 5px 12px;
    font-family: var(--font-mono);
    font-size: var(--fs-xs);
    color: var(--text-muted);
    white-space: nowrap;
    overflow: hidden;
  }

  .activity-dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--accent);
    flex: none;
    animation: activity-pulse 1.6s ease-in-out infinite;
  }

  .activity-line b {
    color: var(--accent-text);
    font-weight: 600;
  }

  .activity-line .activity-arg {
    color: var(--text-faint);
    overflow: hidden;
    text-overflow: ellipsis;
  }

  @keyframes activity-pulse {
    0%, 100% { opacity: 1; }
    50% { opacity: 0.35; }
  }

  /* Inactive pane (approved mockup): the composer box steps back as a whole
     and the textarea never takes focus (it is disabled while inactive). */
  .pane.readonly :global(.composer-box) {
    background: var(--bg-panel);
    border-color: var(--border);
  }

  .pane.readonly :global(.composer textarea) {
    color: var(--text-faint);
    cursor: default;
  }

  .pane.readonly :global(.composer textarea:focus) {
    outline: none;
  }

  /* Non-modal attachment-save feedback toast, same box as the file pane's
     save toast. */
  .save-toast {
    position: fixed;
    left: 50%;
    bottom: 24px;
    transform: translateX(-50%);
    z-index: 80;
    max-width: 70vw;
    padding: 8px 14px;
    border: 1px solid var(--border-strong);
    border-radius: var(--r-md);
    background: var(--bg-elevated);
    color: var(--text-primary);
    font-size: var(--fs-sm);
    overflow-wrap: anywhere;
    box-shadow: 0 8px 24px rgb(0 0 0 / 35%);
  }

  .save-toast.toast-error {
    border-color: var(--danger-border);
    color: var(--danger);
  }
</style>
