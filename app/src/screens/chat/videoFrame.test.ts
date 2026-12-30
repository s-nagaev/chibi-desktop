import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  captureVideoFrame,
  DEFAULT_FRAME_TIME,
  FRAME_ERRORS,
  resolveFrameTime,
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
  vi.useRealTimers();
  vi.unstubAllGlobals();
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
