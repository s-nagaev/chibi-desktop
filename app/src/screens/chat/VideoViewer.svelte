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
   * After the metadata loads, a preview frame is captured at a chosen second
   * (10 s by default, half of the duration for shorter videos): the element
   * is seeked, the frame is drawn into an offscreen canvas and kept as a
   * data URL, and the element is seeked back, so playback still starts where
   * the user was (at the top for the automatic first capture). A seek that
   * never settles (aborted load, non-seekable stream) gives up after a
   * timeout instead of parking the capture in the busy state forever, and
   * an unmount aborts the pending seek. The second can be edited and the
   * frame retaken without interrupting normal playback.
   *
   * The element carries `crossorigin="anonymous"`: its source is the
   * cross-origin `viewfile://` scheme, and drawing a cross-origin media
   * element into a canvas taints it unless the request is CORS-mode and the
   * protocol answers with `Access-Control-Allow-Origin` (which it does).
   * Without the attribute `canvas.toDataURL()` throws a SecurityError in
   * the real webview.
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
  type CaptureState = 'idle' | 'capturing' | 'done' | 'error';

  /** Preferred preview second when the video is long enough. */
  const DEFAULT_CAPTURE_SECOND = 10;
  /** Tolerance below which a seek is considered a no-op. */
  const SEEK_EPSILON = 0.001;
  /** How long a seek may take before the capture gives up on it. */
  const SEEK_TIMEOUT_MS = 10_000;

  let status = $state<MediaState>('loading');
  /** Bumped by Retry so the `<video>` element is re-created. */
  let retrySeq = $state<number>(0);

  let videoEl = $state<HTMLVideoElement | null>(null);
  let captureState = $state<CaptureState>('idle');
  let previewUrl = $state<string | null>(null);
  let previewSecond = $state<number | null>(null);
  /** Raw text of the seconds input, kept as a string for free typing. */
  let secondInput = $state<string>(String(DEFAULT_CAPTURE_SECOND));

  /** Set once the component unmounted; pending capture work stops writing. */
  let disposed = false;
  /** Rejects the in-flight seek; the unmount cleanup calls it. */
  let abortSeek: (() => void) | null = null;

  $effect(() => () => {
    disposed = true;
    abortSeek?.();
  });

  // A new URL starts from scratch: loading, fresh element, no preview. Runs on
  // mount too, so a pane path change resets the viewer.
  $effect(() => {
    url;
    status = 'loading';
    retrySeq = 0;
    captureState = 'idle';
    previewUrl = null;
    previewSecond = null;
    secondInput = String(DEFAULT_CAPTURE_SECOND);
  });

  /** Picks the initial capture second: 10 s, or half of a shorter duration. */
  function defaultTargetSecond(video: HTMLVideoElement | null): number {
    if (video === null) return DEFAULT_CAPTURE_SECOND;
    const duration = video.duration;
    if (!Number.isFinite(duration) || duration <= 0) return 0;
    if (duration >= DEFAULT_CAPTURE_SECOND) return DEFAULT_CAPTURE_SECOND;
    return duration / 2;
  }

  /**
   * Seeks the element to `second` and resolves on the `seeked` event. Rejects
   * if the element errors while seeking, if the seek takes longer than
   * `SEEK_TIMEOUT_MS`, or if the component unmounts mid-seek (a seeked event
   * that never fires would otherwise park the caller forever).
   */
  function seekTo(video: HTMLVideoElement, second: number): Promise<void> {
    if (Math.abs(video.currentTime - second) < SEEK_EPSILON) return Promise.resolve();
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const finish = (error: Error | null): void => {
        if (timer !== null) clearTimeout(timer);
        video.removeEventListener('seeked', onSeeked);
        video.removeEventListener('error', onError);
        if (abortSeek === abort) abortSeek = null;
        if (error === null) resolve();
        else reject(error);
      };
      const onSeeked = (): void => finish(null);
      const onError = (): void => finish(new Error('seek failed'));
      const abort = (): void => finish(new Error('seek aborted'));
      timer = setTimeout(() => finish(new Error('seek timed out')), SEEK_TIMEOUT_MS);
      video.addEventListener('seeked', onSeeked, { once: true });
      video.addEventListener('error', onError, { once: true });
      abortSeek = abort;
      video.currentTime = second;
    });
  }

  /** Draws the current frame into an offscreen canvas and returns a data URL. */
  function drawFrame(video: HTMLVideoElement): string {
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    const ctx = canvas.getContext('2d');
    if (ctx === null) throw new Error('canvas unavailable');
    ctx.drawImage(video, 0, 0);
    const dataUrl = canvas.toDataURL('image/jpeg', 0.8);
    if (!dataUrl) throw new Error('empty data url');
    return dataUrl;
  }

  /**
   * Captures the frame at `second`; failures land in the error state. The
   * seek happens on the visible element, so the position it started at is
   * restored afterwards: the automatic first capture comes back to 0 s and
   * normal playback is never moved by the capture.
   */
  async function captureFrame(second: number): Promise<void> {
    const video = videoEl;
    if (video === null || status !== 'loaded') return;
    if (video.videoWidth <= 0 || video.videoHeight <= 0) {
      captureState = 'error';
      return;
    }
    captureState = 'capturing';
    const restoreTo = video.currentTime;
    try {
      await seekTo(video, second);
      const frame = drawFrame(video);
      if (disposed) return;
      previewUrl = frame;
      previewSecond = second;
      captureState = 'done';
    } catch {
      if (!disposed) captureState = 'error';
    } finally {
      // Fire-and-forget: a failed restore seek must not overwrite the
      // capture state (its own timeout rejects into the abandoned promise).
      if (!disposed) void seekTo(video, restoreTo).catch(() => undefined);
    }
  }

  /** Retakes the frame at the second from the input, clamped to >= 0. */
  function retake(): void {
    if (captureState === 'capturing') return;
    const second = Number.parseFloat(secondInput);
    if (!Number.isFinite(second) || second < 0) {
      captureState = 'error';
      return;
    }
    void captureFrame(second);
  }

  function onLoadedMetadata(): void {
    status = 'loaded';
    const target = defaultTargetSecond(videoEl);
    secondInput = String(target);
    void captureFrame(target);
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
          crossorigin="anonymous"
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
    {#if status === 'loaded'}
      <div class="frame-bar" data-testid="frame-bar">
        {#if previewUrl !== null}
          <img
            class="frame-preview"
            src={previewUrl}
            alt="Preview frame at {previewSecond} s"
            data-testid="frame-preview"
          />
          <span class="frame-caption" data-testid="frame-caption">
            Frame at {previewSecond} s
          </span>
        {/if}
        <label class="frame-field">
          Second
          <input
            type="number"
            min="0"
            step="1"
            bind:value={secondInput}
            data-testid="frame-second-input"
          />
        </label>
        <button
          type="button"
          class="btn frame-capture"
          onclick={retake}
          disabled={captureState === 'capturing'}
          data-testid="frame-capture"
        >
          {previewUrl === null ? 'Capture frame' : 'Retake frame'}
        </button>
        {#if captureState === 'capturing'}
          <span class="frame-status" data-testid="frame-capturing">Capturing…</span>
        {:else if captureState === 'error'}
          <span class="frame-status" data-testid="frame-error">Could not capture a frame.</span>
        {/if}
      </div>
    {/if}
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

  .frame-bar {
    display: flex;
    align-items: center;
    gap: var(--sp-3);
    padding: var(--sp-2) var(--sp-4);
    border-top: 1px solid var(--border-subtle);
    flex-wrap: wrap;
  }

  .frame-preview {
    height: 40px;
    width: auto;
    border-radius: var(--r-xs);
    background: #000;
  }

  .frame-caption {
    color: var(--text-muted);
    font-size: var(--fs-xs);
  }

  .frame-field {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    color: var(--text-muted);
    font-size: var(--fs-xs);
  }

  .frame-field input {
    width: 5em;
    padding: var(--sp-1) var(--sp-2);
    border: 1px solid var(--border-subtle);
    border-radius: var(--r-xs);
    background: var(--bg-code);
    color: var(--text-primary);
    font-size: var(--fs-xs);
  }

  .frame-capture {
    font-size: var(--fs-xs);
  }

  .frame-status {
    color: var(--text-muted);
    font-size: var(--fs-xs);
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
