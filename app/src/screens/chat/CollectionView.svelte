<script lang="ts">
  /**
   * Read-only collection view: the forwarded messages of one collection,
   * rendered with the shared `MessageBubble` through a thin adapter, each with
   * its provenance (source thread + user/agent) and icon-only actions (forward
   * to a thread, delete the entry) in the message-actions pictogram style.
   * No composer and no streaming: a collection is a canvas, not a chat
   * (nothing can be sent to it).
   */
  import { collections } from '../../stores/collections.svelte';
  import ConfirmDialog from '../../components/ConfirmDialog.svelte';
  import ActionIcon from '../../components/ActionIcon.svelte';
  import { attachmentViewFromStored } from './media';
  import MessageBubble from './MessageBubble.svelte';
  import ForwardDialog from './ForwardDialog.svelte';
  import { isFileForwardEntry, provenanceLabel, type ForwardPayload } from './forward';
  import type { ChatState, ChatMessage } from './state.svelte';
  import type { CollectionEntry } from '../../transport/types';

  let { chat }: { chat: ChatState } = $props();

  /** The entry whose "Forward to thread" dialog is open, if any. */
  let forwardEntry = $state<CollectionEntry | null>(null);
  /** The entry whose delete confirmation dialog is open, if any. */
  let deleteEntry = $state<CollectionEntry | null>(null);

  /** Confirm-dialog resolver: drop the entry from the collection (no undo). */
  async function confirmDelete(): Promise<void> {
    const entry = deleteEntry;
    const collectionId = collections.selected?.id;
    deleteEntry = null;
    if (entry === null || collectionId === undefined) return;
    await collections.removeEntry(collectionId, entry.id);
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
</script>

<div class="main" data-testid="collection-view">
  <header class="topbar">
    <div class="topbar-group">
      <button
        type="button"
        class="back"
        title="Close collection"
        aria-label="Close collection"
        onclick={() => collections.close()}
        data-testid="collection-close"
      >
        <svg width="14" height="14" viewBox="0 0 14 14" fill="none"
          ><path d="M8.5 3 4.5 7l4 4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" /></svg
        >
      </button>
      <h1 data-testid="collection-title">{collections.selected?.title ?? 'Collection'}</h1>
      <span class="badge">collection</span>
    </div>
  </header>

  <div class="collection-scroll" data-testid="collection-scroll">
    <div class="conv">
      {#if (collections.selected?.messages.length ?? 0) === 0}
        <p class="empty" data-testid="collection-empty">
          This collection is empty. Forward a message into it from a chat.
        </p>
      {/if}
      {#each collections.selected?.messages ?? [] as entry (entry.id)}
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
  </div>
</div>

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

<style>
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

  .topbar-group {
    display: flex;
    align-items: center;
    gap: var(--sp-3);
    min-width: 0;
    max-width: 100%;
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
</style>
