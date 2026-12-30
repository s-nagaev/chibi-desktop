/**
 * Frame capture helper for the video viewer: resolves the time a preview
 * frame should be taken at and grabs that frame from a `<video>` element
 * through an offscreen `<canvas>`.
 *
 * Pure DOM, framework-free and injected where needed (the canvas factory), so
 * the viewer's tests can drive it in jsdom, where no media is decoded.
 */

/** The preview frame is taken at this second when the video is long enough. */
export const DEFAULT_FRAME_TIME = 10;

/** Marker prefix of a successful capture. */
const DATA_URL_PREFIX = 'data:image/';

/** How long to wait for `seeked` and decoded frame data before giving up. */
const SEEK_TIMEOUT_MS = 5000;

/** Long-side cap of the encoded preview, so a 4K source does not become a multi-megabyte data URL. */
const MAX_CAPTURE_SIZE_PX = 1920;

/**
 * Slack around the seek target one presented frame may drift by. One frame at
 * the slowest common playback rate (24 fps) covers every faster frame step.
 */
const PRESENTED_FRAME_TOLERANCE_S = 1 / 24;

/** The error messages surfaced by the viewer. */
export const FRAME_ERRORS = {
  noMetadata: 'Video metadata is not available.',
  noSize: 'The video has no frame to capture.',
  captureFailed: 'Could not capture the frame.',
  timeout: 'Timed out while capturing the frame.',
} as const;

/**
 * The time (in seconds) to capture the preview frame at: the requested second
 * while it lies inside the video, half of the duration when the video is
 * shorter than that (or the requested second is not usable), and the plain
 * requested second when the duration is unknown or not finite.
 */
export function resolveFrameTime(requested: number, duration: number): number {
  const wanted = Number.isFinite(requested) && requested > 0 ? requested : 0;
  if (!Number.isFinite(duration) || duration <= 0) return wanted;
  if (wanted < duration) return wanted;
  return duration / 2;
}

/** What a capture attempt produced: a data URL, an error, or an abort. */
export type FrameResult =
  | { ok: true; dataUrl: string }
  | { ok: false; aborted: true; error: null }
  | { ok: false; aborted: false; error: string };

/** A canvas-like sink the capture draws into (satisfied by HTMLCanvasElement). */
export interface FrameCanvas {
  width: number;
  height: number;
  getContext(
    contextId: '2d',
  ): {
    drawImage(image: CanvasImageSource, dx: number, dy: number, dw?: number, dh?: number): void;
  } | null;
  toDataURL(type?: string, quality?: number): string;
}

/** Creates the offscreen canvas the frame is drawn into. */
export type FrameCanvasFactory = () => FrameCanvas;

const defaultCanvasFactory: FrameCanvasFactory = () => document.createElement('canvas');

/** Options of `captureVideoFrame`. */
export interface CaptureOptions {
  /** Canvas factory override for tests; defaults to a detached `<canvas>`. */
  canvasFactory?: FrameCanvasFactory;
  /** Milliseconds to wait for `seeked` before failing; defaults to 5000. */
  timeoutMs?: number;
  /** Aborting rejects the pending seek and resolves as `aborted`. */
  signal?: AbortSignal;
}

/**
 * Seeks the video to `time` and waits for the `seeked` event. Listeners and
 * the timeout are removed on every outcome; the abort signal tears the wait
 * down early (unmount or a newer capture).
 */
function seekVideo(
  video: HTMLVideoElement,
  time: number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Capture aborted', 'AbortError'));
      return;
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    const cleanup = (): void => {
      video.removeEventListener('seeked', onSeeked);
      video.removeEventListener('error', onError);
      signal?.removeEventListener('abort', onAbort);
      if (timer !== null) clearTimeout(timer);
      timer = null;
    };
    const onSeeked = (): void => {
      cleanup();
      resolve();
    };
    const onError = (): void => {
      cleanup();
      reject(new Error(FRAME_ERRORS.captureFailed));
    };
    const onAbort = (): void => {
      cleanup();
      reject(new DOMException('Capture aborted', 'AbortError'));
    };
    video.addEventListener('seeked', onSeeked);
    video.addEventListener('error', onError);
    signal?.addEventListener('abort', onAbort);
    timer = setTimeout(() => {
      cleanup();
      reject(new Error(FRAME_ERRORS.timeout));
    }, timeoutMs);
    try {
      // Determinism: a playing video would move on while the frame is drawn.
      if (!video.paused) video.pause();
      // Seeking to the position the element already sits at may skip the
      // `seeked` event in some engines; only wait when the position changes.
      if (Math.abs(video.currentTime - time) < 0.001) {
        cleanup();
        resolve();
        return;
      }
      video.currentTime = time;
    } catch {
      cleanup();
      reject(new Error(FRAME_ERRORS.captureFailed));
    }
  });
}

/**
 * Waits until the video has a frame to draw (`readyState` >= HAVE_CURRENT_DATA).
 * A `seeked` event normally lands with it, but `preload="metadata"` can report
 * the seek before the first frame is decoded; the same timeout bounds the wait.
 */
function waitForFrameData(
  video: HTMLVideoElement,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<void> {
  if (video.readyState >= 2) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Capture aborted', 'AbortError'));
      return;
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    const cleanup = (): void => {
      video.removeEventListener('loadeddata', onData);
      video.removeEventListener('canplay', onData);
      video.removeEventListener('error', onError);
      signal?.removeEventListener('abort', onAbort);
      if (timer !== null) clearTimeout(timer);
      timer = null;
    };
    const onData = (): void => {
      cleanup();
      resolve();
    };
    const onError = (): void => {
      cleanup();
      reject(new Error(FRAME_ERRORS.captureFailed));
    };
    const onAbort = (): void => {
      cleanup();
      reject(new DOMException('Capture aborted', 'AbortError'));
    };
    video.addEventListener('loadeddata', onData);
    video.addEventListener('canplay', onData);
    video.addEventListener('error', onError);
    signal?.addEventListener('abort', onAbort);
    timer = setTimeout(() => {
      cleanup();
      reject(new Error(FRAME_ERRORS.timeout));
    }, timeoutMs);
  });
}

/**
 * Waits until the browser has presented a decoded frame of the seek target
 * before the canvas reads it. `readyState >= HAVE_CURRENT_DATA` only promises
 * that frame data exists: WebKit (AVFoundation) decodes and presents the
 * frame asynchronously after a seek, so a canvas drawn right after `seeked`
 * reads an empty buffer and encodes a black image.
 *
 * `requestVideoFrameCallback` (WKWebView 15.4+) resolves exactly when a new
 * frame is presented, and its `metadata.mediaTime` tells which frame that is.
 * The first tick after a seek can still present the frame that was on screen
 * before the seek (the stale buffer that painted black previews on 4K files),
 * so only a tick reporting the target time (within one frame) is accepted and
 * the callback is re-registered otherwise. Without `requestVideoFrameCallback`
 * the fallback waits two animation frames, so a paint has happened between
 * them. The same timeout bounds the wait, the abort signal tears it down
 * early, and an environment with neither mechanism (or a hidden document,
 * where animation frames never fire) resolves at once so a capture in tests
 * or in a hidden window cannot stall.
 */
function waitForPresentedFrame(
  video: HTMLVideoElement,
  targetTime: number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const requestFrame =
      typeof video.requestVideoFrameCallback === 'function'
        ? video.requestVideoFrameCallback.bind(video)
        : null;
    const cancelFrame =
      typeof video.cancelVideoFrameCallback === 'function'
        ? video.cancelVideoFrameCallback.bind(video)
        : null;
    const requestAnimation =
      typeof requestAnimationFrame === 'function' ? requestAnimationFrame : null;
    // Two ticks: the first callback runs before the frame is painted, the
    // second only after a paint has latched the decoded frame.
    const useAnimation = requestFrame === null && requestAnimation !== null && !document.hidden;
    if (requestFrame === null && !useAnimation) {
      resolve();
      return;
    }
    if (signal?.aborted) {
      reject(new DOMException('Capture aborted', 'AbortError'));
      return;
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    let frameHandle: number | null = null;
    let animationHandle = 0;
    let ticks = 0;
    const cleanup = (): void => {
      video.removeEventListener('error', onError);
      signal?.removeEventListener('abort', onAbort);
      if (timer !== null) clearTimeout(timer);
      timer = null;
      if (frameHandle !== null && cancelFrame !== null) cancelFrame(frameHandle);
      if (animationHandle !== 0) cancelAnimationFrame(animationHandle);
    };
    const onPresented = (): void => {
      cleanup();
      resolve();
    };
    const onError = (): void => {
      cleanup();
      reject(new Error(FRAME_ERRORS.captureFailed));
    };
    const onAbort = (): void => {
      cleanup();
      reject(new DOMException('Capture aborted', 'AbortError'));
    };
    video.addEventListener('error', onError);
    signal?.addEventListener('abort', onAbort);
    timer = setTimeout(() => {
      cleanup();
      reject(new Error(FRAME_ERRORS.timeout));
    }, timeoutMs);
    if (requestFrame !== null) {
      const onFrame = (_now: number, metadata: VideoFrameCallbackMetadata): void => {
        const reachedTarget =
          Number.isFinite(metadata.mediaTime) &&
          Math.abs(metadata.mediaTime - targetTime) <= PRESENTED_FRAME_TOLERANCE_S;
        if (reachedTarget) {
          onPresented();
          return;
        }
        if (frameHandle !== null && cancelFrame !== null) cancelFrame(frameHandle);
        frameHandle = requestFrame(onFrame);
      };
      frameHandle = requestFrame(onFrame);
      return;
    }
    const onTick = (): void => {
      ticks += 1;
      if (ticks >= 2) {
        onPresented();
        return;
      }
      animationHandle = requestAnimation!(onTick);
    };
    animationHandle = requestAnimation!(onTick);
  });
}

/**
 * Draws the current video frame onto a canvas capped at `MAX_CAPTURE_SIZE_PX`
 * on the long side, so a 4K source is downscaled before it is encoded instead
 * of kept as a 33 MB canvas and a multi-megabyte data URL in state.
 */
function drawFrame(video: HTMLVideoElement, canvasFactory: FrameCanvasFactory): string {
  const width = video.videoWidth;
  const height = video.videoHeight;
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new Error(FRAME_ERRORS.noSize);
  }
  const scale = Math.min(1, MAX_CAPTURE_SIZE_PX / Math.max(width, height));
  const canvas = canvasFactory();
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const ctx = canvas.getContext('2d');
  if (ctx === null) throw new Error(FRAME_ERRORS.captureFailed);
  ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
  const dataUrl = canvas.toDataURL('image/jpeg', 0.9);
  if (typeof dataUrl !== 'string' || !dataUrl.startsWith(DATA_URL_PREFIX)) {
    throw new Error(FRAME_ERRORS.captureFailed);
  }
  return dataUrl;
}

/**
 * Captures the frame of `video` at `requested` seconds (clamped into the
 * video, see `resolveFrameTime`). Never throws: failures come back as
 * `{ ok: false, error }` so the viewer can show an inline error state.
 *
 * The capture seeks the element and leaves it paused at the captured time;
 * the viewer restores the position and playing state the element had before
 * the capture (a superseded capture leaves that to the newer one).
 */
export async function captureVideoFrame(
  video: HTMLVideoElement | null,
  requested: number,
  options: CaptureOptions = {},
): Promise<FrameResult> {
  if (video === null) {
    return { ok: false, aborted: false, error: FRAME_ERRORS.noMetadata };
  }
  if (video.readyState < 1) {
    return { ok: false, aborted: false, error: FRAME_ERRORS.noMetadata };
  }
  if (
    !Number.isFinite(video.videoWidth) ||
    !Number.isFinite(video.videoHeight) ||
    video.videoWidth <= 0 ||
    video.videoHeight <= 0
  ) {
    return { ok: false, aborted: false, error: FRAME_ERRORS.noSize };
  }
  const duration = video.duration;
  if (!Number.isFinite(duration) || duration <= 0) {
    return { ok: false, aborted: false, error: FRAME_ERRORS.noMetadata };
  }
  const time = resolveFrameTime(requested, duration);
  const timeoutMs = options.timeoutMs ?? SEEK_TIMEOUT_MS;
  try {
    await seekVideo(video, time, timeoutMs, options.signal);
    await waitForFrameData(video, timeoutMs, options.signal);
    await waitForPresentedFrame(video, time, timeoutMs, options.signal);
    if (options.signal?.aborted) {
      return { ok: false, aborted: true, error: null };
    }
    const dataUrl = drawFrame(video, options.canvasFactory ?? defaultCanvasFactory);
    return { ok: true, dataUrl };
  } catch (err) {
    if ((err as { name?: string } | null)?.name === 'AbortError') {
      return { ok: false, aborted: true, error: null };
    }
    const message =
      err instanceof Error && err.message !== '' ? err.message : FRAME_ERRORS.captureFailed;
    return { ok: false, aborted: false, error: message };
  }
}
