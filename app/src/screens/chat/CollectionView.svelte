<script lang="ts">
  /**
   * One collection pane: the same pane geometry and topbar as `FilePane`
   * (collection title as the title, a "collection" badge, close button,
   * sidebar restore button in the leftmost pane while the sidebar is hidden)
   * around the read-only collection body: the forwarded messages of one
   * collection, rendered with the shared `MessageBubble` through a thin
   * adapter, each with its provenance (source thread + user/agent) and
   * icon-only actions (forward to a thread, delete the entry) in the
   * message-actions pictogram style. No composer and no streaming: a
   * collection is a canvas, not a chat (nothing can be sent to it).
   *
   * The pane renders the collection identified by `pane.collectionId`, never
   * a global selection: the snapshot (loading, error, entries) lives here and
   * is never persisted. It loads lazily on mount and on collection change
   * through the `collection_load` command, with a sequence guard so a late
   * answer never overwrites a newer one.
   */
  import { onDestroy } from 'svelte';
  import { collections } from '../../stores/collections.svelte';
  import { asCmdError } from '../../transport/types';
  import ConfirmDialog from '../../components/ConfirmDialog.svelte';
  import ActionIcon from '../../components/ActionIcon.svelte';
  import { attachmentViewFromStored, type AttachmentView } from './media';
  import MessageBubble from './MessageBubble.svelte';
  import AttachmentSaveToast from './AttachmentSaveToast.svelte';
  import { saveAttachmentFile } from './attachmentSave';
  import ForwardDialog from './ForwardDialog.svelte';
  import { isFileForwardEntry, provenanceLabel, type ForwardPayload } from './forward';
  import type { ChatState, ChatMessage } from './state.svelte';
  import { splitView } from './splitView.svelte';
  import type { CollectionPaneView } from './splitView.svelte';
  import type { CollectionEntry, StoredCollection } from '../../transport/types';

  let {
    pane,
    active,
    canClose,
    width,
    restoreSidebar,
    onRestoreSidebar,
    onActivate,
    chat = null,
  }: {
    pane: CollectionPaneView;
    /** The active pane owns the accent hairline and the full-strength title. */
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
    /** The chat the forward-to-thread dialog appends to when it targets the
        already-open thread; without it the dialog writes through the store. */
    chat?: ChatState | null;
  } = $props();

  type PaneLoadState =
    | { status: 'loading' }
    | { status: 'error'; reason: string; missing: boolean }
    | { status: 'loaded'; collection: StoredCollection };

  let loadState = $state<PaneLoadState>({ status: 'loading' });
  /** Sequence guard: a load that lands after a newer load or unmount is dropped. */
  let requestSeq = 0;

  /** The entry whose "Forward to thread" dialog is open, if any. */
  let forwardEntry = $state<CollectionEntry | null>(null);
  /** The entry whose delete confirmation dialog is open, if any. */
  let deleteEntry = $state<CollectionEntry | null>(null);

  async function load(collectionId: string): Promise<void> {
    const seq = ++requestSeq;
    loadState = { status: 'loading' };
    try {
      const collection = await collections.load(collectionId);
      if (seq !== requestSeq) return;
      loadState = { status: 'loaded', collection };
    } catch (err) {
      if (seq !== requestSeq) return;
      const cmdError = asCmdError(err);
      const reason =
        cmdError?.message ?? (err instanceof Error ? err.message : String(err));
      loadState = { status: 'error', reason, missing: cmdError?.code === 'not_found' };
    }
  }

  // Load on mount, on every collection change and on every store mutation of
  // this collection (a forward into it, an entry delete, a rename), so the
  // pane never shows a stale snapshot. The cleanup bumps the sequence so a
  // continuation that arrives after the effect re-runs (or after unmount)
  // never writes the state of a collection this pane no longer shows.
  $effect(() => {
    const collectionId = pane.collectionId;
    void collections.revisionOf(collectionId);
    forwardEntry = null;
    deleteEntry = null;
    closeMenu();
    void load(collectionId);
    return () => {
      requestSeq++;
    };
  });

  // A collection deleted from the sidebar closes its pane: a ghost pane would
  // keep offering actions on a collection that no longer exists. Only an
  // explicit deletion (the store's removal revision) closes the pane; a
  // vanished snapshot keeps the pane's own error state. A lone collection pane
  // cannot close (it is the last pane), so it becomes a fresh blank chat pane
  // instead of staying a dead end.
  $effect(() => {
    const collectionId = pane.collectionId;
    if (collections.removedRevisions[collectionId] === undefined) return;
    splitView.closePaneOrReplaceWithNewChat(pane.id);
  });

  const collection = $derived(loadState.status === 'loaded' ? loadState.collection : null);
  const title = $derived(collection?.title ?? 'Collection');
  const entries = $derived(collection?.messages ?? []);
  const missing = $derived(loadState.status === 'error' && loadState.missing);
  const errorReason = $derived(loadState.status === 'error' ? loadState.reason : '');

  /** Confirm-dialog resolver: drop the entry from the collection (no undo). */
  async function confirmDelete(): Promise<void> {
    const entry = deleteEntry;
    deleteEntry = null;
    if (entry === null || loadState.status !== 'loaded') return;
    const collectionId = loadState.collection.id;
    try {
      await collections.removeEntry(collectionId, entry.id);
    } catch {
      // A failed removal leaves the snapshot as it was.
      return;
    }
    // Mirror the persisted removal into the local snapshot: no extra
    // collection_load round trip.
    if (loadState.status === 'loaded' && loadState.collection.id === collectionId) {
      loadState = {
        ...loadState,
        collection: {
          ...loadState.collection,
          messages: loadState.collection.messages.filter((e) => e.id !== entry.id),
        },
      };
    }
  }

  /**
   * The thoughts a collection entry renders: never any for a file forward.
   * Entries written before the payload stopped copying the source message's
   * thoughts may still carry them in old data; the file is not the reasoning.
   */
  function entryThoughts(entry: CollectionEntry): string | undefined {
    if (isFileForwardEntry(entry)) return undefined;
    return entry.message.thoughts ?? undefined;
  }

  /** Adapter: a collection entry rendered as a settled chat message. */
  function toChatMessage(entry: CollectionEntry): ChatMessage {
    const m = entry.message;
    return {
      id: entry.id,
      role: m.role === 'user' ? 'user' : 'assistant',
      content: m.content,
      createdAt: m.createdAt ?? entry.forwardedAt,
      model: m.model ?? undefined,
      streaming: false,
      lost: false,
      thoughts: entryThoughts(entry),
      toolCalls: m.toolCalls?.length
        ? m.toolCalls.map((call) => ({
            id: call.id,
            name: call.name,
            args: call.args ?? undefined,
            ok: call.ok ?? undefined,
            resultPreview: call.resultPreview ?? undefined,
            running: call.running ?? false,
          }))
        : undefined,
      attachments: m.attachments?.length ? m.attachments.map(attachmentViewFromStored) : undefined,
    };
  }

  function payloadFromEntry(entry: CollectionEntry): ForwardPayload {
    const m = entry.message;
    return {
      messageId: m.id,
      role: m.role === 'user' ? 'user' : 'assistant',
      content: m.content,
      createdAt: m.createdAt ?? entry.forwardedAt,
      model: m.model ?? undefined,
      thoughts: entryThoughts(entry),
      toolCalls: m.toolCalls ?? undefined,
      attachments: m.attachments ?? undefined,
      sourceThreadId: entry.sourceThreadId,
      sourceThreadTitle: entry.sourceThreadTitle,
    };
  }

  // --- Entry context menu and the attachment save flow ---------------------
  // A minimal menu: forwarded files are the only entries with a local action
  // beyond the provenance row's icons, so the menu offers "Save..." and
  // nothing else, and only opens on a right-click that lands on one stored
  // file attachment (right-clicks on text or non-file media keep the native
  // menu, exactly like a right-click outside a chat bubble).

  type MenuState = { x: number; y: number; attachment: AttachmentView };

  let menu = $state<MenuState | null>(null);
  let menuEl: HTMLDivElement | null = $state(null);
  let menuLeft = $state(0);
  let menuTop = $state(0);
  let scrollEl: HTMLDivElement | null = $state(null);

  function handleContextMenu(event: MouseEvent): void {
    const target = event.target as Element | null;
    const bubble = target?.closest('[data-msg-id]');
    if (bubble === null || bubble === undefined) return;
    const entry = entries.find((e) => e.id === bubble.getAttribute('data-msg-id'));
    if (entry === undefined) return;
    const tag = target?.closest('[data-att-payload]');
    const attachment =
      tag !== null && tag !== undefined
        ? (toChatMessage(entry).attachments?.find(
            (v) =>
              v.payload === tag.getAttribute('data-att-payload') &&
              v.filename === tag.getAttribute('data-att-filename'),
          ) ?? null)
        : null;
    if (attachment === null || attachment.source !== 'file') return;
    event.preventDefault();
    menu = { x: event.clientX, y: event.clientY, attachment };
  }

  function closeMenu(): void {
    menu = null;
  }

  // Delegated on the scroll container (a JS listener, the same pattern the
  // chat pane uses for its transcript): any right-click inside an entry opens
  // the menu at the cursor; right-clicks elsewhere keep the native menu.
  $effect(() => {
    const el = scrollEl;
    if (!el) return;
    el.addEventListener('contextmenu', handleContextMenu);
    return () => el.removeEventListener('contextmenu', handleContextMenu);
  });

  // Viewport-safe placement, one measurement per open/position change: the
  // same clamp-and-flip pass the chat context menu runs.
  $effect(() => {
    const el = menuEl;
    const position = menu;
    if (!el || position === null) return;
    const rect = el.getBoundingClientRect();
    const margin = 8;
    menuLeft = Math.max(margin, Math.min(position.x, window.innerWidth - rect.width - margin));
    menuTop =
      position.y + rect.height > window.innerHeight - margin
        ? Math.max(margin, position.y - rect.height)
        : position.y;
  });

  // Scrolling the collection away closes the menu with it.
  $effect(() => {
    if (menu === null) return;
    const el = scrollEl;
    if (!el) return;
    const onScroll = (): void => closeMenu();
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => el.removeEventListener('scroll', onScroll);
  });

  /** Guard against double-clicking Save while the dialog or copy is in flight. */
  let saving = $state(false);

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

  /** Save the attachment the menu was opened on, then confirm or explain. */
  async function saveFromMenu(): Promise<void> {
    const attachment = menu?.attachment;
    if (attachment === undefined || saving) return;
    closeMenu();
    saving = true;
    try {
      const outcome = await saveAttachmentFile(attachment);
      if (outcome.status === 'saved') {
        showSaveToast(`Saved to ${outcome.destination}`, 'ok');
      } else if (outcome.status === 'failed') {
        showSaveToast(`Could not save the attachment: ${outcome.reason}`, 'error');
      }
    } finally {
      saving = false;
    }
  }
</script>

<!-- Clicking or focusing anywhere in the pane activates it (same pattern as
     ChatPane and FilePane). -->
<svelte:window
  onpointerdown={(event) => {
    const target = event.target as Element | null;
    if (menu !== null && target?.closest('[data-collection-menu]') === null) {
      closeMenu();
    }
  }}
  onkeydown={(event) => {
    if (event.key === 'Escape' && menu !== null) closeMenu();
  }}
/>

<section
  class="pane collection-pane"
  class:active
  role="group"
  aria-label="Collection pane"
  data-testid="collection-pane"
  data-pane-active={active}
  style="flex: 0 0 {width}px;"
  onpointerdown={onActivate}
  onfocusin={onActivate}
>
  <div class="main">
    <header class="topbar">
      <div class="topbar-group">
        <!-- Sidebar restore: an in-flow member of the title group, before the
             title, exactly like ChatPane's and FilePane's. -->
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
        <h1 data-testid="collection-title">{title}</h1>
        <span class="badge">collection</span>
      </div>
      <div class="topbar-group topbar-right">
        {#if canClose}
          <button
            type="button"
            class="pane-close"
            title="Close pane"
            aria-label="Close pane"
            onclick={() => splitView.closePane(pane.id)}
            data-testid="pane-close"
          >
            <svg width="11" height="11" viewBox="0 0 12 12" fill="none"><path d="M3 3l6 6M9 3l-6 6" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>
          </button>
        {/if}
      </div>
    </header>

    <div
      class="collection-scroll"
      data-testid="collection-view"
      bind:this={scrollEl}
    >
      {#if loadState.status === 'loading'}
        <div class="collection-center" data-testid="collection-loading">
          <p class="collection-state-detail">Loading…</p>
        </div>
      {:else if loadState.status === 'error'}
        <div class="collection-center" data-testid="collection-error">
          <p class="collection-state-title">Could not open this collection</p>
          <p class="collection-state-detail" data-testid="collection-error-reason">{errorReason}</p>
          {#if missing}
            <p class="collection-state-hint" data-testid="collection-error-hint">
              The collection may have been deleted.
            </p>
          {/if}
          <button
            type="button"
            class="btn collection-retry"
            onclick={() => void load(pane.collectionId)}
            data-testid="collection-retry"
          >
            Retry
          </button>
        </div>
      {:else}
        <div class="conv">
          {#if entries.length === 0}
            <p class="empty" data-testid="collection-empty">
              This collection is empty. Forward a message into it from a chat.
            </p>
          {/if}
          {#each entries as entry (entry.id)}
            <div class="entry" data-testid="collection-entry">
              <div class="prov" data-testid="collection-entry-provenance">
                {#if isFileForwardEntry(entry)}
                  File forwarded from
                {:else}
                  Forwarded from
                {/if}
                <span class="prov-title">{entry.sourceThreadTitle || 'a chat'}</span>
                (by {provenanceLabel(entry.provenance)})
                <button
                  type="button"
                  class="prov-action forward"
                  title="Forward to thread"
                  aria-label="Forward to thread"
                  onclick={() => (forwardEntry = entry)}
                  data-testid="collection-forward-action"
                >
                  <ActionIcon kind="forward" />
                </button>
                <button
                  type="button"
                  class="prov-action delete"
                  title="Delete this entry from the collection"
                  aria-label="Delete this entry from the collection"
                  onclick={() => (deleteEntry = entry)}
                  data-testid="collection-delete-action"
                >
                  <ActionIcon kind="delete" />
                </button>
              </div>
              <MessageBubble message={toChatMessage(entry)} />
            </div>
          {/each}
        </div>
      {/if}
    </div>
  </div>
</section>

{#if deleteEntry !== null}
  <ConfirmDialog
    title="Delete this entry from the collection?"
    confirmLabel="Delete"
    onconfirm={confirmDelete}
    oncancel={() => (deleteEntry = null)}
  >
    <p>
      The entry is removed from this collection only. The source conversation
      and its history are not modified, and this cannot be undone.
    </p>
  </ConfirmDialog>
{/if}

{#if forwardEntry !== null}
  <ForwardDialog
    payload={payloadFromEntry(forwardEntry)}
    mode="to-thread"
    {chat}
    onclose={() => (forwardEntry = null)}
  />
{/if}

{#if menu !== null}
  <div
    class="ctx-menu"
    role="menu"
    data-collection-menu=""
    data-testid="collection-message-context-menu"
    bind:this={menuEl}
    style="left: {menuLeft}px; top: {menuTop}px;"
  >
    <button
      type="button"
      class="ctx-item"
      role="menuitem"
      data-testid="collection-save-file-action"
      onclick={() => void saveFromMenu()}
    >
      Save...
    </button>
  </div>
{/if}

{#if saveToast !== null}
  <AttachmentSaveToast text={saveToast} kind={saveToastKind} testid="collection-save-toast" />
{/if}

<style>
  /* Same pane geometry and topbar styling as ChatPane and FilePane (scoped
     copy: the component's styles do not cascade into it). */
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

  .pane .topbar h1 {
    color: var(--text-secondary);
  }

  .pane.active .topbar {
    box-shadow: inset 0 -1px 0 var(--accent-ring);
  }

  .pane.active .topbar h1 {
    color: var(--text-primary);
  }

  .topbar-group {
    display: flex;
    align-items: center;
    gap: var(--sp-3);
    min-width: 0;
    max-width: 100%;
  }

  .topbar-right {
    margin-left: auto;
    justify-content: flex-end;
    flex: none;
  }

  .topbar h1 {
    min-width: 0;
    font-size: var(--fs-md);
    font-weight: 600;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .badge {
    flex: none;
    padding: 2px 8px;
    border-radius: var(--r-full);
    border: 1px solid var(--border);
    background: var(--bg-panel);
    color: var(--text-faint);
    font-size: var(--fs-xs);
    text-transform: uppercase;
    letter-spacing: 0.06em;
  }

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

  .collection-scroll {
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

  /* ---- loading / error states (mirror FilePane's) ---- */

  .collection-center {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: var(--sp-2);
    min-height: 100%;
    padding: var(--sp-6) var(--sp-5);
    text-align: center;
  }

  .collection-state-title {
    font-size: var(--fs-md);
    font-weight: 600;
    color: var(--text-primary);
  }

  .collection-state-detail {
    color: var(--text-muted);
    font-size: var(--fs-sm);
    overflow-wrap: anywhere;
  }

  .collection-state-hint {
    color: var(--text-faint);
    font-size: var(--fs-xs);
  }

  .collection-retry {
    margin-top: var(--sp-3);
  }

  /* ---- entries ---- */

  .entry {
    margin-bottom: var(--sp-4);
  }

  .prov {
    display: flex;
    align-items: center;
    gap: 6px;
    margin-bottom: var(--sp-2);
    padding-bottom: 4px;
    border-bottom: 1px dashed var(--border);
    color: var(--text-faint);
    font-size: var(--fs-xs);
  }

  .prov-title {
    color: var(--text-muted);
    font-weight: 600;
    max-width: 260px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  /* Icon-only entry actions in the MessageActions pictogram style: always
     visible but quiet (opacity 0.4), the hovered/focused row raises them to
     full opacity so keyboard users can reach them too. */
  .prov-action {
    flex: none;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 22px;
    height: 22px;
    padding: 0;
    border: none;
    border-radius: var(--r-sm);
    background: transparent;
    color: var(--text-faint);
    opacity: 0.4;
    transition: opacity 0.12s ease;
  }

  .prov:hover .prov-action,
  .prov:focus-within .prov-action {
    opacity: 1;
  }

  .prov-action.forward {
    margin-left: auto;
  }

  .prov-action:hover {
    background: var(--bg-panel);
    color: var(--text-primary);
  }

  .prov-action.delete:hover {
    background: var(--danger);
    color: #fff;
  }

  .empty {
    color: var(--text-faint);
    font-size: var(--fs-sm);
    text-align: center;
    margin-top: var(--sp-7);
  }

  /* The entry context menu: the same box and items as the chat context
     menu (a scoped copy: MessageContextMenu's styles do not cascade). */
  .ctx-menu {
    position: fixed;
    z-index: 60;
    min-width: 140px;
    padding: 4px;
    background: var(--bg-elevated);
    border: 1px solid var(--border-strong);
    border-radius: var(--r-md);
    box-shadow: 0 8px 24px rgb(0 0 0 / 35%);
  }

  .ctx-item {
    display: block;
    width: 100%;
    text-align: left;
    padding: 6px 10px;
    border-radius: var(--r-sm);
    color: var(--text-secondary);
    font-size: var(--fs-sm);
  }

  .ctx-item:hover {
    background: var(--bg-panel);
    color: var(--text-primary);
  }
</style>
