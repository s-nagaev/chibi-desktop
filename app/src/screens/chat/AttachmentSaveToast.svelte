<script lang="ts">
  /**
   * Non-modal attachment-save feedback toast, the shared box the chat pane's
   * and the collection pane's Save flows show (`Saved to ...` on success, the
   * backend's message in the error styling on failure). Purely
   * presentational: the caller owns the message state and the auto-dismiss
   * timer, the box is fixed to the bottom center above everything else.
   */
  let { text, kind, testid }: { text: string; kind: 'ok' | 'error'; testid: string } = $props();
</script>

<div class="save-toast" class:toast-error={kind === 'error'} role="status" data-testid={testid}>
  {text}
</div>

<style>
  /* Same box as the file pane's save toast. */
  .save-toast {
    position: fixed;
    left: 50%;
    bottom: 24px;
    transform: translateX(-50%);
    z-index: 80;
    max-width: 70vw;
    padding: 8px 14px;
    border: 1px solid var(--border-strong);
    border-radius: var(--r-md);
    background: var(--bg-elevated);
    color: var(--text-primary);
    font-size: var(--fs-sm);
    overflow-wrap: anywhere;
    box-shadow: 0 8px 24px rgb(0 0 0 / 35%);
  }

  .save-toast.toast-error {
    border-color: var(--danger-border);
    color: var(--danger);
  }
</style>
