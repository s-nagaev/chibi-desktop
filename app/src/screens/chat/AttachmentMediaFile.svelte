<script lang="ts">
  /**
   * Assistant file row (mockup `.att-file-row`): the stored file with its
   * download button, or the caption-only row for every attachment that has
   * no inline rendering. The download flow itself stays in the parent, which
   * also drives the compact download control of the user chip.
   */
  import type { AttachmentView } from './media';

  let {
    view,
    displayName,
    sizeLabel,
    downloading,
    ondownload,
  }: {
    view: AttachmentView;
    displayName: string;
    sizeLabel: string;
    /** True while the download command is in flight. */
    downloading: boolean;
    /** A click on the Download button starts the save flow. */
    ondownload: () => void;
  } = $props();
</script>

{#if view.source === 'file'}
  <div class="att-file-row" data-testid="att-file">
    <span class="att-ico" aria-hidden="true">
      <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="M4 1.5h5l3 3v10H4v-13z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/><path d="M9 1.5v3h3" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/><path d="M6 8h4M6 10.5h4" stroke="currentColor" stroke-width="1.1" stroke-linecap="round"/></svg>
    </span>
    <span class="att-fileinfo">
      <span class="att-name">{displayName}</span>
      {#if sizeLabel}<span class="att-size">{sizeLabel}</span>{/if}
    </span>
    <button
      type="button"
      class="att-dl-btn"
      disabled={downloading}
      onclick={() => void ondownload()}
      data-testid="att-download"
    >
      <svg width="12" height="12" viewBox="0 0 14 14" fill="none"><path d="M7 2v7M7 9L3.8 5.8M7 9l3.2-3.2M2.5 12h9" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>
      Download
    </button>
  </div>
{:else}
  <div class="att-file-row" data-testid="att-file">
    <span class="att-ico" aria-hidden="true">
      <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="M4 1.5h5l3 3v10H4v-13z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/><path d="M9 1.5v3h3" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/></svg>
    </span>
    <span class="att-fileinfo">
      <span class="att-name">{displayName}</span>
      {#if view.caption}<span class="att-size">{view.caption}</span>{/if}
    </span>
  </div>
{/if}

<style>
  /* Shared pieces (mockup conv-t6 naming). */
  .att-ico {
    flex: none;
    color: var(--accent-text);
    line-height: 0;
  }

  .att-fileinfo {
    min-width: 0;
    display: flex;
    flex-direction: column;
  }

  .att-name {
    font-weight: 500;
    font-size: var(--fs-xs);
    color: var(--text-primary);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .att-size {
    font-family: var(--font-mono);
    font-size: 10px;
    color: var(--text-faint);
    white-space: nowrap;
  }

  .att-file-row {
    display: flex;
    align-items: center;
    gap: 10px;
    margin: var(--sp-3) 0;
    max-width: 420px;
    padding: 8px 12px;
    border: 1px solid var(--border);
    border-radius: var(--r-md);
    background: var(--bg-panel);
  }

  .att-dl-btn {
    margin-left: auto;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 4px 10px;
    border-radius: var(--r-full);
    border: 1px solid var(--border-strong);
    font-size: var(--fs-xs);
    color: var(--text-secondary);
    background: transparent;
    cursor: pointer;
    flex: none;
  }

  .att-dl-btn:hover:not(:disabled) {
    border-color: var(--accent-ring);
    color: var(--accent-text);
    background: var(--accent-dim);
  }

  .att-dl-btn:disabled {
    opacity: 0.4;
    cursor: default;
  }
</style>
