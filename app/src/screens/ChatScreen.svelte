<script lang="ts">
  /**
   * Chat screen shell (design-doc §4, split view task 2): the sidebar, the
   * pane strip and the global overlays. Every per-pane view (ChatPane,
   * FilePane, CollectionView) is one instance per `splitView.panes` entry.
   * The shell owns the one-shot startup flow (`restore()`,
   * `openMostRecentThread`, the lightbox deep link), pane activation and
   * width dragging, and the shell-level dialogs (delete confirmation,
   * lightbox).
   */
  import ThreadSidebar from './chat/ThreadSidebar.svelte';
  import ChatPane from './chat/ChatPane.svelte';
  import FilePane from './chat/FilePane.svelte';
  import CollectionView from './chat/CollectionView.svelte';
  import ConfirmDialog from '../components/ConfirmDialog.svelte';
  import AttachmentLightbox from './chat/AttachmentLightbox.svelte';
  import { splitView } from './chat/splitView.svelte';
  import { attachFileDrop } from './chat/fileDrop';
  import { attachShowFileEvents } from './chat/showFile';
  import { lightbox } from './chat/lightbox.svelte';
  import { parseLightboxDeepLink, parseLightboxThread } from './chat/media';
  import { ChatState, type ChatMessage } from './chat/state.svelte';
  import { untrack } from 'svelte';

  // Restore the persisted layout at shell construction, synchronously up to
  // the store's first await (blank panes need none), so the first paint
  // already has at least one pane. The store tears down any panes a previous
  // shell left behind and rebuilds from persistence.
  void splitView
    .restore()
    .then(() => {
      // Startup behavior (once per launch, plan risk R4): resume the most
      // recent thread in the first pane instead of a blank new chat. Best
      // effort (see ChatState); never on a pane's own mount path.
      const first = splitView.panes[0];
      if (first === undefined || first.kind !== 'chat') return;
      void first.chat.openMostRecentThread().then(() => adoptLightboxDeepLink(first.chat));
    })
    .catch(() => {
      // Restore never rejects today; the guard keeps the startup flow
      // best-effort by contract.
    });

  // No listener leaks on unmount: the pane chats detach from the transport
  // and release their ownership claims; the layout itself stays persisted.
  $effect(() => () => splitView.teardown());

  /**
   * The chat the shell-level UI (sidebar, confirm dialog) works against.
   * A file or collection pane holds no chat, so the active pane can be one:
   * the sidebar then falls back to the leftmost chat pane.
   */
  const activeChat = $derived(splitView.activeChatPane()?.chat ?? null);
  /**
   * Stand-in chat for the shell-level UI when the layout holds no chat pane
   * at all: clicking a collection with a single chat pane converts that pane
   * into a collection pane, and the sidebar (thread list, new chat,
   * collections) must stay usable. Never attached to the transport, so it
   * holds no thread and receives no events; opening a thread from the sidebar
   * creates a real chat pane through `splitView.openInActivePane`.
   */
  const fallbackChat = new ChatState();
  /** The chat the shell-level UI works against, whatever pane is active. */
  const shellChat = $derived(
    activeChat ??
      splitView.chatPanes()[0]?.chat ??
      (splitView.panes.length > 0 ? fallbackChat : null),
  );

  /**
   * Lightbox deep link (approved mockup: `#thread=<id>&lightbox=image|video`).
   * Opens the requested pane on the named (or open) thread's most recent
   * media of that kind, then strips the params from the hash (replaceState:
   * no router adopt, no re-trigger). Waits for the open thread's history
   * recovery first: `openThread` merges `get_attachments` in the background,
   * and media that exists only in the backend history is not in the message
   * list yet when the startup open resolves.
   */
  async function adoptLightboxDeepLink(chat: ChatState): Promise<void> {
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

  // --- Pane widths: draggable dividers (same pattern as the sidebar handle) ---

  let draggingPane = $state(false);
  let dragPaneId = $state('');
  let dragLastX = 0;
  /**
   * Pointer deltas buffered since the last applied frame. Raw pointermove
   * events can fire several times per display frame; applying each one
   * synchronously relayouts the panes (and every transcript) more than once
   * per frame, which is the drag lag on long transcripts. The buffer is
   * summed and applied by one rAF callback per frame, so no delta is lost
   * and the store sees at most one update per frame.
   */
  let dragBufferedDelta = 0;
  /** The pending rAF handle; null when every buffered delta has been applied. */
  let dragFrame: number | null = null;

  function startPaneDrag(paneId: string, event: PointerEvent): void {
    if (event.button !== 0) return;
    event.preventDefault();
    draggingPane = true;
    dragPaneId = paneId;
    dragLastX = event.clientX;
    dragBufferedDelta = 0;
    dragFrame = null;
    // The store owns the flag panes read to suspend scroll pinning; the
    // body class keeps the col-resize cursor and kills text selection.
    splitView.beginDividerDrag();
    document.body.classList.add('split-resizing');
  }

  /**
   * Drag end: a trailing buffered delta is applied synchronously (so the
   * final pointer position is never lost to a pending frame), then the
   * store persists once and clears the resizing flag.
   */
  function stopPaneDrag(): void {
    if (dragFrame !== null) {
      cancelAnimationFrame(dragFrame);
      dragFrame = null;
      const pending = dragBufferedDelta;
      dragBufferedDelta = 0;
      if (pending !== 0) splitView.moveDivider(dragPaneId, pending);
    }
    draggingPane = false;
    splitView.endDividerDrag();
    document.body.classList.remove('split-resizing');
  }

  $effect(() => {
    if (!draggingPane) return;
    const applyBuffered = (): void => {
      dragFrame = null;
      // A frame that lands after the drag ended carries nothing: stopPaneDrag
      // already flushed the buffer synchronously.
      if (!draggingPane) {
        dragBufferedDelta = 0;
        return;
      }
      const pending = dragBufferedDelta;
      dragBufferedDelta = 0;
      if (pending !== 0) splitView.moveDivider(dragPaneId, pending);
    };
    const move = (event: PointerEvent): void => {
      const delta = event.clientX - dragLastX;
      dragLastX = event.clientX;
      if (delta === 0) return;
      dragBufferedDelta += delta;
      if (dragFrame !== null) return;
      dragFrame = requestAnimationFrame(applyBuffered);
    };
    document.addEventListener('pointermove', move);
    document.addEventListener('pointerup', stopPaneDrag);
    document.addEventListener('pointercancel', stopPaneDrag);
    return () => {
      document.removeEventListener('pointermove', move);
      document.removeEventListener('pointerup', stopPaneDrag);
      document.removeEventListener('pointercancel', stopPaneDrag);
      // Unmount (or an effect re-run) mid-drag must not leave a frame that
      // fires into a torn-down drag state.
      if (dragFrame !== null) {
        cancelAnimationFrame(dragFrame);
        dragFrame = null;
        dragBufferedDelta = 0;
      }
    };
  });

  // The pane strip's real width feeds the store's rebalance: opening,
  // closing and container resizes (sidebar collapse, window resize) refit
  // the widths against it. A guarded ResizeObserver (jsdom and old webviews
  // ship none) reports the container; without one, a window resize listener
  // re-reads the width. A 0 width (jsdom, hidden container) is never
  // reported: the store keeps its pre-mount fallback.
  let panesEl: HTMLElement | undefined = $state();
  $effect(() => {
    const el = panesEl;
    if (!el) return;
    const report = (): void => {
      // `setAvailableWidth` rebalances (reads pane/width state): report
      // outside the tracked path so this effect subscribes only to the
      // container, never to the widths it feeds.
      const width = el.clientWidth;
      if (width > 0) untrack(() => splitView.setAvailableWidth(width));
    };
    report();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', report);
      return () => window.removeEventListener('resize', report);
    }
    const observer = new ResizeObserver(report);
    observer.observe(el);
    return () => observer.disconnect();
  });

  // --- Shell-owned delete confirmation (the per-pane trigger) ---------------

  /**
   * The message awaiting the strict delete confirmation, together with the
   * pane chat that raised it. Delete is a UI-only hide (see
   * `ChatState.visibleMessages`): the confirmation wording says so, because
   * "delete" that keeps the history is a promise the dialog must make
   * explicit.
   */
  let hideCandidate = $state<{ chat: ChatState; message: ChatMessage } | null>(null);

  function confirmHide(): void {
    if (hideCandidate !== null) hideCandidate.chat.hideMessage(hideCandidate.message.id);
    hideCandidate = null;
  }

  function cancelHide(): void {
    hideCandidate = null;
  }

  // --- Shell-level drop toast and the drag-drop listener --------------------

  /** Non-modal feedback for dropped files and the same pane cap; auto-dismissed. */
  let dropToast = $state<string | null>(null);
  let dropToastTimer: ReturnType<typeof setTimeout> | undefined;

  function showDropToast(message: string): void {
    dropToast = message;
    if (dropToastTimer !== undefined) clearTimeout(dropToastTimer);
    dropToastTimer = setTimeout(() => (dropToast = null), 4000);
  }

  // One subscription for the shell's lifetime: the sidebar is not rendered
  // while collapsed, so the drop listener cannot live there. `untrack` keeps
  // the effect from subscribing to anything reactive. The `show_file` tool
  // listener rides the same effect: it is a single chat-screen-wide
  // subscription, not per pane, and it shares the shell toast.
  $effect(() => {
    return untrack(() => {
      let disposed = false;
      let unlisten: (() => void) | undefined;
      void attachFileDrop(showDropToast).then((off) => {
        if (disposed) off();
        else unlisten = off;
      });
      const unlistenShowFile = attachShowFileEvents(showDropToast);
      return () => {
        disposed = true;
        unlisten?.();
        unlistenShowFile();
        if (dropToastTimer !== undefined) {
          clearTimeout(dropToastTimer);
          dropToastTimer = undefined;
        }
      };
    });
  });
</script>

<div class="chat" data-testid="chat-screen">
  {#if shellChat && !splitView.sidebarCollapsed}
    <ThreadSidebar chat={shellChat} />
  {/if}

  {#if splitView.panes.length === 0}
    <!-- Restoring (nothing to render yet); the store always ends with at
         least one pane. -->
  {:else}
    <div class="panes" bind:this={panesEl} data-testid="split-panes">
      {#each splitView.panes as pane, i (pane.id)}
        {#if i > 0}
          <!-- Thin col-resize divider between pane i-1 and pane i. Dragging
               transfers width between the two neighbouring panes through the
               store (both clamped at PANE_MIN_WIDTH, total unchanged): the
               divider's position is the sum of the widths left of it, so
               moving widths[i-1] against widths[i] is what moves the handle
               under the pointer. -->
          <div
            class="split-handle"
            class:dragging={draggingPane && dragPaneId === splitView.panes[i - 1].id}
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize panes"
            onpointerdown={(event) => startPaneDrag(splitView.panes[i - 1].id, event)}
            oncontextmenu={(event) => event.preventDefault()}
            data-testid="pane-divider"
          >
            <span class="drag-note">drag to resize</span>
          </div>
        {/if}
        {#if pane.kind === 'chat'}
          <ChatPane
            chat={pane.chat}
            active={pane.id === splitView.activePaneId}
            canClose={splitView.chatPanes().length > 1}
            width={splitView.getPaneWidth(pane.id)}
            restoreSidebar={splitView.sidebarCollapsed && i === 0}
            onRestoreSidebar={() => splitView.setSidebarCollapsed(false)}
            onActivate={() => splitView.setActivePane(pane.id)}
            onClose={() => splitView.closePane(pane.id)}
            onHideRequest={(message) => (hideCandidate = { chat: pane.chat, message })}
          />
        {:else if pane.kind === 'file'}
          <FilePane
            pane={pane}
            active={pane.id === splitView.activePaneId}
            canClose={splitView.panes.length > 1}
            width={splitView.getPaneWidth(pane.id)}
            restoreSidebar={splitView.sidebarCollapsed && i === 0}
            onRestoreSidebar={() => splitView.setSidebarCollapsed(false)}
            onActivate={() => splitView.setActivePane(pane.id)}
          />
        {:else}
          <CollectionView
            pane={pane}
            chat={shellChat}
            active={pane.id === splitView.activePaneId}
            canClose={splitView.panes.length > 1}
            width={splitView.getPaneWidth(pane.id)}
            restoreSidebar={splitView.sidebarCollapsed && i === 0}
            onRestoreSidebar={() => splitView.setSidebarCollapsed(false)}
            onActivate={() => splitView.setActivePane(pane.id)}
          />
        {/if}
      {/each}
    </div>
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

  {#if dropToast !== null}
    <!-- Shell-level split view feedback for dropped files; the sidebar owns
         its own toast, so this one carries a distinct test id. -->
    <div class="split-toast" role="status" data-testid="drop-toast">{dropToast}</div>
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

  /* The pane strip replaces the single `.main` of the pre-split screen. */
  .panes {
    flex: 1;
    display: flex;
    min-width: 0;
    min-height: 0;
    overflow: hidden;
  }

  /* Thin col-resize dividers. The 6px box is the hit area; the visible
     hairline is drawn by ::before and takes the accent on hover. Keep the
     width in sync with DIVIDER_WIDTH in `splitView.svelte.ts`, which the
     rebalance subtracts per divider. */
  .split-handle {
    position: relative;
    flex: none;
    width: 6px;
    cursor: col-resize;
    touch-action: none;
    z-index: 20;
  }

  .split-handle::before {
    content: '';
    position: absolute;
    top: 0;
    bottom: 0;
    left: 50%;
    width: 1px;
    transform: translateX(-50%);
    background: var(--border);
    transition: background 0.12s ease, width 0.12s ease;
  }

  .split-handle:hover::before,
  .split-handle.dragging::before {
    background: var(--accent);
    width: 2px;
  }

  /* Tiny affordance note, laid along the divider so it never sits over a
     bubble; it brightens with the handle. */
  .drag-note {
    position: absolute;
    top: 50%;
    left: 50%;
    transform: translate(-50%, -50%);
    writing-mode: vertical-rl;
    padding: 6px 1px;
    border-radius: var(--r-sm);
    background: var(--bg-app);
    font-family: var(--font-mono);
    font-size: 9px;
    letter-spacing: 0.06em;
    color: var(--text-faint);
    opacity: 0.5;
    pointer-events: none;
    user-select: none;
    transition: opacity 0.12s ease, color 0.12s ease;
  }

  .split-handle:hover .drag-note {
    opacity: 1;
    color: var(--accent-text);
  }

  /* Non-modal toast for dropped files and the split view pane cap. */
  .split-toast {
    position: fixed;
    left: 50%;
    bottom: 24px;
    transform: translateX(-50%);
    z-index: 80;
    padding: 8px 14px;
    border: 1px solid var(--border-strong);
    border-radius: var(--r-md);
    background: var(--bg-elevated);
    color: var(--text-primary);
    font-size: var(--fs-sm);
    box-shadow: 0 8px 24px rgb(0 0 0 / 35%);
  }

  /* While dragging: no text selection racing the pointer, and the col-resize
     cursor everywhere so it cannot flicker off the 6px handle. */
  :global(body.split-resizing),
  :global(body.split-resizing *) {
    cursor: col-resize;
    user-select: none;
  }

</style>
