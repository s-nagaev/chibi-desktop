<script lang="ts">
  /**
   * Message context menu: Copy and Copy as Markdown (roadmap item 6), the
   * "Read aloud" item for the text highlighted inside the bubble when the
   * menu opened (plan task 3, speech routed through the shared SpeechService
   * by ChatScreen), the "Forward to collection" action that hands the message
   * off to the forward
   * dialog, the actions on the one attachment the menu opened on (Forward
   * file, Save...), and the per-message Delete (a UI-only hide; the strict
   * confirmation lives in ChatScreen). `ChatMessage.content` stores the
   * markdown source for both roles (user input goes through the same
   * pipeline, see MessageBubble), so with no selection the two copy actions
   * copy the same text; the split keeps the menu shape for a future
   * plain-text extraction of the assistant role. When text is highlighted
   * inside the bubble, both copy actions copy only that selection (the raw
   * captured text keeps its line breaks; the read-aloud capture stays
   * whitespace-collapsed). The third roadmap action, Pin, is a separate design
   * track and intentionally absent here. Delete and forward stay off a
   * streaming message.
   */
  import type { ChatMessage } from './state.svelte';
  import { copyText } from '../../lib/clipboard';
  import { errors } from '../../stores/errors.svelte';
  import { appSettings } from '../../stores/settings.svelte';

  let {
    x,
    y,
    message,
    onclose,
    ondelete,
    onforward,
    onforwardfile,
    onsavefile,
    onreadaloud,
    selection = '',
    readSelection = '',
  }: {
    x: number;
    y: number;
    message: ChatMessage;
    onclose: () => void;
    ondelete?: (message: ChatMessage) => void;
    /** Forward this message into a collection; omitted hides the action. */
    onforward?: (message: ChatMessage) => void;
    /**
     * Forward the one attachment the menu was opened on (the caller resolves
     * it from the right-click target); omitted hides the action.
     */
    onforwardfile?: () => void;
    /**
     * Save the one attachment the menu was opened on to a destination the
     * user picks in the native dialog; omitted hides the action.
     */
    onsavefile?: () => void;
    /**
     * Speak the highlighted text (plan task 3); the caller captured it when
     * the menu opened. Omitted, or an empty `readSelection` (no highlight, or
     * one outside the bubble), hides the action. Same settings gate as the
     * message action row's full-message speaker.
     */
    onreadaloud?: () => void;
    /**
     * The raw text highlighted inside the bubble when the menu opened; Copy
     * and Copy as Markdown copy this instead of the whole message when it is
     * non-empty (line breaks preserved).
     */
    selection?: string;
    /** The read-aloud capture (whitespace collapsed) of the same highlight. */
    readSelection?: string;
  } = $props();

  let menu: HTMLDivElement | null = $state(null);
  let left = $state(0);
  let top = $state(0);

  // Viewport-safe placement: one getBoundingClientRect pass per open/prop
  // change, shifted/flipped near the edges. Enough for a two-item menu; the
  // effect flushes before paint, so there is no visible jump from 0,0.
  $effect(() => {
    const el = menu;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const margin = 8;
    left = Math.max(margin, Math.min(x, window.innerWidth - rect.width - margin));
    top =
      y + rect.height > window.innerHeight - margin
        ? Math.max(margin, y - rect.height)
        : y;
  });

  /** Which item shows the transient "Copied" confirmation, if any. */
  let copied = $state<'copy' | 'markdown' | null>(null);

  // Same gate as the action-row speaker (MessageActions): read-aloud off in
  // the app settings hides the item entirely.
  const ttsEnabled = $derived(appSettings.settings?.ttsEnabled !== false);
  const canReadSelection = $derived(
    ttsEnabled && readSelection !== '' && onreadaloud !== undefined,
  );

  async function copyAs(markdown: boolean): Promise<void> {
    try {
      // Both actions copy the highlight when there is one: the raw capture
      // keeps the selection's own line breaks. With no selection the whole
      // stored markdown source is copied (the existing behavior; the content
      // IS the markdown for both roles).
      const text = selection !== '' ? selection : message.content;
      const ok = await copyText(text);
      if (!ok) throw new Error('clipboard write rejected');
      copied = markdown ? 'markdown' : 'copy';
      setTimeout(onclose, 900);
    } catch {
      errors.push('clipboard-error', 'Could not copy the message to the clipboard.', 'copy');
      onclose();
    }
  }
</script>

<div
  class="ctx-menu"
  role="menu"
  data-msg-menu=""
  data-testid="message-context-menu"
  bind:this={menu}
  style="left: {left}px; top: {top}px;"
>
  <button
    type="button"
    class="ctx-item"
    role="menuitem"
    data-testid="msg-copy-action"
    onclick={() => void copyAs(false)}
  >
    {copied === 'copy' ? 'Copied' : 'Copy'}
  </button>
  <button
    type="button"
    class="ctx-item"
    role="menuitem"
    data-testid="msg-copy-md-action"
    onclick={() => void copyAs(true)}
  >
    {copied === 'markdown' ? 'Copied' : 'Copy as Markdown'}
  </button>
  {#if canReadSelection}
    <button
      type="button"
      class="ctx-item"
      role="menuitem"
      data-testid="msg-read-selection-action"
      onclick={() => {
        onreadaloud?.();
        onclose();
      }}
    >
      Read aloud
    </button>
  {/if}
  {#if onforward !== undefined && !message.streaming}
    <button
      type="button"
      class="ctx-item"
      role="menuitem"
      data-testid="msg-forward-action"
      onclick={() => {
        onforward?.(message);
        onclose();
      }}
    >
      Forward to collection
    </button>
  {/if}
  {#if onforwardfile !== undefined && !message.streaming}
    <button
      type="button"
      class="ctx-item"
      role="menuitem"
      data-testid="msg-forward-file-action"
      onclick={() => {
        onforwardfile?.();
        onclose();
      }}
    >
      Forward file
    </button>
  {/if}
  {#if onsavefile !== undefined && !message.streaming}
    <button
      type="button"
      class="ctx-item"
      role="menuitem"
      data-testid="msg-save-file-action"
      onclick={() => {
        onsavefile?.();
        onclose();
      }}
    >
      Save...
    </button>
  {/if}
  {#if ondelete !== undefined && !message.streaming}
    <button
      type="button"
      class="ctx-item"
      role="menuitem"
      data-testid="msg-delete-action"
      onclick={() => {
        ondelete?.(message);
        onclose();
      }}
    >
      Delete
    </button>
  {/if}
</div>

<style>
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
