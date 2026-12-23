<script lang="ts">
  /**
   * Image viewer body for the file pane: the image loads directly from the
   * `viewfile://` custom URI scheme (the `viewfileUrl` helper builds the URL),
   * never through `read_text_file`. It carries zoom and fit controls, the file
   * name, and explicit loading and error states.
   *
   * A media error event carries no HTTP status, so a failed load can only
   * report a generic message (the protocol may have answered 403 or 404, or
   * the bytes may not be a decodable image); Retry re-creates the element.
   */
  let {
    url,
    name,
  }: {
    /** The `viewfile://localhost/<encoded path>` URL to load. */
    url: string;
    /** File name shown in the viewer and used as the alt text. */
    name: string;
  } = $props();

  const MIN_ZOOM = 0.1;
  const MAX_ZOOM = 8;
  const ZOOM_STEP = 1.25;

  type MediaState = 'loading' | 'loaded' | 'error';

  let status = $state<MediaState>('loading');
  /** Fit the image to the pane (true) or use the explicit zoom factor (false). */
  let fitMode = $state<boolean>(true);
  /** Explicit zoom factor relative to the natural image size. */
  let zoom = $state<number>(1);
  /** Natural dimensions reported by the load event; 0 until loaded. */
  let naturalWidth = $state<number>(0);
  let naturalHeight = $state<number>(0);
  /** Bumped by Retry so the `<img>` element is re-created. */
  let retrySeq = $state<number>(0);

  // A new URL starts from scratch: loading, fit mode, zoom 1. Runs on mount
  // too, so a pane path change resets the viewer.
  $effect(() => {
    url;
    status = 'loading';
    fitMode = true;
    zoom = 1;
    naturalWidth = 0;
    naturalHeight = 0;
    retrySeq = 0;
  });

  function onLoad(event: Event): void {
    const img = event.currentTarget as HTMLImageElement;
    naturalWidth = img.naturalWidth;
    naturalHeight = img.naturalHeight;
    status = 'loaded';
  }

  function onError(): void {
    status = 'error';
  }

  function clampZoom(value: number): number {
    return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, value));
  }

  function zoomBy(factor: number): void {
    const base = fitMode ? 1 : zoom;
    fitMode = false;
    zoom = clampZoom(base * factor);
  }

  function fitToPane(): void {
    fitMode = true;
    zoom = 1;
  }

  function retry(): void {
    status = 'loading';
    retrySeq += 1;
  }

  const zoomLabel = $derived(fitMode ? 'Fit' : `${Math.round(zoom * 100)}%`);

  // In manual mode the image is sized from its natural size when known;
  // width-based sizing (instead of a transform) gives the scroller the real
  // size of the zoomed image. Before load the natural size is unknown, so the
  // transform is the fallback.
  const imageStyle = $derived.by(() => {
    if (fitMode) return '';
    if (naturalWidth > 0) {
      const width = Math.max(1, Math.round(naturalWidth * zoom));
      const height =
        naturalHeight > 0 ? `height: ${Math.max(1, Math.round(naturalHeight * zoom))}px;` : '';
      return `width: ${width}px; ${height}`;
    }
    return `transform: scale(${zoom}); transform-origin: center center;`;
  });
</script>

<div class="image-view" data-testid="image-viewer">
  {#if status === 'error'}
    <div class="media-center" data-testid="image-error">
      <p class="media-state-title">Could not open this file</p>
      <p class="media-state-detail" data-testid="image-error-name">{name}</p>
      <p class="media-state-hint">The image could not be loaded.</p>
      <button type="button" class="btn media-retry" onclick={retry} data-testid="image-retry">
        Retry
      </button>
    </div>
  {:else}
    <div class="media-toolbar" data-testid="image-toolbar">
      <span class="media-name" title={name} data-testid="image-name">{name}</span>
      <div class="zoom-controls">
        <button
          type="button"
          class="btn zoom-btn"
          title="Zoom out"
          aria-label="Zoom out"
          onclick={() => zoomBy(1 / ZOOM_STEP)}
          data-testid="image-zoom-out"
        >
          -
        </button>
        <span class="zoom-label" data-testid="image-zoom-label">{zoomLabel}</span>
        <button
          type="button"
          class="btn zoom-btn"
          title="Zoom in"
          aria-label="Zoom in"
          onclick={() => zoomBy(ZOOM_STEP)}
          data-testid="image-zoom-in"
        >
          +
        </button>
        <button
          type="button"
          class="btn zoom-btn zoom-fit"
          class:on={fitMode}
          title="Fit to pane"
          aria-label="Fit to pane"
          aria-pressed={fitMode}
          onclick={fitToPane}
          data-testid="image-fit"
        >
          Fit
        </button>
      </div>
    </div>
    <div class="image-stage" data-testid="image-stage">
      {#key retrySeq}
        <img
          class="image-el"
          class:fit={fitMode}
          src={url}
          alt={name}
          style={imageStyle}
          onload={onLoad}
          onerror={onError}
          data-testid="image-el"
        />
      {/key}
      {#if status === 'loading'}
        <div class="media-overlay" data-testid="image-loading">Loading…</div>
      {/if}
    </div>
  {/if}
</div>

<style>
  .image-view {
    display: flex;
    flex-direction: column;
    height: 100%;
    min-height: 0;
  }

  .media-toolbar {
    display: flex;
    align-items: center;
    gap: var(--sp-3);
    flex: none;
    padding: var(--sp-2) var(--sp-5);
    border-bottom: 1px solid var(--border);
    background: var(--bg-app);
  }

  .media-name {
    min-width: 0;
    font-family: var(--font-mono);
    font-size: var(--fs-xs);
    color: var(--text-muted);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .zoom-controls {
    display: flex;
    align-items: center;
    gap: var(--sp-1);
    margin-left: auto;
    flex: none;
  }

  /* Two-class selector so it wins over the global `.btn` padding. */
  .zoom-controls .zoom-btn {
    min-width: 26px;
    padding: 2px var(--sp-2);
    justify-content: center;
    border-radius: var(--r-sm);
    font-family: var(--font-mono);
    font-size: var(--fs-xs);
  }

  .zoom-controls .zoom-btn.on {
    color: var(--accent-text);
    border-color: var(--accent);
    background: var(--bg-elevated);
  }

  .zoom-label {
    min-width: 44px;
    text-align: center;
    font-family: var(--font-mono);
    font-size: var(--fs-xs);
    color: var(--text-muted);
    font-variant-numeric: tabular-nums;
  }

  .image-stage {
    position: relative;
    flex: 1;
    min-height: 0;
    display: flex;
    overflow: auto;
    padding: var(--sp-4);
    background: var(--bg-code);
  }

  /* Auto margins center the image when it fits and degrade to the start edge
     (so the scroller can still reach every side) when it overflows. */
  .image-el {
    display: block;
    margin: auto;
  }

  .image-el.fit {
    max-width: 100%;
    max-height: 100%;
    width: auto;
    height: auto;
    object-fit: contain;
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
