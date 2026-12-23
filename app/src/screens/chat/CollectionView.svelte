<script lang="ts">
  /**
   * One collection pane: the same pane geometry and topbar treatment as
   * `FilePane` (collection title, close button, sidebar restore button in the
   * leftmost pane while the sidebar is hidden) around the read-only collection
   * body: the forwarded messages of ONE collection, rendered with the shared
   * `MessageBubble` through a thin adapter, each with its provenance (source
   * thread + user/agent) and icon-only actions (forward to a thread, delete
   * the entry) in the message-actions pictogram style. No composer and no
   * streaming: a collection is a canvas, not a chat (nothing can be sent to
   * it).
   *
   * The pane is identified by the `collectionId` of its `CollectionPaneView`
   * (never by a global "open collection"): two collections can sit in two
   * panes side by side. The snapshot is loaded lazily on mount, on collection
   * change, and on every store mutation of this collection (a rename or a
   * forward from another thread bumps the store's revision counter, the load
   * effect re-runs and reloads) through `collection_load` (the viewer state
   * lives here and is never persisted). A collection deleted from the
   * sidebar closes its pane; a collection that fails to load surfaces as
   * the pane's own error state, the same degrade a file pane shows for a
   * failed read.
   */
  import ConfirmDialog from '../../components/ConfirmDialog.svelte';
  import ActionIcon from '../../components/ActionIcon.svelte';
  import { collections } from '../../stores/collections.svelte';
  import { attachmentViewFromStored } from './media';
  import MessageBubble from './MessageBubble.svelte';
  import ForwardDialog from './ForwardDialog.svelte';
  import { isFileForwardEntry, provenanceLabel, type ForwardPayload } from './forward';
  import type { ChatMessage } from './state.svelte';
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
  } = $props();

  type PaneLoadState =
    | { status: 'loading' }
    | { status: 'error'; reason: string }
    | { status: 'ready'; collection: StoredCollection };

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
      const stored = await collections.load(collectionId);
      if (seq !== requestSeq) return;
      loadState = { status: 'ready', collection: stored };
    } catch (err) {
      if (seq !== requestSeq) return;
      const reason = err instanceof Error ? err.message : String(err);
      loadState = { status: 'error', reason };
    }
  }

  // Load on mount, on collection change, and on every store mutation of
  // this collection (the revision counter in the store); the cleanup bumps
  // the sequence so a continuation that arrives after the effect re-runs
  // (or after unmount) never writes the state of a collection this pane no
  // longer shows. A deleted collection closes its pane in the store's
  // remove(), so no error state for it is ever shown.
  $effect(() => {
    const collectionId = pane.collectionId;
    void collections.revisions[collectionId];
    void load(collectionId);
    return () => {
      requestSeq++;
    };
  });

  function retry(): void {
    void load(pane.collectionId);
  }

  /** Confirm-dialog resolver: drop the entry from the collection (no undo). */
  async function confirmDelete(): Promise<void> {
    const entry = deleteEntry;
    const snapshot = loadState.status === 'ready' ? loadState.collection : null;
    deleteEntry = null;
    if (entry === null || snapshot === null) return;
    await collections.removeEntry(snapshot.id, entry.id);
    // The store round trip persisted the shorter snapshot; the pane mirrors
    // it locally instead of re-reading (a removal is not a full reload).
    if (loadState.status === 'ready' && loadState.collection.id === snapshot.id) {
      loadState = {
        status: 'ready',
        collection: {
          ...loadState.collection,
          messages: loadState.collection.messages.filter((e) => e.id !== entry.id),
        },
      };
    }
  }

  /** Adapter: a collection entry rendered as a settled chat message. */
  function toChatMessage(entry: CollectionEntry): ChatMessage {
    const m = entry.message;
    // A file forward carries the file only: older entries written before the
    // payload stopped copying the source message's thoughts must not render
    // them either.
    const fileForward = isFileForwardEntry(entry);
    return {
      id: entry.id,
      role: m.role === 'user' ? 'user' : 'assistant',
      content: m.content,
      createdAt: m.createdAt ?? entry.forwardedAt,
      model: m.model ?? undefined,
      streaming: false,
      lost: false,
      thoughts: fileForward ? undefined : (m.thoughts ?? undefined),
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
      // Same rule as rendering: a file forward never re-carries thoughts.
      thoughts: isFileForwardEntry(entry) ? undefined : (m.thoughts ?? undefined),
      toolCalls: m.toolCalls ?? undefined,
      attachments: m.attachments ?? undefined,
      sourceThreadId: entry.sourceThreadId,
      sourceThreadTitle: entry.sourceThreadTitle,
    };
  }

  const status = $derived(loadState.status);
  const loaded = $derived(loadState.status === 'ready' ? loadState.collection : null);
  const title = $derived(loaded?.title ?? 'Collection');
  const entries = $derived(loaded?.messages ?? []);
  const errorReason = $derived(loadState.status === 'error' ? loadState.reason : '');
</script>

<!-- Clicking or focusing anywhere in the pane activates it (same pattern as
     ChatPane and FilePane). -->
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
  <div class="main" data-testid="collection-view">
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
        {#if canClose}
          <button
            type="button"
            class="back"
            title="Close collection"
            aria-label="Close collection"
            onclick={() => splitView.closePane(pane.id)}
            data-testid="collection-close"
          >
            <svg width="14" height="14" viewBox="0 0 14 14" fill="none"
              ><path d="M8.5 3 4.5 7l4 4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" /></svg
            >
          </button>
        {/if}
        <h1 data-testid="collection-title">{title}</h1>
        <span class="badge">collection</span>
      </div>
    </header>

    <div class="collection-scroll" data-testid="collection-scroll">
      {#if status === 'loading'}
        <div class="pane-center" data-testid="collection-loading">
          <p class="pane-state-detail">Loading…</p>
        </div>
      {:else if status === 'error'}
        <div class="pane-center" data-testid="collection-error">
          <p class="pane-state-title">Could not open this collection</p>
          <p class="pane-state-detail" data-testid="collection-error-reason">{errorReason}</p>
          <button type="button" class="btn collection-retry" onclick={retry} data-testid="collection-retry">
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
    onclose={() => (forwardEntry = null)}
  />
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

  .back {
    flex: none;
    display: flex;
    align-items: center;
    justify-content: center;
    width: 26px;
    height: 26px;
    border: 1px solid var(--border);
    border-radius: var(--r-md);
    color: var(--text-secondary);
  }

  .back:hover {
    border-color: var(--accent);
    color: var(--accent-text);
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

  /* ---- loading / error states (mirrors FilePane) ---- */

  .pane-center {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: var(--sp-2);
    min-height: 100%;
    padding: var(--sp-6) var(--sp-5);
    text-align: center;
  }

  .pane-state-title {
    font-size: var(--fs-md);
    font-weight: 600;
    color: var(--text-primary);
  }

  .pane-state-detail {
    color: var(--text-muted);
    font-size: var(--fs-sm);
    overflow-wrap: anywhere;
  }

  .collection-retry {
    margin-top: var(--sp-3);
  }
</style>
