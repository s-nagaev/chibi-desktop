<script lang="ts">
  /**
   * Composer attachment strip: one chip per staged upload above the textarea,
   * every state of the approved mockup (copying with an indeterminate or a
   * reported progress bar, ready with thumbnail and size, error with retry).
   * The composer owns the chip array and the upload pipeline; the strip only
   * renders the list and hands retry / remove back to the composer.
   */
  import { formatBytes, progressLabel, uploadPercent } from './attachments';
  import type { ComposerAttachment } from './attachments';

  let {
    attachments,
    onretry,
    onremove,
  }: {
    attachments: ComposerAttachment[];
    onretry: (entry: ComposerAttachment) => void;
    onremove: (entry: ComposerAttachment) => void;
  } = $props();
</script>

<div class="att-strip" data-testid="attachment-strip">
  {#each attachments as att (att.id)}
    <div
      class="att-chip"
      class:uploading={att.state === 'copying'}
      class:error={att.state === 'error'}
      data-testid="att-chip"
      data-state={att.state}
    >
      {#if att.state === 'copying'}
        <span class="att-spin" aria-hidden="true"></span>
      {:else if att.kind === 'image' && att.previewUrl}
        <img class="att-thumb" src={att.previewUrl} alt="" />
      {:else}
        <span class="att-ico" aria-hidden="true">
          {#if att.kind === 'image'}
            <svg width="14" height="14" viewBox="0 0 14 14" fill="none"><rect x="1.5" y="2.5" width="11" height="9" rx="1.5" stroke="currentColor" stroke-width="1.2"/><circle cx="5" cy="5.5" r="1" fill="currentColor"/><path d="M2.5 10l3-2.8 2 1.8 2.2-2.2 2.8 3.2" stroke="currentColor" stroke-width="1.1" stroke-linejoin="round"/></svg>
          {:else if att.kind === 'audio'}
            <svg width="14" height="14" viewBox="0 0 14 14" fill="none"><path d="M8.5 2.5v7a1.8 1.8 0 11-1.2-1.7V3.6L3.5 4.8v5.4a1.8 1.8 0 11-1.2-1.7V4l6.2-1.7v.2z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/></svg>
          {:else if att.kind === 'video'}
            <svg width="14" height="14" viewBox="0 0 14 14" fill="none"><rect x="1.5" y="2.5" width="11" height="9" rx="1.5" stroke="currentColor" stroke-width="1.2"/><path d="M6 5.2v3.6L9.2 7 6 5.2z" fill="currentColor"/></svg>
          {:else}
            <svg width="14" height="14" viewBox="0 0 14 14" fill="none"><path d="M4 1.5h5l3 3v10H4v-13z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/><path d="M9 1.5v3h3" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/></svg>
          {/if}
        </span>
      {/if}
      <span class="att-fileinfo">
        <span class="att-name">{att.filename}</span>
        {#if att.state === 'copying'}
          {#if att.progress}
            <span class="att-size" data-testid="att-progress">
              {progressLabel(att.progress)}
            </span>
            <span class="att-bar determinate">
              <i style="width: {uploadPercent(att.progress)}%"></i>
            </span>
          {:else}
            <span class="att-size">Copying…</span>
            <span class="att-bar"><i></i></span>
          {/if}
        {:else if att.state === 'error'}
          <span class="att-err">{att.error}</span>
        {:else if att.staged}
          <span class="att-size">
            {formatBytes(att.staged.size)}{#if att.describeCopy}&nbsp;· vision copy{/if}
          </span>
        {/if}
      </span>
      {#if att.state === 'error'}
        <button
          type="button"
          class="att-act retry"
          title="Retry"
          aria-label="Retry upload of {att.filename}"
          onclick={() => onretry(att)}
          data-testid="att-retry"
        >
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none"><path d="M10 6a4 4 0 11-1.2-2.8M10 1.5V4H7.5" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>
        </button>
      {/if}
      <button
        type="button"
        class="att-act"
        title={att.state === 'copying' ? 'Cancel upload' : 'Remove'}
        aria-label="Remove {att.filename}"
        onclick={() => onremove(att)}
        data-testid="att-remove"
      >
        <svg width="11" height="11" viewBox="0 0 12 12" fill="none"><path d="M3 3l6 6M9 3l-6 6" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>
      </button>
    </div>
  {/each}
</div>

<style>
  /* Attachment chips (mockup conv-t6 composer states): a horizontal strip
     above the textarea, one chip per staged upload. */
  .att-strip {
    display: flex;
    flex-wrap: wrap;
    gap: var(--sp-2);
    padding: var(--sp-3) var(--sp-3) 0;
  }

  .att-chip {
    display: inline-flex;
    align-items: center;
    gap: var(--sp-2);
    max-width: 280px;
    padding: 6px 10px;
    border: 1px solid var(--border-strong);
    border-radius: var(--r-md);
    background: var(--bg-panel);
  }

  .att-chip .att-ico {
    flex: none;
    color: var(--accent-text);
    line-height: 0;
  }

  .att-chip .att-thumb {
    flex: none;
    width: 26px;
    height: 26px;
    border-radius: var(--r-sm);
    object-fit: cover;
    background: var(--bg-code);
  }

  .att-chip .att-fileinfo {
    min-width: 0;
    display: flex;
    flex-direction: column;
  }

  .att-chip .att-name {
    font-weight: 500;
    font-size: var(--fs-xs);
    color: var(--text-primary);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .att-chip .att-size {
    font-family: var(--font-mono);
    font-size: 10px;
    color: var(--text-faint);
    white-space: nowrap;
  }

  .att-chip .att-err {
    font-size: 10px;
    color: var(--danger);
    opacity: 0.85;
  }

  .att-act {
    flex: none;
    width: 24px;
    height: 24px;
    display: grid;
    place-items: center;
    border-radius: var(--r-sm);
    color: var(--text-muted);
    background: transparent;
    border: none;
    cursor: pointer;
  }

  .att-act:hover {
    background: var(--bg-elevated);
    color: var(--text-primary);
  }

  .att-act.retry {
    color: var(--warning);
  }

  /* Copying state: accent ring, spinner and a bar, indeterminate (pulsing)
     until the first progress event lands, then determinate at the reported
     percent (mockup conv-t6: `62% · 3.1 of 5.0 MB`). */
  .att-chip.uploading {
    border-color: var(--accent-ring);
  }

  .att-chip.uploading .att-ico {
    color: var(--accent-text);
  }

  .att-spin {
    width: 12px;
    height: 12px;
    flex: none;
    border-radius: var(--r-full);
    border: 2px solid var(--accent-dim);
    border-top-color: var(--accent);
    animation: att-spin 0.9s linear infinite;
  }

  @keyframes att-spin {
    to {
      transform: rotate(360deg);
    }
  }

  .att-bar {
    width: 96px;
    height: 4px;
    margin-top: 4px;
    background: var(--bg-input);
    border-radius: var(--r-full);
    overflow: hidden;
  }

  .att-bar i {
    display: block;
    height: 100%;
    width: 40%;
    background: var(--accent);
    border-radius: var(--r-full);
    animation: att-slide 1.2s ease-in-out infinite;
  }

  /* Determinate variant: the width comes from the reported percent and the
     slide animation stops. */
  .att-bar.determinate i {
    animation: none;
    transform: none;
    transition: width 0.15s ease;
  }

  @keyframes att-slide {
    0% {
      transform: translateX(-100%);
    }
    100% {
      transform: translateX(250%);
    }
  }

  /* Error state. */
  .att-chip.error {
    border-color: var(--danger-border);
    background: var(--danger-bg);
  }

  .att-chip.error .att-name {
    color: var(--danger);
  }
</style>
