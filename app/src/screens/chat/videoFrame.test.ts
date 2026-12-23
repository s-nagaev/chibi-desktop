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
});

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
    expect(fake.drawImage).toHaveBeenCalledWith(video, 0, 0);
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
    expect(fake.drawImage).toHaveBeenCalledWith(video, 0, 0);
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
    expect(fake.drawImage).toHaveBeenCalledWith(video, 0, 0);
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
});
