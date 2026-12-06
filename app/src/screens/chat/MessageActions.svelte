<script lang="ts">
  /**
   * Compact action row under one chat message: copy, delete (a UI-only hide,
   * strict confirmation lives in ChatScreen) and forward. Rendered by
   * ChatScreen next to each settled bubble; a still-streaming message keeps
   * copy only, since delete and forward are meaningless mid-turn. Copy
   * reuses the context menu's clipboard path including its error banner;
   * delete and forward delegate to ChatScreen callbacks. Forward shows only
   * when the collections seam is registered (forward.ts), so the row never
   * offers a dead button.
   */
  import type { ChatMessage } from './state.svelte';
  import { copyText } from '../../lib/clipboard';
  import { errors } from '../../stores/errors.svelte';
  import { collectionStore } from './forward';

  let {
    message,
    onhide,
    onforward,
  }: {
    message: ChatMessage;
    onhide: (message: ChatMessage) => void;
    onforward: (message: ChatMessage) => void;
  } = $props();

  let copied = $state(false);

  async function copy(): Promise<void> {
    try {
      const ok = await copyText(message.content);
      if (!ok) throw new Error('clipboard write rejected');
      copied = true;
      setTimeout(() => (copied = false), 900);
    } catch {
      errors.push('clipboard-error', 'Could not copy the message to the clipboard.', 'copy');
    }
  }
</script>

<div class="actions {message.role}" data-testid="msg-actions">
  <button
    type="button"
    class="action"
    title={copied ? 'Copied' : 'Copy'}
    aria-label={copied ? 'Copied' : 'Copy'}
    data-testid="msg-action-copy"
    onclick={() => void copy()}
  >
    {#if copied}
      <svg width="12" height="12" viewBox="0 0 12 12" fill="none"><path d="M2 6.5l2.6 2.6L10 3.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>
    {:else}
      <svg width="12" height="12" viewBox="0 0 12 12" fill="none"><rect x="3.6" y="3.6" width="6.4" height="6.4" rx="1" stroke="currentColor" stroke-width="1.1"/><path d="M8.4 2.4H3a1 1 0 00-1 1v5" stroke="currentColor" stroke-width="1.1" stroke-linecap="round"/></svg>
    {/if}
  </button>
  {#if !message.streaming}
    <button
      type="button"
      class="action"
      title="Delete (hides the message from the transcript only)"
      aria-label="Delete message (hides it from the transcript only)"
      data-testid="msg-action-delete"
      onclick={() => onhide(message)}
    >
      <svg width="12" height="12" viewBox="0 0 12 12" fill="none"><path d="M2 3.2h8M4.8 3V2.2a.8.8 0 01.8-.8h.8a.8.8 0 01.8.8V3M3.2 3.2l.4 6.2a.9.9 0 00.9.8h3a.9.9 0 00.9-.8l.4-6.2M4.9 5.2v3.2M7.1 5.2v3.2" stroke="currentColor" stroke-width="1.1" stroke-linecap="round"/></svg>
    </button>
    {#if collectionStore.seam !== null}
      <button
        type="button"
        class="action"
        title="Forward to a collection"
        aria-label="Forward message to a collection"
        data-testid="msg-action-forward"
        onclick={() => onforward(message)}
      >
        <svg width="12" height="12" viewBox="0 0 12 12" fill="none"><path d="M2 9.5V8a3 3 0 013-3h5M8 2.5L10.5 5 8 7.5" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/></svg>
      </button>
    {/if}
  {/if}
</div>

<style>
  .actions {
    display: flex;
    align-items: center;
    gap: 2px;
    margin-top: 2px;
    /* Hidden until the reader hovers the message block (or focuses a
       control); ChatScreen owns the reveal rules, keyed on the wrapper. */
    opacity: 0;
    visibility: hidden;
    transition: opacity 0.12s ease;
  }

  .actions.user {
    justify-content: flex-end;
  }

  .action {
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
  }

  .action:hover {
    background: var(--bg-panel);
    color: var(--text-primary);
  }
</style>
