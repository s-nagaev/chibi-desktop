<script lang="ts">
  /**
   * Confirmation dialog (mockup modal language: scrim backdrop + centered
   * panel card). Generic: title, body snippet, labels and a destructive
   * toggle. Escape and a backdrop click cancel; the confirm button resolves.
   * The cancel button takes focus on open so Enter/Escape act on the safe
   * action first.
   */
  import type { Snippet } from 'svelte';

  let {
    title,
    confirmLabel = 'Delete',
    cancelLabel = 'Cancel',
    destructive = true,
    onconfirm,
    oncancel,
    children,
  }: {
    title: string;
    confirmLabel?: string;
    cancelLabel?: string;
    destructive?: boolean;
    onconfirm: () => void;
    oncancel: () => void;
    children?: Snippet;
  } = $props();

  /** jsdom has no real focus events; focus on mount. */
  function autofocus(node: HTMLButtonElement): void {
    node.focus();
  }
</script>

<svelte:window
  onkeydown={(event) => {
    if (event.key === 'Escape') oncancel();
  }}
/>

<div
  class="dialog-backdrop"
  data-testid="confirm-dialog"
  onclick={(event) => {
    if (event.currentTarget === event.target) oncancel();
  }}
  onkeydown={(event) => {
    if (event.key === 'Escape') oncancel();
  }}
  role="presentation"
>
  <div class="dialog" role="dialog" aria-modal="true" aria-labelledby="confirm-dialog-title">
    <h2 id="confirm-dialog-title">{title}</h2>
    <div class="dialog-body">{@render children?.()}</div>
    <div class="dialog-actions">
      <button
        type="button"
        class="btn-cancel"
        use:autofocus
        onclick={oncancel}
        data-testid="confirm-cancel"
      >
        {cancelLabel}
      </button>
      <button
        type="button"
        class="btn-confirm"
        class:danger={destructive}
        onclick={onconfirm}
        data-testid="confirm-delete"
      >
        {confirmLabel}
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
    animation: backdrop-in 0.12s ease;
  }

  .dialog {
    width: min(400px, calc(100vw - 48px));
    background: var(--bg-panel);
    border: 1px solid var(--border-strong);
    border-radius: var(--r-lg);
    box-shadow: var(--shadow-pop);
    padding: var(--sp-5);
    animation: dialog-in 0.12s ease;
  }

  @keyframes backdrop-in {
    from {
      opacity: 0;
    }
  }

  @keyframes dialog-in {
    from {
      opacity: 0;
      transform: translateY(6px) scale(0.97);
    }
  }

  .dialog h2 {
    font-size: var(--fs-lg);
    font-weight: 600;
    color: var(--text-primary);
    margin-bottom: var(--sp-2);
  }

  .dialog-body {
    font-size: var(--fs-sm);
    color: var(--text-secondary);
    line-height: 1.55;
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

  .btn-cancel:hover {
    background: var(--bg-panel);
    border-color: var(--text-faint);
  }

  .btn-confirm {
    padding: 6px 14px;
    border: none;
    border-radius: var(--r-md);
    background: var(--bg-elevated);
    color: var(--text-primary);
    font-size: var(--fs-sm);
    font-weight: 500;
  }

  /* No danger-ink token exists in themes.css; white on the danger fill is
     the readable pairing across all themes. */
  .btn-confirm.danger {
    background: var(--danger);
    color: #fff;
  }

  .btn-confirm.danger:hover {
    filter: brightness(1.08);
  }
</style>
