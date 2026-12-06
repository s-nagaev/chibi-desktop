<script lang="ts">
  /**
   * Forward dialog (desktop-client-only). One reusable component for both
   * directions of a forward:
   *
   * * `mode: 'into-collection'` stores the payload as a message in a collection,
   *   either an existing one or a new one created inline. This is the entry the
   *   per-message action rows (a later task) reuse.
   * * `mode: 'to-thread'` inserts the payload into an agent thread as a
   *   user-role message, with an optional user comment composed ahead of the
   *   forwarded body.
   *
   * Nothing here touches the backend on the collection side (a collection is
   * desktop-local). A forward into a thread stages the payload's file
   * attachments into the target thread's uploads dir (`stage_upload`) so the
   * inserted message carries working media; the text itself still only writes
   * the local thread snapshot.
   */
  import { untrack } from 'svelte';

  import { transport } from '../../transport';
  import { collections } from '../../stores/collections.svelte';
  import { threads } from '../../stores/threads.svelte';
  import { composeForwardedContent, entryFromPayload, type ForwardPayload } from './forward';
  import type { StoredAttachment } from '../../transport/types';
  import type { ChatState } from './state.svelte';

  let {
    payload,
    mode,
    chat = null,
    onclose,
  }: {
    payload: ForwardPayload;
    mode: 'into-collection' | 'to-thread';
    chat?: ChatState | null;
    onclose: () => void;
  } = $props();

  /**
   * Preselect the first destination (or the open thread / new-collection).
   * Read once through `untrack`: the initial pick must not track the live
   * list, or a refresh would silently retarget an open dialog.
   */
  let pick = $state<string>(
    untrack(() =>
      mode === 'into-collection'
        ? (collections.list[0]?.id ?? '')
        : (chat?.threadId || threads.list[0]?.id || ''),
    ),
  );
  let creatingNew = $state(untrack(() => mode === 'into-collection' && collections.list.length === 0));
  let newTitle = $state('');
  let comment = $state('');
  let busy = $state(false);
  let error = $state<string | null>(null);

  const title = $derived(mode === 'into-collection' ? 'Forward to collection' : 'Forward to thread');

  /**
   * Stage the payload's file attachments into the target thread's uploads dir:
   * each staged copy's path replaces the source payload so the inserted
   * message carries working media in the destination thread. URL-sourced
   * attachments need no copy and ride along unchanged.
   */
  async function stageAttachments(
    attachments: StoredAttachment[],
    threadId: string,
  ): Promise<StoredAttachment[]> {
    const staged: StoredAttachment[] = [];
    for (const attachment of attachments) {
      if (attachment.source === 'url') {
        staged.push(attachment);
        continue;
      }
      try {
        const copy = await transport.invoke('stage_upload', {
          sourcePath: attachment.payload,
          threadId,
        });
        staged.push({ ...attachment, payload: copy.path, size: copy.size });
      } catch (err) {
        // A missing or unreadable source aborts the whole forward: nothing is
        // appended, and the dialog names the file instead of leaking a raw
        // io error (or silently dropping the attachment).
        const reason = err instanceof Error ? err.message : String(err);
        throw new Error(
          `Could not copy "${attachment.filename}" into the target thread: ${reason}. Nothing was forwarded.`,
        );
      }
    }
    return staged;
  }

  async function confirm(): Promise<void> {
    if (busy) return;
    error = null;
    if (mode === 'into-collection') {
      if (!creatingNew && pick === '') {
        error = 'Pick a collection, or create a new one.';
        return;
      }
    } else if (pick === '') {
      error = 'Pick a thread to forward into.';
      return;
    }
    busy = true;
    try {
      if (mode === 'into-collection') {
        const targetId = creatingNew ? (await collections.create(newTitle)).id : pick;
        await collections.addEntry(targetId, entryFromPayload(payload));
      } else {
        const content = composeForwardedContent(comment, payload);
        const carried = payload.attachments ?? [];
        const attachments = carried.length > 0 ? await stageAttachments(carried, pick) : undefined;
        if (chat && pick === chat.threadId) {
          await chat.appendLocalUserMessage(content, attachments);
        } else {
          await threads.appendUserMessage(pick, content, attachments);
        }
      }
      onclose();
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    } finally {
      busy = false;
    }
  }
</script>

<svelte:window
  onkeydown={(event) => {
    if (event.key === 'Escape' && !busy) onclose();
  }}
/>

<div
  class="dialog-backdrop"
  data-testid="forward-dialog"
  onclick={(event) => {
    if (event.currentTarget === event.target && !busy) onclose();
  }}
  onkeydown={(event) => {
    if (event.key === 'Escape' && !busy) onclose();
  }}
  role="presentation"
>
  <div class="dialog" role="dialog" aria-modal="true" aria-labelledby="forward-dialog-title">
    <h2 id="forward-dialog-title">{title}</h2>
    <div class="dialog-body">
      <p class="src">
        From <span class="src-title">{payload.sourceThreadTitle || 'this chat'}</span>
        ({payload.role === 'user' ? 'you' : 'chibi'})
      </p>
      <p class="preview" data-testid="forward-preview">{payload.content || '(no text)'}</p>

      {#if mode === 'into-collection'}
        <div class="choices" role="radiogroup" aria-label="Collections">
          {#each collections.list as collection (collection.id)}
            <button
              type="button"
              class="choice"
              class:selected={!creatingNew && pick === collection.id}
              role="radio"
              aria-checked={!creatingNew && pick === collection.id}
              onclick={() => {
                creatingNew = false;
                pick = collection.id;
              }}
              data-testid="forward-target"
            >
              <span class="choice-title">{collection.title}</span>
              <span class="choice-sub">{collection.entryCount} forwarded</span>
            </button>
          {/each}
          {#if collections.list.length === 0 && !creatingNew}
            <p class="empty">No collections yet: create one below.</p>
          {/if}
          <button
            type="button"
            class="choice new"
            class:selected={creatingNew}
            onclick={() => (creatingNew = true)}
            data-testid="forward-new-collection"
          >
            New collection
          </button>
        </div>
        {#if creatingNew}
          <input
            class="field"
            placeholder="Collection name"
            data-testid="forward-new-title-input"
            bind:value={newTitle}
            onkeydown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                void confirm();
              }
            }}
          />
        {/if}
      {:else}
        <textarea
          class="field area"
          rows="2"
          placeholder="Add a comment (optional)"
          data-testid="forward-comment"
          bind:value={comment}
        ></textarea>
        <div class="choices" role="radiogroup" aria-label="Threads">
          {#each threads.list as thread (thread.id)}
            <button
              type="button"
              class="choice"
              class:selected={pick === thread.id}
              role="radio"
              aria-checked={pick === thread.id}
              onclick={() => (pick = thread.id)}
              data-testid="forward-target"
            >
              <span class="choice-title">{thread.title}</span>
            </button>
          {/each}
          {#if threads.list.length === 0}
            <p class="empty">No threads to forward into yet.</p>
          {/if}
        </div>
      {/if}

      {#if error !== null}
        <p class="error" role="alert" data-testid="forward-error">{error}</p>
      {/if}
    </div>
    <div class="dialog-actions">
      <button type="button" class="btn-cancel" onclick={onclose} data-testid="forward-cancel">
        Cancel
      </button>
      <button
        type="button"
        class="btn-confirm"
        disabled={busy}
        onclick={() => void confirm()}
        data-testid="forward-confirm"
      >
        Forward
      </button>
    </div>
  </div>
</div>

<style>
  .dialog-backdrop {
    position: fixed;
    inset: 0;
    z-index: 70;
    display: grid;
    place-items: center;
    background: var(--scrim);
  }

  .dialog {
    width: min(460px, calc(100vw - 48px));
    max-height: calc(100vh - 64px);
    display: flex;
    flex-direction: column;
    background: var(--bg-panel);
    border: 1px solid var(--border-strong);
    border-radius: var(--r-lg);
    box-shadow: var(--shadow-pop);
    padding: var(--sp-5);
  }

  .dialog h2 {
    font-size: var(--fs-lg);
    font-weight: 600;
    color: var(--text-primary);
    margin-bottom: var(--sp-2);
  }

  .dialog-body {
    min-height: 0;
    overflow-y: auto;
    font-size: var(--fs-sm);
    color: var(--text-secondary);
  }

  .src {
    margin-bottom: var(--sp-1);
  }

  .src-title {
    font-weight: 600;
    color: var(--text-primary);
  }

  .preview {
    max-height: 96px;
    overflow: hidden;
    white-space: pre-wrap;
    padding: var(--sp-2) var(--sp-3);
    margin-bottom: var(--sp-3);
    border: 1px solid var(--border);
    border-radius: var(--r-md);
    background: var(--bg-elevated);
    color: var(--text-muted);
    font-size: var(--fs-xs);
  }

  .choices {
    display: flex;
    flex-direction: column;
    gap: 4px;
    margin-bottom: var(--sp-2);
  }

  .choice {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: var(--sp-2);
    width: 100%;
    text-align: left;
    padding: 6px 10px;
    border: 1px solid var(--border);
    border-radius: var(--r-md);
    color: var(--text-primary);
    font-size: var(--fs-sm);
  }

  .choice:hover {
    border-color: var(--border-strong);
    background: var(--bg-elevated);
  }

  .choice.selected {
    border-color: var(--accent);
    background: var(--accent-dim);
  }

  .choice-title {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .choice-sub {
    flex: none;
    color: var(--text-faint);
    font-size: var(--fs-xs);
  }

  .empty {
    color: var(--text-faint);
    font-size: var(--fs-xs);
    padding: var(--sp-1) var(--sp-2);
  }

  .field {
    display: block;
    width: 100%;
    margin-bottom: var(--sp-2);
    padding: 6px 10px;
    border: 1px solid var(--border-strong);
    border-radius: var(--r-md);
    background: var(--bg-elevated);
    color: var(--text-primary);
    font-size: var(--fs-sm);
    font-family: inherit;
  }

  .field:focus {
    outline: none;
    border-color: var(--accent);
  }

  .area {
    resize: vertical;
  }

  .error {
    color: var(--danger-text, var(--text-primary));
    font-size: var(--fs-xs);
  }

  .dialog-actions {
    display: flex;
    justify-content: flex-end;
    gap: var(--sp-2);
    margin-top: var(--sp-4);
  }

  .btn-cancel {
    padding: 6px 14px;
    border: 1px solid var(--border-strong);
    border-radius: var(--r-md);
    background: var(--bg-elevated);
    color: var(--text-primary);
    font-size: var(--fs-sm);
    font-weight: 500;
  }

  .btn-confirm {
    padding: 6px 14px;
    border: none;
    border-radius: var(--r-md);
    background: var(--accent);
    color: #fff;
    font-size: var(--fs-sm);
    font-weight: 500;
  }

  .btn-confirm:disabled {
    opacity: 0.6;
  }
</style>
