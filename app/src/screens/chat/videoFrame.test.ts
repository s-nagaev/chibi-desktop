import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  captureVideoFrame,
  DEFAULT_FRAME_TIME,
  FRAME_ERRORS,
  MIN_PRESENTED_FRAME_RATE,
  presentedFrameTolerance,
  resolveCaptureBudgets,
  resolveFrameTime,
  type CaptureStageLog,
  type FrameCanvas,
} from './videoFrame';

interface FakeVideoOptions {
  duration?: number;
  width?: number;
  height?: number;
  readyState?: number;
}

function makeVideo(options: FakeVideoOptions = {}): HTMLVideoElement {
  const video = document.createElement('video');
  Object.defineProperty(video, 'duration', {
    value: options.duration ?? 60,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(video, 'videoWidth', {
    value: options.width ?? 320,
    configurable: true,
  });
  Object.defineProperty(video, 'videoHeight', {
    value: options.height ?? 180,
    configurable: true,
  });
  Object.defineProperty(video, 'readyState', {
    value: options.readyState ?? 4,
    configurable: true,
  });
  return video;
}

interface FakeCanvas {
  canvas: FrameCanvas;
  drawImage: ReturnType<typeof vi.fn>;
  toDataURL: ReturnType<typeof vi.fn>;
}

function makeCanvas(dataUrl = 'data:image/jpeg;base64,FRAME'): FakeCanvas {
  const drawImage = vi.fn();
  const toDataURL = vi.fn(() => dataUrl);
  const canvas: FrameCanvas = {
    width: 0,
    height: 0,
    getContext: vi.fn(() => ({ drawImage })),
    toDataURL,
  };
  return { canvas, drawImage, toDataURL };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

beforeEach(() => {
  // The default stage logger writes a line per capture stage; the suite keeps
  // its output readable, and the dedicated test reads this spy back.
  vi.spyOn(console, 'info').mockImplementation(() => {});
});

interface PresentedFrameStub {
  /** Presents the registered frame callbacks (what the browser would do). */
  present: (mediaTime?: number) => void;
  /** Handles `requestVideoFrameCallback` handed out so far. */
  handles: number[];
  /** Handles torn down through `cancelVideoFrameCallback`. */
  cancelled: number[];
}

/** Stubs the presented-frame callbacks on one video element. */
function stubPresentedFrame(video: HTMLVideoElement): PresentedFrameStub {
  const pending = new Map<number, VideoFrameRequestCallback>();
  const handles: number[] = [];
  const cancelled: number[] = [];
  let nextHandle = 0;
  Object.defineProperty(video, 'requestVideoFrameCallback', {
    value: (callback: VideoFrameRequestCallback): number => {
      nextHandle += 1;
      pending.set(nextHandle, callback);
      handles.push(nextHandle);
      return nextHandle;
    },
    configurable: true,
  });
  Object.defineProperty(video, 'cancelVideoFrameCallback', {
    value: (handle: number): void => {
      pending.delete(handle);
      cancelled.push(handle);
    },
    configurable: true,
  });
  return {
    present: (mediaTime = 10) => {
      // Consume the snapshot one callback at a time, so a callback that
      // re-registers itself during the tick is not wiped by the batch.
      const snapshot = [...pending.entries()];
      for (const [handle, callback] of snapshot) {
        pending.delete(handle);
        callback(0, { mediaTime } as unknown as VideoFrameCallbackMetadata);
      }
    },
    handles,
    cancelled,
  };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 5; i++) await Promise.resolve();
}

describe('resolveFrameTime', () => {
  it('uses the requested second when the video is longer', () => {
    expect(resolveFrameTime(DEFAULT_FRAME_TIME, 60)).toBe(10);
    expect(resolveFrameTime(DEFAULT_FRAME_TIME, 10.5)).toBe(10);
  });

  it('falls back to half the duration when the video is shorter than the requested second', () => {
    expect(resolveFrameTime(10, 6)).toBe(3);
    expect(resolveFrameTime(10, 10)).toBe(5);
  });

  it('keeps the requested second when the duration is unknown or not finite', () => {
    expect(resolveFrameTime(10, Number.NaN)).toBe(10);
    expect(resolveFrameTime(10, Number.POSITIVE_INFINITY)).toBe(10);
    expect(resolveFrameTime(10, 0)).toBe(10);
  });

  it('treats a non-finite or non-positive request as 0', () => {
    expect(resolveFrameTime(Number.NaN, 60)).toBe(0);
    expect(resolveFrameTime(-5, 60)).toBe(0);
  });
});

describe('captureVideoFrame', () => {
  it('seeks to the default 10 s, draws into a natural-size canvas and returns the data URL', async () => {
    const video = makeVideo({ duration: 60, width: 640, height: 360 });
    const fake = makeCanvas();
    const pending = captureVideoFrame(video, DEFAULT_FRAME_TIME, {
      canvasFactory: () => fake.canvas,
    });
    expect(video.currentTime).toBe(10);
    video.dispatchEvent(new Event('seeked'));
    const result = await pending;

    expect(fake.canvas.width).toBe(640);
    expect(fake.canvas.height).toBe(360);
    expect(fake.drawImage).toHaveBeenCalledWith(video, 0, 0, 640, 360);
    expect(fake.toDataURL).toHaveBeenCalledWith('image/jpeg', 0.9);
    expect(result).toEqual({ ok: true, dataUrl: 'data:image/jpeg;base64,FRAME' });
  });

  it('seeks to half the duration for a video shorter than the requested second', async () => {
    const video = makeVideo({ duration: 6 });
    const fake = makeCanvas();
    const pending = captureVideoFrame(video, 10, { canvasFactory: () => fake.canvas });
    expect(video.currentTime).toBe(3);
    video.dispatchEvent(new Event('seeked'));
    const result = await pending;
    expect(result.ok).toBe(true);
  });

  it('removes its seeked listener after a successful capture', async () => {
    const video = makeVideo();
    const removeSpy = vi.spyOn(video, 'removeEventListener');
    const pending = captureVideoFrame(video, 10, { canvasFactory: () => makeCanvas().canvas });
    video.dispatchEvent(new Event('seeked'));
    await pending;
    expect(removeSpy).toHaveBeenCalledWith('seeked', expect.any(Function));
  });

  it('fails without seeking when metadata is not loaded yet', async () => {
    const video = makeVideo({ readyState: 0 });
    const fake = makeCanvas();
    const result = await captureVideoFrame(video, 10, { canvasFactory: () => fake.canvas });
    expect(result).toEqual({ ok: false, aborted: false, error: FRAME_ERRORS.noMetadata });
    expect(video.currentTime).toBe(0);
    expect(fake.drawImage).not.toHaveBeenCalled();
  });

  it('fails when the video has no natural size', async () => {
    const video = makeVideo({ width: 0, height: 0 });
    const fake = makeCanvas();
    const result = await captureVideoFrame(video, 10, { canvasFactory: () => fake.canvas });
    expect(result).toEqual({ ok: false, aborted: false, error: FRAME_ERRORS.noSize });
    expect(fake.drawImage).not.toHaveBeenCalled();
  });

  it('fails without a video element', async () => {
    const result = await captureVideoFrame(null, 10);
    expect(result).toEqual({ ok: false, aborted: false, error: FRAME_ERRORS.noMetadata });
  });

  it('returns an error result when drawImage throws', async () => {
    const video = makeVideo();
    const fake = makeCanvas();
    fake.drawImage.mockImplementation(() => {
      throw new Error('tainted');
    });
    const pending = captureVideoFrame(video, 10, { canvasFactory: () => fake.canvas });
    video.dispatchEvent(new Event('seeked'));
    const result = await pending;
    expect(result).toEqual({ ok: false, aborted: false, error: 'tainted' });
  });

  it('returns an error result when the canvas context is unavailable', async () => {
    const video = makeVideo();
    const canvas: FrameCanvas = {
      width: 0,
      height: 0,
      getContext: () => null,
      toDataURL: vi.fn(() => 'data:image/jpeg;base64,FRAME'),
    };
    const pending = captureVideoFrame(video, 10, { canvasFactory: () => canvas });
    video.dispatchEvent(new Event('seeked'));
    const result = await pending;
    expect(result).toEqual({ ok: false, aborted: false, error: FRAME_ERRORS.captureFailed });
  });

  it('returns an error result when toDataURL throws or yields no image data', async () => {
    const video = makeVideo();
    const throwing = makeCanvas();
    throwing.toDataURL.mockImplementation(() => {
      throw new Error('SecurityError: tainted canvas');
    });
    const pendingThrow = captureVideoFrame(video, 10, { canvasFactory: () => throwing.canvas });
    video.dispatchEvent(new Event('seeked'));
    const thrown = await pendingThrow;
    expect(thrown).toEqual({
      ok: false,
      aborted: false,
      error: 'SecurityError: tainted canvas',
    });

    const empty = makeCanvas('data:,');
    const pendingEmpty = captureVideoFrame(video, 10, { canvasFactory: () => empty.canvas });
    video.dispatchEvent(new Event('seeked'));
    const emptyResult = await pendingEmpty;
    expect(emptyResult).toEqual({ ok: false, aborted: false, error: FRAME_ERRORS.captureFailed });
  });

  it('times out when the seek never completes', async () => {
    vi.useFakeTimers();
    const video = makeVideo();
    const pending = captureVideoFrame(video, 10, {
      canvasFactory: () => makeCanvas().canvas,
      timeoutMs: 50,
    });
    await vi.advanceTimersByTimeAsync(60);
    const result = await pending;
    expect(result).toEqual({ ok: false, aborted: false, error: FRAME_ERRORS.timeout });
  });

  it('resolves as aborted when the signal fires before the seek completes', async () => {
    const video = makeVideo();
    const controller = new AbortController();
    const fake = makeCanvas();
    const pending = captureVideoFrame(video, 10, {
      canvasFactory: () => fake.canvas,
      signal: controller.signal,
    });
    controller.abort();
    const result = await pending;
    expect(result).toEqual({ ok: false, aborted: true, error: null });
    expect(fake.drawImage).not.toHaveBeenCalled();
  });

  it('captures without waiting for seeked when the video already sits at the target time', async () => {
    const video = makeVideo();
    video.currentTime = 10;
    const fake = makeCanvas();
    const result = await captureVideoFrame(video, 10, { canvasFactory: () => fake.canvas });
    expect(result).toEqual({ ok: true, dataUrl: 'data:image/jpeg;base64,FRAME' });
    expect(fake.drawImage).toHaveBeenCalledWith(video, 0, 0, 320, 180);
  });

  it('waits for decoded frame data when readyState is only HAVE_METADATA after seeked', async () => {
    const video = makeVideo({ readyState: 1 });
    const fake = makeCanvas();
    const pending = captureVideoFrame(video, 10, { canvasFactory: () => fake.canvas });
    video.dispatchEvent(new Event('seeked'));
    await Promise.resolve();
    expect(fake.drawImage).not.toHaveBeenCalled();
    Object.defineProperty(video, 'readyState', { value: 2, configurable: true });
    video.dispatchEvent(new Event('loadeddata'));
    const result = await pending;
    expect(result.ok).toBe(true);
    expect(fake.drawImage).toHaveBeenCalledWith(video, 0, 0, 320, 180);
  });

  it('times out when frame data never arrives', async () => {
    vi.useFakeTimers();
    const video = makeVideo({ readyState: 1 });
    const pending = captureVideoFrame(video, 10, {
      canvasFactory: () => makeCanvas().canvas,
      timeoutMs: 50,
    });
    video.dispatchEvent(new Event('seeked'));
    await vi.advanceTimersByTimeAsync(60);
    const result = await pending;
    expect(result).toEqual({ ok: false, aborted: false, error: FRAME_ERRORS.timeout });
  });

  it('does not touch the src and leaves the video paused at the captured time', async () => {
    const video = makeVideo();
    video.src = 'viewfile://localhost/%2Ftmp%2Fclip.mp4';
    const fake = makeCanvas();
    const pending = captureVideoFrame(video, 10, { canvasFactory: () => fake.canvas });
    video.dispatchEvent(new Event('seeked'));
    await pending;
    expect(video.getAttribute('src')).toBe('viewfile://localhost/%2Ftmp%2Fclip.mp4');
    expect(video.paused).toBe(true);
    expect(video.currentTime).toBe(10);
  });

  it('draws only after requestVideoFrameCallback reports a presented frame', async () => {
    const video = makeVideo();
    const frames = stubPresentedFrame(video);
    const fake = makeCanvas();
    const pending = captureVideoFrame(video, 10, { canvasFactory: () => fake.canvas });
    video.dispatchEvent(new Event('seeked'));
    await flushMicrotasks();

    // The wait is registered, but the canvas stays untouched until the frame
    // is actually presented: drawing here would read an undecoded buffer.
    expect(frames.handles).toEqual([1]);
    expect(fake.drawImage).not.toHaveBeenCalled();

    frames.present();
    const result = await pending;
    expect(result).toEqual({ ok: true, dataUrl: 'data:image/jpeg;base64,FRAME' });
    expect(fake.drawImage).toHaveBeenCalledWith(video, 0, 0, 320, 180);
  });

  it('does not accept a presented frame whose mediaTime is not the seek target', async () => {
    const video = makeVideo();
    const frames = stubPresentedFrame(video);
    const fake = makeCanvas();
    const pending = captureVideoFrame(video, 10, { canvasFactory: () => fake.canvas });
    video.dispatchEvent(new Event('seeked'));
    await flushMicrotasks();

    // The first tick after the seek can present the frame that was on screen
    // before it (the stale buffer behind the black 4K previews): it must be
    // rejected and the wait must re-register for the target frame.
    frames.present(0);
    await flushMicrotasks();
    expect(fake.drawImage).not.toHaveBeenCalled();
    expect(frames.handles).toEqual([1, 2]);

    frames.present(10);
    const result = await pending;
    expect(result).toEqual({ ok: true, dataUrl: 'data:image/jpeg;base64,FRAME' });
    expect(fake.drawImage).toHaveBeenCalledWith(video, 0, 0, 320, 180);
  });

  it('times out when only stale frames are presented and the target never arrives', async () => {
    vi.useFakeTimers();
    const video = makeVideo();
    const frames = stubPresentedFrame(video);
    const fake = makeCanvas();
    const pending = captureVideoFrame(video, 10, {
      canvasFactory: () => fake.canvas,
      timeoutMs: 50,
    });
    video.dispatchEvent(new Event('seeked'));
    frames.present(0);
    await vi.advanceTimersByTimeAsync(60);
    const result = await pending;
    expect(result).toEqual({ ok: false, aborted: false, error: FRAME_ERRORS.timeout });
    expect(fake.drawImage).not.toHaveBeenCalled();
  });

  it('downsizes an oversized frame to at most 1920 px on the long side', async () => {
    const video = makeVideo({ width: 3840, height: 2160 });
    const fake = makeCanvas();
    const pending = captureVideoFrame(video, 10, { canvasFactory: () => fake.canvas });
    video.dispatchEvent(new Event('seeked'));
    const result = await pending;
    expect(result.ok).toBe(true);
    expect(fake.canvas.width).toBe(1920);
    expect(fake.canvas.height).toBe(1080);
    expect(fake.drawImage).toHaveBeenCalledWith(video, 0, 0, 1920, 1080);
  });

  it('falls back to two animation frames when requestVideoFrameCallback is unavailable', async () => {
    const ticks: FrameRequestCallback[] = [];
    const raf = vi.fn((callback: FrameRequestCallback) => {
      ticks.push(callback);
      return ticks.length;
    });
    vi.stubGlobal('requestAnimationFrame', raf);
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    const video = makeVideo();
    const fake = makeCanvas();
    const pending = captureVideoFrame(video, 10, { canvasFactory: () => fake.canvas });
    video.dispatchEvent(new Event('seeked'));
    await flushMicrotasks();
    expect(fake.drawImage).not.toHaveBeenCalled();
    expect(raf).toHaveBeenCalledTimes(1);

    ticks[0](0);
    // The first tick runs before the paint, the second only after one.
    expect(raf).toHaveBeenCalledTimes(2);
    expect(fake.drawImage).not.toHaveBeenCalled();

    ticks[1](16);
    const result = await pending;
    expect(result.ok).toBe(true);
    expect(fake.drawImage).toHaveBeenCalledWith(video, 0, 0, 320, 180);
  });

  it('aborts the presented-frame wait and cancels the registered callback', async () => {
    const video = makeVideo();
    const frames = stubPresentedFrame(video);
    const controller = new AbortController();
    const fake = makeCanvas();
    const pending = captureVideoFrame(video, 10, {
      canvasFactory: () => fake.canvas,
      signal: controller.signal,
    });
    video.dispatchEvent(new Event('seeked'));
    await flushMicrotasks();
    expect(frames.handles).toEqual([1]);

    controller.abort();
    const result = await pending;
    expect(result).toEqual({ ok: false, aborted: true, error: null });
    expect(fake.drawImage).not.toHaveBeenCalled();
    expect(frames.cancelled).toEqual([1]);
  });

  it('times out when the presented frame never arrives', async () => {
    vi.useFakeTimers();
    const video = makeVideo();
    stubPresentedFrame(video);
    const pending = captureVideoFrame(video, 10, {
      canvasFactory: () => makeCanvas().canvas,
      timeoutMs: 50,
    });
    video.dispatchEvent(new Event('seeked'));
    await vi.advanceTimersByTimeAsync(60);
    const result = await pending;
    expect(result).toEqual({ ok: false, aborted: false, error: FRAME_ERRORS.timeout });
  });

  it('resolves at once when no animation frames are available', async () => {
    vi.stubGlobal('requestAnimationFrame', undefined);
    const video = makeVideo();
    const fake = makeCanvas();
    const pending = captureVideoFrame(video, 10, { canvasFactory: () => fake.canvas });
    video.dispatchEvent(new Event('seeked'));
    const result = await pending;
    expect(result.ok).toBe(true);
    expect(fake.drawImage).toHaveBeenCalledWith(video, 0, 0, 320, 180);
  });

  it('skips the animation-frame wait while the document is hidden', async () => {
    const video = makeVideo();
    Object.defineProperty(document, 'hidden', { value: true, configurable: true });
    try {
      const fake = makeCanvas();
      const pending = captureVideoFrame(video, 10, { canvasFactory: () => fake.canvas });
      video.dispatchEvent(new Event('seeked'));
      const result = await pending;
      expect(result.ok).toBe(true);
      expect(fake.drawImage).toHaveBeenCalledWith(video, 0, 0, 320, 180);
    } finally {
      delete (document as { hidden?: unknown }).hidden;
    }
  });
});

describe('presentedFrameTolerance', () => {
  it('covers a whole 23.976 fps frame, which the old 1/24 s window did not', () => {
    const frameDuration = 1 / MIN_PRESENTED_FRAME_RATE;
    // The deterministic bug: 23.976 fps frames last longer than 1/24 s.
    expect(frameDuration).toBeGreaterThan(1 / 24);
    expect(presentedFrameTolerance()).toBeGreaterThanOrEqual(frameDuration);
    expect(presentedFrameTolerance(23.976)).toBeGreaterThanOrEqual(1 / 23.976);
  });

  it('keeps the 1/24 s window for faster frame rates', () => {
    expect(presentedFrameTolerance(30)).toBeCloseTo(1 / 24, 10);
    expect(presentedFrameTolerance(60)).toBeCloseTo(1 / 24, 10);
  });

  it('widens the window past one frame for a slow frame rate', () => {
    expect(presentedFrameTolerance(12)).toBeGreaterThan(1 / 12);
  });

  it('falls back to the slowest common frame rate for an unusable one', () => {
    const fallback = presentedFrameTolerance();
    expect(presentedFrameTolerance(0)).toBe(fallback);
    expect(presentedFrameTolerance(Number.NaN)).toBe(fallback);
    expect(presentedFrameTolerance(Number.POSITIVE_INFINITY)).toBe(fallback);
  });
});

describe('resolveCaptureBudgets', () => {
  it('keeps a 720p video on the baseline five seconds per stage', () => {
    expect(resolveCaptureBudgets(1280, 720)).toEqual({ stageMs: 5000, totalMs: 15000, scale: 1 });
  });

  it('doubles the stage budget for 1080p', () => {
    expect(resolveCaptureBudgets(1920, 1080)).toEqual({
      stageMs: 10000,
      totalMs: 20000,
      scale: 2,
    });
  });

  it('caps a 1440p or 4K stage at fifteen seconds and the capture at twenty', () => {
    expect(resolveCaptureBudgets(2560, 1440)).toEqual({
      stageMs: 15000,
      totalMs: 20000,
      scale: 3,
    });
    expect(resolveCaptureBudgets(3840, 2160)).toEqual({
      stageMs: 15000,
      totalMs: 20000,
      scale: 3,
    });
  });

  it('falls back to the baseline when the frame size is unknown', () => {
    expect(resolveCaptureBudgets(0, 0)).toEqual({ stageMs: 5000, totalMs: 15000, scale: 1 });
    expect(resolveCaptureBudgets(Number.NaN, 1080)).toEqual({
      stageMs: 5000,
      totalMs: 15000,
      scale: 1,
    });
  });

  it('treats an explicit timeout as an absolute override with no tier scaling', () => {
    expect(resolveCaptureBudgets(3840, 2160, 50)).toEqual({
      stageMs: 50,
      totalMs: 150,
      scale: 1,
    });
  });
});

describe('captureVideoFrame stage timings', () => {
  it('logs every stage with its elapsed time, frame size, duration and budget', async () => {
    const video = makeVideo({ width: 1280, height: 720, duration: 42 });
    const entries: CaptureStageLog[] = [];
    const pending = captureVideoFrame(video, 10, {
      canvasFactory: () => makeCanvas().canvas,
      logger: (entry) => entries.push(entry),
    });
    video.dispatchEvent(new Event('seeked'));
    await pending;

    expect(entries).toEqual([
      {
        stage: 'seek',
        elapsedMs: expect.any(Number),
        videoWidth: 1280,
        videoHeight: 720,
        duration: 42,
        budgetMs: 5000,
      },
      {
        stage: 'frameData',
        elapsedMs: expect.any(Number),
        videoWidth: 1280,
        videoHeight: 720,
        duration: 42,
        budgetMs: 5000,
      },
      {
        stage: 'presentedFrame',
        elapsedMs: expect.any(Number),
        videoWidth: 1280,
        videoHeight: 720,
        duration: 42,
        budgetMs: 5000,
      },
    ]);
    for (const entry of entries) expect(entry.elapsedMs).toBeGreaterThanOrEqual(0);
  });

  it('reports the time a stage actually took', async () => {
    vi.useFakeTimers();
    const video = makeVideo();
    const frames = stubPresentedFrame(video);
    const entries: CaptureStageLog[] = [];
    const pending = captureVideoFrame(video, 10, {
      canvasFactory: () => makeCanvas().canvas,
      logger: (entry) => entries.push(entry),
    });
    await vi.advanceTimersByTimeAsync(1200);
    video.dispatchEvent(new Event('seeked'));
    await flushMicrotasks();
    frames.present(10);
    const result = await pending;

    expect(result.ok).toBe(true);
    expect(entries[0]).toMatchObject({ stage: 'seek', elapsedMs: 1200 });
  });

  it('writes the stage timings to the console by default', async () => {
    const info = vi.mocked(console.info);
    const video = makeVideo({ width: 1280, height: 720, duration: 60 });
    const pending = captureVideoFrame(video, 10, { canvasFactory: () => makeCanvas().canvas });
    video.dispatchEvent(new Event('seeked'));
    await pending;

    expect(info).toHaveBeenCalledTimes(3);
    expect(info.mock.calls[0][0]).toMatch(
      /^\[videoFrame\] seek elapsedMs=\d+ size=1280x720 duration=60 budgetMs=5000$/,
    );
    expect(info.mock.calls[1][0]).toContain('[videoFrame] frameData');
    expect(info.mock.calls[2][0]).toContain('[videoFrame] presentedFrame');
  });

  it('logs the stage a timeout died in with the budget it was given', async () => {
    vi.useFakeTimers();
    const video = makeVideo({ width: 1280, height: 720 });
    const entries: CaptureStageLog[] = [];
    const pending = captureVideoFrame(video, 10, {
      canvasFactory: () => makeCanvas().canvas,
      logger: (entry) => entries.push(entry),
    });
    await vi.advanceTimersByTimeAsync(5000);
    const result = await pending;

    expect(result).toEqual({ ok: false, aborted: false, error: FRAME_ERRORS.timeout });
    expect(entries).toEqual([
      {
        stage: 'seek',
        elapsedMs: 5000,
        videoWidth: 1280,
        videoHeight: 720,
        duration: 60,
        budgetMs: 5000,
      },
    ]);
  });
});

describe('captureVideoFrame adaptive budgets', () => {
  it('gives a 4K video fifteen seconds on a stage where 720p got five', async () => {
    vi.useFakeTimers();
    const video = makeVideo({ width: 3840, height: 2160 });
    let settled = false;
    const pending = captureVideoFrame(video, 10, {
      canvasFactory: () => makeCanvas().canvas,
    });
    void pending.then(() => {
      settled = true;
    });
    // The old fixed 5 s budget would have failed the capture by now.
    await vi.advanceTimersByTimeAsync(14000);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1100);
    expect(await pending).toEqual({ ok: false, aborted: false, error: FRAME_ERRORS.timeout });
  });

  it('shares one total budget across the stages, so a slow seek shortens the next stage', async () => {
    vi.useFakeTimers();
    const video = makeVideo({ width: 3840, height: 2160, readyState: 1 });
    const entries: CaptureStageLog[] = [];
    const pending = captureVideoFrame(video, 10, {
      canvasFactory: () => makeCanvas().canvas,
      logger: (entry) => entries.push(entry),
    });
    await vi.advanceTimersByTimeAsync(12000);
    video.dispatchEvent(new Event('seeked'));
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(9000);
    const result = await pending;

    expect(result).toEqual({ ok: false, aborted: false, error: FRAME_ERRORS.timeout });
    expect(entries).toEqual([
      {
        stage: 'seek',
        elapsedMs: 12000,
        videoWidth: 3840,
        videoHeight: 2160,
        duration: 60,
        budgetMs: 15000,
      },
      {
        stage: 'frameData',
        elapsedMs: 8000,
        videoWidth: 3840,
        videoHeight: 2160,
        duration: 60,
        budgetMs: 8000,
      },
    ]);
  });

  it('keeps an explicit timeoutMs as an absolute override on a 4K video', async () => {
    vi.useFakeTimers();
    const video = makeVideo({ width: 3840, height: 2160 });
    const entries: CaptureStageLog[] = [];
    const pending = captureVideoFrame(video, 10, {
      canvasFactory: () => makeCanvas().canvas,
      timeoutMs: 50,
      logger: (entry) => entries.push(entry),
    });
    await vi.advanceTimersByTimeAsync(60);
    const result = await pending;

    expect(result).toEqual({ ok: false, aborted: false, error: FRAME_ERRORS.timeout });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ stage: 'seek', elapsedMs: 50, budgetMs: 50 });
  });
});

describe('captureVideoFrame presented-frame window', () => {
  it('accepts a frame one 23.976 fps frame behind the seek target', async () => {
    const frameDuration = 1 / 23.976;
    const video = makeVideo();
    const frames = stubPresentedFrame(video);
    const fake = makeCanvas();
    const pending = captureVideoFrame(video, 10, { canvasFactory: () => fake.canvas });
    video.dispatchEvent(new Event('seeked'));
    await flushMicrotasks();

    // The frame a seek to 10 s presents on a 23.976 fps file sits one frame
    // behind the target: the old 1/24 s window rejected it forever.
    frames.present(10 - frameDuration);
    const result = await pending;

    expect(result).toEqual({ ok: true, dataUrl: 'data:image/jpeg;base64,FRAME' });
    expect(frames.handles).toEqual([1]);
    expect(fake.drawImage).toHaveBeenCalledWith(video, 0, 0, 320, 180);
  });

  it('rejects a frame two 23.976 fps frames behind and accepts the next one', async () => {
    const frameDuration = 1 / 23.976;
    const video = makeVideo();
    const frames = stubPresentedFrame(video);
    const fake = makeCanvas();
    const pending = captureVideoFrame(video, 10, { canvasFactory: () => fake.canvas });
    video.dispatchEvent(new Event('seeked'));
    await flushMicrotasks();

    frames.present(10 - 2 * frameDuration);
    await flushMicrotasks();
    expect(fake.drawImage).not.toHaveBeenCalled();
    expect(frames.handles).toEqual([1, 2]);

    frames.present(10 - frameDuration);
    const result = await pending;
    expect(result.ok).toBe(true);
    expect(fake.drawImage).toHaveBeenCalledTimes(1);
  });

  it('widens the window for a slow frame rate passed in', async () => {
    expect(presentedFrameTolerance()).toBeLessThan(0.08);
    const video = makeVideo();
    const frames = stubPresentedFrame(video);
    const fake = makeCanvas();
    const pending = captureVideoFrame(video, 10, {
      canvasFactory: () => fake.canvas,
      frameRate: 12,
    });
    video.dispatchEvent(new Event('seeked'));
    await flushMicrotasks();

    frames.present(9.92);
    const result = await pending;
    expect(result.ok).toBe(true);
  });
});
