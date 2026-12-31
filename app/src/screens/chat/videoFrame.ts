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

/** Long-side cap of the encoded preview, so a 4K source does not become a multi-megabyte data URL. */
const MAX_CAPTURE_SIZE_PX = 1920;

/** The stages a capture runs through, in order. */
export const CAPTURE_STAGES = ['seek', 'frameData', 'presentedFrame'] as const;

/** Name of one capture stage. */
export type CaptureStage = (typeof CAPTURE_STAGES)[number];

/** Budget of one stage at the baseline pixel tier (720p and below), in ms. */
export const CAPTURE_STAGE_BASE_MS = 5000;

/** Ceiling of a single stage budget whatever the frame size, in ms. */
export const CAPTURE_STAGE_MAX_MS = 15000;

/** Ceiling of the whole capture, all stages together, in ms. */
export const CAPTURE_TOTAL_MAX_MS = 20000;

/**
 * Pixel-count tiers that scale the stage budget: a cold mid-file seek reads
 * and decodes more data the bigger the frame is. 720p (0.92 MP) stays at x1,
 * 1080p (2.07 MP) at x2, 1440p (3.69 MP) and 4K (8.29 MP) at x3, which is the
 * 15 s ceiling.
 */
const BUDGET_SCALE_TIERS: readonly { minPixels: number; scale: number }[] = [
  { minPixels: 3_500_000, scale: 3 },
  { minPixels: 1_000_000, scale: 2 },
];

/**
 * Slowest common frame rate (24000/1001). One frame here lasts ~0.04171 s,
 * slightly longer than 1/24 s (0.041667 s): a fixed 1/24 s tolerance was
 * smaller than one frame, so on a 23.976 fps file no presented frame ever
 * matched the seek target and the wait re-registered until it timed out.
 */
export const MIN_PRESENTED_FRAME_RATE = 24000 / 1001;

/** Rounding slack of `mediaTime`, in seconds. */
const PRESENTED_FRAME_SLACK_S = 0.001;

/** What the capture may spend on its stages, derived from the element alone. */
export interface CaptureBudgets {
  /** Budget of one stage, before the shared total is applied. */
  stageMs: number;
  /** Budget of the whole capture: the stage budgets summed, then capped. */
  totalMs: number;
  /** Pixel-count multiplier the stage budget came from (1 = baseline or override). */
  scale: number;
}

/**
 * How far a presented frame may sit from the seek target and still be the
 * frame that was asked for: one frame at `frameRate` plus a millisecond of
 * rounding slack, and never tighter than the old 1/24 s window, so faster
 * frame rates keep their previous behavior. An unknown frame rate assumes the
 * slowest common one, which makes the window cover a full frame for any file.
 */
export function presentedFrameTolerance(frameRate?: number): number {
  const fps =
    frameRate !== undefined && Number.isFinite(frameRate) && frameRate > 0
      ? frameRate
      : MIN_PRESENTED_FRAME_RATE;
  return Math.max(1 / 24, 1 / fps + PRESENTED_FRAME_SLACK_S);
}

/**
 * Derives the capture budgets from what the element knows: its frame size
 * (bitrate is not exposed by a media element). A stage gets the baseline
 * scaled by the pixel tier and capped; the capture as a whole gets the sum of
 * the stage budgets, capped.
 *
 * An explicit `timeoutMs` is an absolute override: every stage gets exactly
 * that much and the total is their sum, with no tier scaling.
 */
export function resolveCaptureBudgets(
  width: number,
  height: number,
  timeoutMs?: number,
): CaptureBudgets {
  if (timeoutMs !== undefined) {
    const override = Math.max(0, timeoutMs);
    return { stageMs: override, totalMs: override * CAPTURE_STAGES.length, scale: 1 };
  }
  const pixels =
    Number.isFinite(width) && Number.isFinite(height) ? Math.max(0, width * height) : 0;
  const scale = BUDGET_SCALE_TIERS.find((tier) => pixels >= tier.minPixels)?.scale ?? 1;
  const stageMs = Math.min(CAPTURE_STAGE_BASE_MS * scale, CAPTURE_STAGE_MAX_MS);
  return {
    stageMs,
    totalMs: Math.min(stageMs * CAPTURE_STAGES.length, CAPTURE_TOTAL_MAX_MS),
    scale,
  };
}

/** One stage of a capture, logged when the stage ends. */
export interface CaptureStageLog {
  /** Which stage this is. */
  stage: CaptureStage;
  /** Time the stage took, in ms. */
  elapsedMs: number;
  /** Frame width of the element the stage ran on. */
  videoWidth: number;
  /** Frame height of the element the stage ran on. */
  videoHeight: number;
  /** Duration of the video, in seconds. */
  duration: number;
  /** Budget the stage was given, in ms. */
  budgetMs: number;
}

/** Sink of the stage timings. */
export type CaptureLogger = (entry: CaptureStageLog) => void;

const consoleLogger: CaptureLogger = (entry) => {
  console.info(
    `[videoFrame] ${entry.stage} elapsedMs=${entry.elapsedMs} size=${entry.videoWidth}x${entry.videoHeight} duration=${entry.duration} budgetMs=${entry.budgetMs}`,
  );
};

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
  /**
   * Absolute override of the capture budget in ms: every stage waits at most
   * this long. Without it the budget adapts to the frame size, see
   * `resolveCaptureBudgets`.
   */
  timeoutMs?: number;
  /** Frame rate of the file when it is known; widens the presented-frame window for slow rates. */
  frameRate?: number;
  /** Sink of the stage timings; defaults to the console. */
  logger?: CaptureLogger;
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
 * so only a tick reporting the target time (within `toleranceS`, one frame of
 * the file) is accepted and the callback is re-registered otherwise. Without
 * `requestVideoFrameCallback` the fallback waits two animation frames, so a
 * paint has happened between them. The same timeout bounds the wait, the
 * abort signal tears it down early, and an environment with neither mechanism
 * (or a hidden document, where animation frames never fire) resolves at once
 * so a capture in tests or in a hidden window cannot stall.
 */
function waitForPresentedFrame(
  video: HTMLVideoElement,
  targetTime: number,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  toleranceS: number,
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
          Math.abs(metadata.mediaTime - targetTime) <= toleranceS;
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
 *
 * Every stage is bounded by its own budget and all of them share one total
 * budget (see `resolveCaptureBudgets`), so a slow file fails into the error
 * state instead of holding the element in an unfinished seek. Each stage
 * logs its elapsed time against the element's frame size and duration, which
 * is what a later diagnosis of a slow capture has to work with.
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
  const width = video.videoWidth;
  const height = video.videoHeight;
  const time = resolveFrameTime(requested, duration);
  const budgets = resolveCaptureBudgets(width, height, options.timeoutMs);
  const deadline = Date.now() + budgets.totalMs;
  const tolerance = presentedFrameTolerance(options.frameRate);
  const log = options.logger ?? consoleLogger;

  /** Runs one stage under its share of the budget and logs how long it took. */
  const runStage = async (
    stage: CaptureStage,
    run: (budgetMs: number) => Promise<void>,
  ): Promise<void> => {
    const budgetMs = Math.max(0, Math.min(budgets.stageMs, deadline - Date.now()));
    const stageStart = Date.now();
    try {
      // Nothing left of the shared total: fail in this stage, and say so in
      // the timings log rather than timing out somewhere further down.
      if (budgetMs <= 0) throw new Error(FRAME_ERRORS.timeout);
      await run(budgetMs);
    } finally {
      log({
        stage,
        elapsedMs: Math.round(Date.now() - stageStart),
        videoWidth: width,
        videoHeight: height,
        duration,
        budgetMs: Math.round(budgetMs),
      });
    }
  };

  try {
    await runStage('seek', (budgetMs) => seekVideo(video, time, budgetMs, options.signal));
    await runStage('frameData', (budgetMs) =>
      waitForFrameData(video, budgetMs, options.signal),
    );
    await runStage('presentedFrame', (budgetMs) =>
      waitForPresentedFrame(video, time, budgetMs, options.signal, tolerance),
    );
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
