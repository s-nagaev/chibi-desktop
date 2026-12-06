<script lang="ts">
  /**
   * Copy context menu for a chat message (roadmap item 6): two copy actions
   * plus, when the caller provides it, a "Forward to collection" action that
   * hands the message off to the forward dialog. `ChatMessage.content` stores
   * the markdown source for both roles (user input goes through the same
   * pipeline, see MessageBubble), so today the two copy actions copy the same
   * text; the split keeps the menu shape for a future plain-text extraction of
   * the assistant role. The third roadmap action, Pin, is a separate design
   * track and intentionally absent here.
   */
  import { copyText } from '../../lib/clipboard';
  import { errors } from '../../stores/errors.svelte';

  let {
    x,
    y,
    text,
    onforward,
    onclose,
  }: {
    x: number;
    y: number;
    text: string;
    /** Forward this message into a collection; omitted hides the action. */
    onforward?: () => void;
    onclose: () => void;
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

  async function copyAs(markdown: boolean): Promise<void> {
    try {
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
  {#if onforward}
    <button
      type="button"
      class="ctx-item"
      role="menuitem"
      data-testid="msg-forward-action"
      onclick={() => onforward?.()}
    >
      Forward to collection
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
