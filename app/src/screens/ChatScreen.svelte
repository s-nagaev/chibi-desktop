<script lang="ts">
  /**
   * Chat screen (design-doc §4, task 6): thread sidebar, streaming
   * conversation, subagent panel, master-activity v1 slot, lost-request
   * banner and composer. All chat lives in `ChatState`; the screen is a
   * rendering shell over the event stream.
   */
  import { onMount } from 'svelte';

  import { connection } from '../stores/connection.svelte';
  import { collections } from '../stores/collections.svelte';
  import { playback, type PlaybackQueueEntry } from '../stores/playback.svelte';
  import PlaybackWidget from '../components/PlaybackWidget.svelte';
  import { ChatState } from './chat/state.svelte';
  import ThreadSidebar from './chat/ThreadSidebar.svelte';
  import MessageBubble from './chat/MessageBubble.svelte';
  import MessageActions from './chat/MessageActions.svelte';
  import MessageContextMenu from './chat/MessageContextMenu.svelte';
  import CollectionView from './chat/CollectionView.svelte';
  import ForwardDialog from './chat/ForwardDialog.svelte';
  import ConfirmDialog from '../components/ConfirmDialog.svelte';
  import { toStoredAttachment } from './chat/media';
  import type { AttachmentView } from './chat/media';
  import { payloadFromAttachment, type ForwardPayload } from './chat/forward';
  import type { ChatMessage } from './chat/state.svelte';
  import SubagentPanel from './chat/SubagentPanel.svelte';
  import Composer from './chat/Composer.svelte';
  import AttachmentLightbox from './chat/AttachmentLightbox.svelte';
  import { formatToolArgs } from './chat/toolArgs';
  import { lightbox } from './chat/lightbox.svelte';
  import { parseLightboxDeepLink, parseLightboxThread } from './chat/media';
  import { audioTracksInMessageOrder } from './chat/audioQueue';
  import { selectedTextIn } from './chat/selection';
  import { speech } from '../lib/speech.svelte';
  import { appSettings } from '../stores/settings.svelte';

  const chat = new ChatState();

  onMount(() => {
    const detach = chat.attach();
    // Startup behavior: resume the most recent thread instead of a blank
    // new chat. Best effort and once per launch (see ChatState).
    void chat.openMostRecentThread().then(() => adoptLightboxDeepLink());
    return detach;
  });

  /**
   * Lightbox deep link (approved mockup: `#thread=<id>&lightbox=image|video`).
   * Opens the requested pane on the named (or open) thread's most recent
   * media of that kind, then strips the params from the hash (replaceState:
   * no router adopt, no re-trigger). Waits for the open thread's history
   * recovery first: `openThread` merges `get_attachments` in the background,
   * and media that exists only in the backend history is not in the message
   * list yet when the startup open resolves.
   */
  async function adoptLightboxDeepLink(): Promise<void> {
    if (typeof window === 'undefined') return;
    const kind = parseLightboxDeepLink(window.location.hash);
    if (kind === null) return;
    const threadId = parseLightboxThread(window.location.hash);
    if (threadId !== null && threadId !== chat.threadId) {
      try {
        await chat.openThread(threadId);
      } catch {
        // An unknown thread id falls back to the open one.
      }
    }
    await chat.recoverySettled;
    for (let i = chat.messages.length - 1; i >= 0; i--) {
      const view = (chat.messages[i].attachments ?? []).find((v) => v.kind === kind);
      if (view !== undefined) {
        const src =
          view.source === 'url' ? view.payload : await chat.assetUri(view.payload);
        if (src) lightbox.open(view, src);
        break;
      }
    }
    window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}#/chat`);
  }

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
  /** Bounded memory of recent programmatic anchor positions (echo matching). */
  const ANCHOR_ECHO_LIMIT = 8;
  /** Position tolerance (px) for calling a scroll event an anchor's echo. */
  const ANCHOR_ECHO_EPSILON = 1;

  /** True while the view follows the newest content; false once the user scrolls up. */
  let pinned = $state(true);
  /**
   * The scrollTop the engine actually landed on for each recent programmatic
   * anchor (newest last). The scroll event a programmatic anchor fires is the
   * echo of that anchor, not a reader action.
   */
  let anchoredTops: number[] = [];
  /** User-turn count and thread as of the last effect run (own-send detection). */
  let userTurns = -1;
  let lastThreadId = '';

  function isNearBottom(el: HTMLElement): boolean {
    return el.scrollHeight - el.scrollTop - el.clientHeight <= NEAR_BOTTOM;
  }

  /**
   * Programmatic anchor to the end of history. Records the post-assignment
   * position (the engine clamps the value to `scrollHeight - clientHeight`),
   * so the echo scroll event can be recognized and ignored by the probe.
   */
  function anchorToBottom(): void {
    const el = conversation;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    anchoredTops.push(el.scrollTop);
    if (anchoredTops.length > ANCHOR_ECHO_LIMIT) anchoredTops.shift();
  }

  // A cheap, passive proximity probe: the reader's position decides whether
  // arriving content is allowed to move the viewport. The probe must not
  // unpin on the echo of the view's own anchor: the engine dispatches that
  // scroll event on a later rendering update, and a media batch that grows
  // the transcript in between (a media-heavy thread open mounts attachment
  // blocks in parallel bursts) makes the echo read a far-from-bottom
  // position. Evaluating it would clear `pinned` although the reader never
  // scrolled, the ResizeObserver would stop re-anchoring, and the open would
  // land mid-history. An echo is recognized by the position matching a
  // recent programmatic anchor (a list, because the next anchor can record
  // its position before an older echo is dispatched). Only the unpin
  // direction is suppressed: a scroll toward the bottom always re-pins, even
  // when it coincides with a stale anchor position.
  $effect(() => {
    const el = conversation;
    if (!el) return;
    const onScroll = (): void => {
      const near = isNearBottom(el);
      if (!near && anchoredTops.some((top) => Math.abs(el.scrollTop - top) <= ANCHOR_ECHO_EPSILON)) {
        return;
      }
      pinned = near;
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
    // (including before the switch scroll fires its own scroll event). The
    // outgoing thread's anchor positions are meaningless in the new one: the
    // echo memory resets with the switch.
    if (switched) {
      pinned = true;
      anchoredTops = [];
    }

    if (ownSend || switched || pinned) anchorToBottom();
  });

  // Media blocks and rendered rich content (lazy images, video posters,
  // mermaid diagrams, highlighted code) learn their real height only after
  // the first paint: the bottom scroll fired by the thread switch lands on a
  // shorter document, and the growth below it leaves the reader stranded in
  // the middle of the history (media-heavy chats open mid-history). A
  // transcript resize re-anchors the viewport to the end while the reader is
  // pinned; a scrolled-up reading position is never moved. The observer
  // watches the content element, not the scroller, so moving `scrollTop`
  // (which changes no content height) cannot loop the observer.
  $effect(() => {
    const el = transcript;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (pinned) anchorToBottom();
    });
    observer.observe(el);
    return () => observer.disconnect();
  });

  // --- Audio auto-advance queue (global playback) ---
  // Audio auto-advance queue (global playback): the ordered audio list of
  // the open thread, registered with the playback store. The store advances
  // to the next track on a natural audio end; a video never queues. The
  // registration re-runs when the messages (or their attachments) change and
  // when the channel clears (a stop() wipes the queue state), so the open
  // thread's list stays current. Resolutions are per-path cached in the
  // state, so the re-runs cost no extra command round trips. A stale run (a
  // thread switch or a newer registration while one is in flight) is
  // dropped by token.
  let queueToken = 0;
  $effect(() => {
    const chatId = chat.threadId;
    const tracks = audioTracksInMessageOrder(chat.messages);
    void playback.src;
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
   * The text highlighted inside the bubble when the menu opened (plan task
   * 3): a non-collapsed selection fully inside the bubble arms the "Read
   * aloud" context item; an empty string hides it.
   */
  let menuSelection = $state('');

  /**
   * The message awaiting the strict delete confirmation. Delete is a UI-only
   * hide (see `ChatState.visibleMessages`): the confirmation wording says so,
   * because "delete" that keeps the history is a promise the dialog must
   * make explicit.
   */
  let hideCandidate = $state<ChatMessage | null>(null);

  function askHideMessage(message: ChatMessage): void {
    closeMessageMenu();
    hideCandidate = message;
  }

  function confirmHide(): void {
    if (hideCandidate !== null) chat.hideMessage(hideCandidate.id);
    hideCandidate = null;
  }

  function cancelHide(): void {
    hideCandidate = null;
  }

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
    menuSelection =
      typeof window !== 'undefined'
        ? selectedTextIn(window.getSelection(), bubble)
        : '';
  }

  function closeMessageMenu(): void {
    menuMessage = null;
    menuAttachment = null;
    menuSelection = '';
  }

  /** Speak the selection captured with the open menu (voice/rate from the app settings). */
  function speakSelection(): void {
    if (menuSelection === '') return;
    speech.speak(menuSelection, {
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

<div class="chat" data-testid="chat-screen">
  <ThreadSidebar {chat} />

  {#if collections.selected !== null}
    <CollectionView {chat} />
  {:else}
  <div class="main">
    <header class="topbar">
      <div class="topbar-group">
        <h1 data-testid="thread-title">{chat.title}</h1>
        {#if chat.cwd}
          <span class="chip" title="Working directory sent with every request">
            <svg width="11" height="11" viewBox="0 0 12 12" fill="none"><path d="M1.5 3.5A1 1 0 012.5 2.5h2.2l1.2 1.4h4.1a1 1 0 011 1v4.6a1 1 0 01-1 1h-7.5a1 1 0 01-1-1v-6z" stroke="currentColor" stroke-width="1.1"/></svg>
            {chat.cwd}
          </span>
        {/if}
      </div>
      <!-- Global playback widget (approved placement: right edge of the
           topbar, after the existing left group). Hidden entirely while no
           channel is active, so no space is reserved for it. -->
      <div class="topbar-group topbar-right">
        <PlaybackWidget />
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
            <MessageActions {message} onhide={askHideMessage} onforward={forwardMessage} />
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
      <Composer {chat} {advertised} models={chat.models} />
    </div>
  </div>
  {/if}

  {#if menuMessage !== null}
    <MessageContextMenu
      x={menuX}
      y={menuY}
      message={menuMessage}
      onclose={closeMessageMenu}
      ondelete={askHideMessage}
      onforward={forwardMessage}
      onforwardfile={menuAttachment !== null ? forwardAttachment : undefined}
      onreadaloud={speakSelection}
      selection={menuSelection}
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

  {#if hideCandidate !== null}
    <ConfirmDialog
      title="Delete this message?"
      confirmLabel="Delete"
      onconfirm={confirmHide}
      oncancel={cancelHide}
    >
      <p>
        The message is hidden from this transcript only. The conversation
        history is not modified: what the model sees and what the thread
        keeps on disk stay exactly as they are, and hidden messages can be
        restored.
      </p>
    </ConfirmDialog>
  {/if}

  <AttachmentLightbox />
</div>

<style>
  .chat {
    display: flex;
    flex: 1;
    min-height: 0;
    overflow: hidden;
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

  /* The playback slot hugs the right edge; the title group keeps the left.
     A narrow window squeezes the title group first (it owns min-width: 0),
     so the row never wraps. */
  .topbar-right {
    margin-left: auto;
    justify-content: flex-end;
    flex: none;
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
    flex: none;
    padding: 0 var(--sp-5) var(--sp-4);
    background: linear-gradient(to top, var(--bg-app) 78%, transparent);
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
</style>
