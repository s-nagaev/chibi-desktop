<script lang="ts">
  /**
   * Video viewer body for the file pane: a native `<video controls
   * preload="metadata">` loading directly from the `viewfile://` custom URI
   * scheme (Range requests are served by the protocol), never through
   * `read_text_file`. It carries the file name and explicit loading and error
   * states.
   *
   * A media error event carries no HTTP status, so a failed load can only
   * report a generic message (the protocol may have answered 403 or 404, or
   * the webview may lack a codec for the container); Retry re-creates the
   * element.
   */
  import { playback } from '../../stores/playback.svelte';

  let {
    url,
    name,
  }: {
    /** The `viewfile://localhost/<encoded path>` URL to load. */
    url: string;
    /** File name shown in the viewer and used as the aria label. */
    name: string;
  } = $props();

  type MediaState = 'loading' | 'loaded' | 'error';

  let status = $state<MediaState>('loading');
  /** Bumped by Retry so the `<video>` element is re-created. */
  let retrySeq = $state<number>(0);

  // A new URL starts from scratch: loading, fresh element. Runs on mount too,
  // so a pane path change resets the viewer.
  $effect(() => {
    url;
    status = 'loading';
    retrySeq = 0;
  });

  function onLoadedMetadata(): void {
    status = 'loaded';
  }

  function onError(): void {
    status = 'error';
  }

  /** A video start cancels active read-aloud (same rule as the lightbox). */
  function onPlay(): void {
    playback.noteVideoStart();
  }

  function retry(): void {
    status = 'loading';
    retrySeq += 1;
  }
</script>

<div class="video-view" data-testid="video-viewer">
  {#if status === 'error'}
    <div class="media-center" data-testid="video-error">
      <p class="media-state-title">Could not open this file</p>
      <p class="media-state-detail" data-testid="video-error-name">{name}</p>
      <p class="media-state-hint">The video could not be loaded.</p>
      <button type="button" class="btn media-retry" onclick={retry} data-testid="video-retry">
        Retry
      </button>
    </div>
  {:else}
    <div class="video-stage" data-testid="video-stage">
      {#key retrySeq}
        <video
          class="video-el"
          src={url}
          controls
          preload="metadata"
          aria-label="Video {name}"
          onloadedmetadata={onLoadedMetadata}
          onerror={onError}
          onplay={onPlay}
          data-testid="video-el"
        >
          <track kind="captions" />
        </video>
      {/key}
      {#if status === 'loading'}
        <div class="media-overlay" data-testid="video-loading">Loading…</div>
      {/if}
    </div>
  {/if}
</div>

<style>
  .video-view {
    display: flex;
    flex-direction: column;
    height: 100%;
    min-height: 0;
  }

  .video-stage {
    position: relative;
    flex: 1;
    min-height: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: var(--sp-4);
    background: var(--bg-code);
  }

  .video-el {
    display: block;
    max-width: 100%;
    max-height: 100%;
    min-width: 0;
    min-height: 0;
    border-radius: var(--r-sm);
    background: #000;
  }

  .media-overlay {
    position: absolute;
    inset: 0;
    display: grid;
    place-items: center;
    color: var(--text-muted);
    font-size: var(--fs-sm);
    pointer-events: none;
  }

  .media-center {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: var(--sp-2);
    flex: 1;
    min-height: 0;
    padding: var(--sp-6) var(--sp-5);
    text-align: center;
  }

  .media-state-title {
    font-size: var(--fs-md);
    font-weight: 600;
    color: var(--text-primary);
  }

  .media-state-detail {
    color: var(--text-muted);
    font-size: var(--fs-sm);
    overflow-wrap: anywhere;
  }

  .media-state-hint {
    color: var(--text-faint);
    font-size: var(--fs-xs);
  }

  .media-retry {
    margin-top: var(--sp-3);
  }
</style>
