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
   *
   * Preview frame: as soon as the metadata is loaded, the frame at 10 seconds
   * (or half the duration when the video is shorter) is captured through an
   * offscreen canvas and shown above the video and as its poster. The time
   * input and the "Capture frame" button let the user pick another second and
   * retake the frame. The visible `<video>` is never re-created by a capture,
   * and a capture hands back the playback position and playing state it
   * borrowed, so playback and seeking keep working.
   *
   * The video is loaded with `crossorigin="anonymous"`: the `viewfile://`
   * protocol answers with `Access-Control-Allow-Origin: *`, and without a
   * CORS-enabled fetch the canvas would be tainted and `toDataURL` would throw.
   */
  import { playback } from '../../stores/playback.svelte';
  import { captureVideoFrame, resolveFrameTime, DEFAULT_FRAME_TIME } from './videoFrame';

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
  type FrameState = 'idle' | 'capturing' | 'captured' | 'error';

  let status = $state<MediaState>('loading');
  /** Bumped by Retry so the `<video>` element is re-created. */
  let retrySeq = $state<number>(0);

  /** The live `<video>` element; the capture reads the frame from it. */
  let videoEl = $state<HTMLVideoElement | null>(null);
  /** The requested frame time, in seconds (the input's value). */
  let frameSec = $state<number>(DEFAULT_FRAME_TIME);
  let frameStatus = $state<FrameState>('idle');
  /** Data URL of the captured frame; null until a capture succeeds. */
  let frameDataUrl = $state<string | null>(null);
  /** Time the shown frame was actually captured at, in seconds. */
  let frameTime = $state<number | null>(null);
  let frameError = $state<string | null>(null);

  /** Sequence guard: only the latest capture may update the frame state. */
  let captureSeq = 0;
  /** Aborts the in-flight seek when the capture is superseded or torn down. */
  let captureController: AbortController | null = null;

  function cancelCapture(): void {
    captureSeq += 1;
    captureController?.abort();
    captureController = null;
  }

  function resetFrame(): void {
    cancelCapture();
    frameSec = DEFAULT_FRAME_TIME;
    frameStatus = 'idle';
    frameDataUrl = null;
    frameTime = null;
    frameError = null;
  }

  // A new URL starts from scratch: loading, fresh element, default frame.
  // Runs on mount too, so a pane path change resets the viewer. The cleanup
  // aborts any in-flight capture on unmount or path change.
  $effect(() => {
    url;
    status = 'loading';
    retrySeq = 0;
    resetFrame();
    return () => {
      cancelCapture();
    };
  });

  /** The requested second, falling back to the default for a blank input. */
  function requestedFrameTime(): number {
    return typeof frameSec === 'number' && Number.isFinite(frameSec)
      ? frameSec
      : DEFAULT_FRAME_TIME;
  }

  /**
   * Captures the frame at the requested second into the preview. Never throws
   * and never touches the video's src: the element stays playable and
   * seekable. The playback the capture borrows (position and playing state)
   * is restored afterwards, so a capture never moves or pauses the video for
   * good. A capture superseded by a newer one or by a reset is dropped.
   */
  async function captureFrame(video: HTMLVideoElement | null = videoEl): Promise<void> {
    const seq = ++captureSeq;
    captureController?.abort();
    const controller = new AbortController();
    captureController = controller;
    frameStatus = 'capturing';
    frameError = null;
    const prevTime =
      video !== null && Number.isFinite(video.currentTime) ? video.currentTime : null;
    const wasPlaying = video !== null && !video.paused;
    try {
      const result = await captureVideoFrame(video, requestedFrameTime(), {
        signal: controller.signal,
      });
      if (seq !== captureSeq) return;
      captureController = null;
      if (result.ok) {
        frameDataUrl = result.dataUrl;
        // The capture seeked elsewhere; report the frame's own time, not the
        // element's position (which the restore below hands back).
        frameTime =
          video !== null
            ? resolveFrameTime(requestedFrameTime(), video.duration)
            : requestedFrameTime();
        frameStatus = 'captured';
        frameError = null;
      } else if (result.aborted) {
        // Superseded or torn down: leave the last good frame in place.
        frameStatus = frameDataUrl !== null ? 'captured' : 'idle';
      } else {
        frameError = result.error;
        frameStatus = 'error';
      }
    } finally {
      // A superseded capture leaves the playback to the newer one, and a
      // disposed element (unmount, Retry re-create) has nothing to restore.
      if (video !== null && seq === captureSeq && video.isConnected) {
        if (prevTime !== null) {
          try {
            video.currentTime = prevTime;
          } catch {
            // An unseekable element keeps the captured position.
          }
        }
        if (wasPlaying) void video.play().catch(() => {});
      }
    }
  }

  /** Rounds the frame time for display (0.5 s steps keep short clips readable). */
  function formatSeconds(seconds: number | null): string {
    if (seconds === null || !Number.isFinite(seconds)) return '0';
    return String(Math.round(seconds * 10) / 10);
  }

  function onLoadedMetadata(event: Event): void {
    const video = event.currentTarget as HTMLVideoElement;
    status = 'loaded';
    void captureFrame(video);
  }

  function onError(): void {
    status = 'error';
  }

  /** A video start cancels active read-aloud (same rule as the lightbox). */
  function onPlay(): void {
    playback.noteVideoStart();
  }

  function onFrameKey(event: KeyboardEvent): void {
    if (event.key === 'Enter') {
      void captureFrame();
      (event.currentTarget as HTMLInputElement).blur();
    }
  }

  function retry(): void {
    status = 'loading';
    retrySeq += 1;
    resetFrame();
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
    <div class="media-toolbar" data-testid="video-toolbar">
      <span class="media-name" title={name} data-testid="video-name">{name}</span>
      <div class="frame-controls">
        <label class="frame-label" for="video-frame-sec">Frame at</label>
        <input
          id="video-frame-sec"
          class="frame-input"
          type="number"
          min="0"
          step="0.5"
          bind:value={frameSec}
          onkeydown={onFrameKey}
          aria-label="Frame time in seconds"
          data-testid="video-frame-input"
        />
        <span class="frame-unit">s</span>
        <button
          type="button"
          class="btn frame-btn"
          title="Capture the frame at the chosen second"
          disabled={status !== 'loaded' || frameStatus === 'capturing'}
          onclick={() => captureFrame()}
          data-testid="video-capture"
        >
          Capture frame
        </button>
        {#if frameStatus === 'capturing'}
          <span class="frame-status" data-testid="video-frame-capturing">Capturing…</span>
        {:else if frameStatus === 'captured'}
          <span class="frame-status" data-testid="video-frame-status">
            Frame at {formatSeconds(frameTime)} s
          </span>
        {/if}
      </div>
    </div>
    {#if frameError !== null}
      <p class="frame-error" role="alert" data-testid="video-frame-error">{frameError}</p>
    {/if}
    <div class="video-stage" data-testid="video-stage">
      {#if frameDataUrl !== null}
        <img
          class="frame-preview"
          src={frameDataUrl}
          alt="Preview frame of {name}"
          data-testid="video-frame-preview"
        />
      {/if}
      {#key retrySeq}
        <video
          class="video-el"
          src={url}
          controls
          preload="metadata"
          crossorigin="anonymous"
          poster={frameDataUrl ?? undefined}
          aria-label="Video {name}"
          bind:this={videoEl}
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

  .frame-controls {
    display: flex;
    align-items: center;
    gap: var(--sp-1);
    margin-left: auto;
    flex: none;
  }

  .frame-label,
  .frame-unit,
  .frame-status {
    font-family: var(--font-mono);
    font-size: var(--fs-xs);
    color: var(--text-muted);
    white-space: nowrap;
  }

  .frame-status {
    font-variant-numeric: tabular-nums;
  }

  .frame-input {
    width: 56px;
    min-width: 0;
    padding: 2px var(--sp-1);
    border: 1px solid var(--border);
    border-radius: var(--r-sm);
    background: var(--bg-input);
    color: var(--text-primary);
    font-family: var(--font-mono);
    font-size: var(--fs-xs);
    text-align: center;
    font-variant-numeric: tabular-nums;
  }

  /* Two-class selector so it wins over the global `.btn` padding. */
  .frame-controls .frame-btn {
    min-width: 26px;
    padding: 2px var(--sp-2);
    justify-content: center;
    border-radius: var(--r-sm);
    font-family: var(--font-mono);
    font-size: var(--fs-xs);
  }

  .frame-error {
    flex: none;
    margin: 0;
    padding: var(--sp-1) var(--sp-5);
    border-bottom: 1px solid var(--border);
    background: var(--bg-app);
    color: var(--danger);
    font-size: var(--fs-xs);
  }

  .video-stage {
    position: relative;
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: var(--sp-3);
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

  .frame-preview {
    display: block;
    max-width: 100%;
    max-height: 40%;
    min-width: 0;
    min-height: 0;
    object-fit: contain;
    border-radius: var(--r-sm);
    border: 1px solid var(--border);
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
