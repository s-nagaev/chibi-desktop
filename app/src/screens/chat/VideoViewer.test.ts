import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import VideoViewer from './VideoViewer.svelte';

function target(): HTMLElement {
  document.body.innerHTML = '';
  const div = document.createElement('div');
  document.body.appendChild(div);
  return div;
}

function byTestId(id: string): HTMLElement | null {
  return document.body.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
}

const URL_A = 'viewfile://localhost/%2Ftmp%2Fclip.mp4';
const FRAME_URL = 'data:image/jpeg;base64,FRAME';

let instance: ReturnType<typeof mount> | null = null;

function mountViewer(url: string = URL_A, name: string = 'clip.mp4'): ReturnType<typeof mount> {
  instance = mount(VideoViewer, { target: target(), props: { url, name } });
  flushSync();
  return instance;
}

function dispatch(targetEl: Element | null, type: string): void {
  expect(targetEl).not.toBeNull();
  targetEl!.dispatchEvent(new Event(type));
  flushSync();
}

/**
 * jsdom decodes no media: videoWidth/videoHeight are prototype getters that
 * return 0 and duration/currentTime are plain data properties. Define the
 * video properties as the real element would report them after metadata.
 */
function fakeVideoMetrics(
  video: HTMLVideoElement,
  {
    duration = 60,
    width = 640,
    height = 360,
  }: { duration?: number; width?: number; height?: number } = {},
): void {
  Object.defineProperty(video, 'duration', { value: duration, configurable: true });
  Object.defineProperty(video, 'videoWidth', { value: width, configurable: true });
  Object.defineProperty(video, 'videoHeight', { value: height, configurable: true });
  Object.defineProperty(video, 'readyState', { value: 4, configurable: true });
}

/** Records the time the component seeks to when it assigns currentTime. */
function trackSeeks(video: HTMLVideoElement): number[] {
  const seeks: number[] = [];
  let current = 0;
  Object.defineProperty(video, 'currentTime', {
    configurable: true,
    get: () => current,
    set: (value: number) => {
      current = value;
      seeks.push(value);
    },
  });
  return seeks;
}

interface FakeCanvas {
  drawImage: ReturnType<typeof vi.fn>;
  toDataURL: (...args: unknown[]) => string;
}

let canvas: FakeCanvas;
let toDataUrlSpy: ReturnType<typeof vi.fn>;

beforeEach(() => {
  canvas = { drawImage: vi.fn(), toDataURL: () => FRAME_URL };
  toDataUrlSpy = vi.fn((...args: unknown[]) => canvas.toDataURL(...args));
  HTMLCanvasElement.prototype.getContext = vi.fn(() => ({
    drawImage: canvas.drawImage,
  })) as unknown as typeof HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.toDataURL =
    toDataUrlSpy as unknown as typeof HTMLCanvasElement.prototype.toDataURL;
});

afterEach(() => {
  if (instance !== null) unmount(instance);
  instance = null;
  document.body.innerHTML = '';
});

describe('VideoViewer', () => {
  it('renders a video with controls, preload metadata and the viewfile protocol URL', () => {
    mountViewer();
    const video = byTestId('video-el') as HTMLVideoElement;
    expect(video).not.toBeNull();
    expect(video.tagName).toBe('VIDEO');
    expect(video.getAttribute('src')).toBe(URL_A);
    expect(video.hasAttribute('controls')).toBe(true);
    expect(video.getAttribute('preload')).toBe('metadata');
    // A CORS-enabled fetch keeps the canvas untainted for frame capture.
    expect(video.getAttribute('crossorigin')).toBe('anonymous');
    expect(video.getAttribute('aria-label')).toBe('Video clip.mp4');
    expect(byTestId('video-loading')).not.toBeNull();
    expect(byTestId('video-error')).toBeNull();
  });

  it('clears the loading state once metadata is loaded', () => {
    mountViewer();
    dispatch(byTestId('video-el'), 'loadedmetadata');
    expect(byTestId('video-loading')).toBeNull();
    expect(byTestId('video-error')).toBeNull();
    expect(byTestId('video-el')).not.toBeNull();
  });

  it('shows a generic error state on a failed load, with the file name and a Retry button', () => {
    mountViewer();
    dispatch(byTestId('video-el'), 'error');

    expect(byTestId('video-error')).not.toBeNull();
    expect(byTestId('video-error-name')?.textContent).toBe('clip.mp4');
    expect(byTestId('video-error')?.textContent).toContain('Could not open this file');
    expect(byTestId('video-loading')).toBeNull();
    expect(byTestId('video-el')).toBeNull();
  });

  it('re-creates the video on Retry and returns to the loading state', () => {
    mountViewer();
    const firstVideo = byTestId('video-el');
    dispatch(firstVideo, 'error');
    expect(byTestId('video-error')).not.toBeNull();

    (byTestId('video-retry') as HTMLButtonElement).click();
    flushSync();

    expect(byTestId('video-error')).toBeNull();
    expect(byTestId('video-loading')).not.toBeNull();
    const secondVideo = byTestId('video-el');
    expect(secondVideo).not.toBeNull();
    expect(secondVideo).not.toBe(firstVideo);
    expect(secondVideo?.getAttribute('src')).toBe(URL_A);
  });

  it('captures the default 10 s frame after metadata is loaded and shows it as preview and poster', async () => {
    mountViewer();
    const video = byTestId('video-el') as HTMLVideoElement;
    fakeVideoMetrics(video, { duration: 60, width: 640, height: 360 });
    const seeks = trackSeeks(video);

    dispatch(video, 'loadedmetadata');
    expect(seeks).toEqual([10]);
    expect(byTestId('video-frame-capturing')).not.toBeNull();

    dispatch(video, 'seeked');
    await vi.waitFor(() => expect(byTestId('video-frame-preview')).not.toBeNull());

    const preview = byTestId('video-frame-preview') as HTMLImageElement;
    expect(preview.tagName).toBe('IMG');
    expect(preview.getAttribute('src')).toBe(FRAME_URL);
    expect(canvas.drawImage).toHaveBeenCalledWith(video, 0, 0, 640, 360);
    expect(toDataUrlSpy).toHaveBeenCalledWith('image/jpeg', 0.9);
    expect(byTestId('video-frame-status')?.textContent).toContain('10');
    expect(video.getAttribute('poster')).toBe(FRAME_URL);
    // The visible video element is the same and keeps the playing controls.
    expect(byTestId('video-el')).toBe(video);
    expect(video.hasAttribute('controls')).toBe(true);
    expect(video.getAttribute('src')).toBe(URL_A);
    // The capture handed the position back: the video sits at 0 s again.
    expect(seeks).toEqual([10, 0]);
    expect(video.paused).toBe(true);
    expect(video.currentTime).toBe(0);
  });

  it('falls back to half the duration when the video is shorter than 10 s', async () => {
    mountViewer();
    const video = byTestId('video-el') as HTMLVideoElement;
    fakeVideoMetrics(video, { duration: 6 });
    const seeks = trackSeeks(video);

    dispatch(video, 'loadedmetadata');
    expect(seeks).toEqual([3]);

    dispatch(video, 'seeked');
    await vi.waitFor(() => expect(byTestId('video-frame-preview')).not.toBeNull());
    expect(byTestId('video-frame-status')?.textContent).toContain('3');
  });

  it('honors a second chosen by the user and retakes the frame on demand', async () => {
    mountViewer();
    const video = byTestId('video-el') as HTMLVideoElement;
    fakeVideoMetrics(video, { duration: 60 });
    const seeks = trackSeeks(video);
    dispatch(video, 'loadedmetadata');
    dispatch(video, 'seeked');
    await vi.waitFor(() => expect(byTestId('video-frame-preview')).not.toBeNull());

    const input = byTestId('video-frame-input') as HTMLInputElement;
    input.value = '25';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();

    canvas.toDataURL = () => 'data:image/jpeg;base64,SECOND';
    (byTestId('video-capture') as HTMLButtonElement).click();
    flushSync();
    expect(seeks).toEqual([10, 0, 25]);

    dispatch(video, 'seeked');
    await vi.waitFor(() =>
      expect(byTestId('video-frame-preview')?.getAttribute('src')).toBe(
        'data:image/jpeg;base64,SECOND',
      ),
    );
    expect(byTestId('video-frame-status')?.textContent).toContain('25');
    // The retake also handed the position back.
    expect(seeks).toEqual([10, 0, 25, 0]);
  });

  it('keeps the capture button disabled until metadata is loaded and the capture settles', async () => {
    mountViewer();
    const button = byTestId('video-capture') as HTMLButtonElement;
    expect(button.disabled).toBe(true);

    const video = byTestId('video-el') as HTMLVideoElement;
    fakeVideoMetrics(video, { duration: 60 });
    dispatch(video, 'loadedmetadata');
    // The default capture starts right away, so the button stays disabled
    // until the seeked event lands.
    expect(button.disabled).toBe(true);
    dispatch(video, 'seeked');
    await vi.waitFor(() => expect(byTestId('video-frame-preview')).not.toBeNull());
    expect(button.disabled).toBe(false);
  });

  it('shows an inline error and keeps the video playable when drawImage fails', async () => {
    mountViewer();
    const video = byTestId('video-el') as HTMLVideoElement;
    fakeVideoMetrics(video, { duration: 60 });
    canvas.drawImage.mockImplementation(() => {
      throw new Error('tainted canvas');
    });

    dispatch(video, 'loadedmetadata');
    dispatch(video, 'seeked');
    await vi.waitFor(() => expect(byTestId('video-frame-error')).not.toBeNull());

    expect(byTestId('video-frame-error')?.textContent).toBe('tainted canvas');
    expect(byTestId('video-frame-preview')).toBeNull();
    expect(byTestId('video-el')).toBe(video);
    expect(byTestId('video-error')).toBeNull();
    expect(video.hasAttribute('controls')).toBe(true);
    expect(video.getAttribute('src')).toBe(URL_A);
  });

  it('shows an inline error when toDataURL fails, without throwing unhandled', async () => {
    mountViewer();
    const video = byTestId('video-el') as HTMLVideoElement;
    fakeVideoMetrics(video, { duration: 60 });
    canvas.toDataURL = () => {
      throw new Error('SecurityError: tainted canvas');
    };

    dispatch(video, 'loadedmetadata');
    dispatch(video, 'seeked');
    await vi.waitFor(() => expect(byTestId('video-frame-error')).not.toBeNull());
    expect(byTestId('video-frame-error')?.textContent).toContain('tainted');
    expect(byTestId('video-el')).toBe(video);
  });

  it('shows an inline error when the video has no natural size', async () => {
    mountViewer();
    const video = byTestId('video-el') as HTMLVideoElement;
    fakeVideoMetrics(video, { duration: 60, width: 0, height: 0 });

    dispatch(video, 'loadedmetadata');
    await vi.waitFor(() => expect(byTestId('video-frame-error')).not.toBeNull());
    expect(byTestId('video-frame-error')?.textContent).toContain('no frame');
    expect(byTestId('video-frame-preview')).toBeNull();
    expect(byTestId('video-el')).toBe(video);
  });

  it('resets the preview, the error and the chosen second on Retry', async () => {
    mountViewer();
    const video = byTestId('video-el') as HTMLVideoElement;
    fakeVideoMetrics(video, { duration: 60 });
    dispatch(video, 'loadedmetadata');
    dispatch(video, 'seeked');
    await vi.waitFor(() => expect(byTestId('video-frame-preview')).not.toBeNull());

    const input = byTestId('video-frame-input') as HTMLInputElement;
    input.value = '30';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();

    dispatch(video, 'error');
    expect(byTestId('video-error')).not.toBeNull();
    (byTestId('video-retry') as HTMLButtonElement).click();
    flushSync();

    expect(byTestId('video-frame-preview')).toBeNull();
    expect(byTestId('video-frame-error')).toBeNull();
    expect((byTestId('video-frame-input') as HTMLInputElement).value).toBe('10');
    expect(byTestId('video-el')?.getAttribute('poster')).toBeNull();
  });

  it('aborts a pending capture and drops its listeners on unmount', async () => {
    mountViewer();
    const video = byTestId('video-el') as HTMLVideoElement;
    fakeVideoMetrics(video, { duration: 60 });
    const removeSpy = vi.spyOn(video, 'removeEventListener');
    dispatch(video, 'loadedmetadata');
    expect(byTestId('video-frame-capturing')).not.toBeNull();

    unmount(instance!);
    instance = null;
    expect(removeSpy).toHaveBeenCalledWith('seeked', expect.any(Function));
    // A late seeked event after unmount must not throw or update anything.
    expect(() => video.dispatchEvent(new Event('seeked'))).not.toThrow();
    await Promise.resolve();
  });

  it('leaves the selected second and frame state untouched by ordinary playback events', async () => {
    mountViewer();
    const video = byTestId('video-el') as HTMLVideoElement;
    fakeVideoMetrics(video, { duration: 60 });
    const seeks = trackSeeks(video);
    dispatch(video, 'loadedmetadata');
    dispatch(video, 'seeked');
    await vi.waitFor(() => expect(byTestId('video-frame-preview')).not.toBeNull());
    expect(seeks).toEqual([10, 0]);

    dispatch(video, 'play');
    dispatch(video, 'pause');
    dispatch(video, 'seeking');
    expect(seeks).toEqual([10, 0]);
    expect(byTestId('video-el')).toBe(video);
  });

  it('restores the playback position and playing state a capture borrowed', async () => {
    mountViewer();
    const video = byTestId('video-el') as HTMLVideoElement;
    fakeVideoMetrics(video, { duration: 60 });
    const seeks = trackSeeks(video);
    // The user is mid-playback at 42 s when the metadata lands.
    let playing = true;
    Object.defineProperty(video, 'paused', { configurable: true, get: () => !playing });
    const playSpy = vi.fn(() => {
      playing = true;
      return Promise.resolve();
    });
    Object.defineProperty(video, 'play', { configurable: true, value: playSpy });
    video.currentTime = 42;

    dispatch(video, 'loadedmetadata');
    // The capture seeks to the default frame time (the playing state reads
    // through the overridden getter, so the borrowed state is "playing").
    expect(seeks).toEqual([42, 10]);

    dispatch(video, 'seeked');
    await vi.waitFor(() => expect(byTestId('video-frame-preview')).not.toBeNull());

    // The capture handed the playback back: 42 s and playing again, while the
    // reported frame time stays the captured second.
    expect(seeks).toEqual([42, 10, 42]);
    expect(video.currentTime).toBe(42);
    expect(playSpy).toHaveBeenCalledTimes(1);
    expect(byTestId('video-frame-status')?.textContent).toContain('10');
  });

  it('waits for the presented-frame callback before drawing the preview', async () => {
    mountViewer();
    const video = byTestId('video-el') as HTMLVideoElement;
    fakeVideoMetrics(video, { duration: 60, width: 640, height: 360 });

    let present: (() => void) | null = null;
    Object.defineProperty(video, 'requestVideoFrameCallback', {
      value: (callback: VideoFrameRequestCallback): number => {
        present = () =>
          callback(0, { mediaTime: 10 } as unknown as VideoFrameCallbackMetadata);
        return 1;
      },
      configurable: true,
    });
    Object.defineProperty(video, 'cancelVideoFrameCallback', {
      value: (): void => {},
      configurable: true,
    });

    dispatch(video, 'loadedmetadata');
    dispatch(video, 'seeked');
    await vi.waitFor(() => expect(present).not.toBeNull());
    // No frame is presented yet: nothing to draw, no preview, no poster.
    expect(byTestId('video-frame-preview')).toBeNull();
    expect(video.hasAttribute('poster')).toBe(false);

    present!();
    await vi.waitFor(() => expect(byTestId('video-frame-preview')).not.toBeNull());
    expect(byTestId('video-frame-preview')?.getAttribute('src')).toBe(FRAME_URL);
    expect(video.getAttribute('poster')).toBe(FRAME_URL);
  });

  it('leaves no black preview box behind when the capture fails', async () => {
    mountViewer();
    const video = byTestId('video-el') as HTMLVideoElement;
    fakeVideoMetrics(video, { duration: 60 });
    canvas.toDataURL = () => 'data:,';

    dispatch(video, 'loadedmetadata');
    dispatch(video, 'seeked');
    await vi.waitFor(() => expect(byTestId('video-frame-error')).not.toBeNull());

    expect(byTestId('video-frame-preview')).toBeNull();
    expect(video.hasAttribute('poster')).toBe(false);
    expect(video.getAttribute('src')).toBe(URL_A);
  });
});
