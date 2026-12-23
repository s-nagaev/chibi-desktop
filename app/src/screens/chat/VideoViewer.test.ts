import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';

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

/** Lets pending capture microtasks (seek, draw) settle. */
async function settle(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  flushSync();
}

interface MediaMockOptions {
  duration?: number;
  videoWidth?: number;
  videoHeight?: number;
}

/**
 * Installs jsdom mocks for the media properties the capture flow relies on.
 * jsdom declares the video-only properties on `HTMLVideoElement.prototype`,
 * which shadows anything set on `HTMLMediaElement.prototype`, so each
 * property goes to the prototype that declares it.
 */
function installMediaMock(options: MediaMockOptions = {}): void {
  const { duration = 30, videoWidth = 640, videoHeight = 360 } = options;
  Object.defineProperty(HTMLMediaElement.prototype, 'duration', {
    configurable: true,
    get(this: HTMLMediaElement) {
      return duration;
    },
  });
  Object.defineProperty(HTMLVideoElement.prototype, 'videoWidth', {
    configurable: true,
    get(this: HTMLVideoElement) {
      return videoWidth;
    },
  });
  Object.defineProperty(HTMLVideoElement.prototype, 'videoHeight', {
    configurable: true,
    get(this: HTMLVideoElement) {
      return videoHeight;
    },
  });
  Object.defineProperty(HTMLMediaElement.prototype, 'currentTime', {
    configurable: true,
    get(this: HTMLMediaElement & { __time?: number }) {
      return this.__time ?? 0;
    },
    set(this: HTMLMediaElement & { __time?: number }, value: number) {
      this.__time = value;
      this.dispatchEvent(new Event('seeked'));
    },
  });
}

/** Installs jsdom mocks for the offscreen canvas used by the capture. */
function installCanvasMock(overrides: { toDataUrl?: () => string } = {}): void {
  Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
    configurable: true,
    value: () => ({ drawImage: () => undefined }),
  });
  Object.defineProperty(HTMLCanvasElement.prototype, 'toDataURL', {
    configurable: true,
    value: overrides.toDataUrl ?? (() => 'data:image/jpeg;base64,frame'),
  });
}

/** Removes the prototype patches installed by the mock helpers. */
function uninstallPrototypePatches(): void {
  for (const proto of [
    HTMLMediaElement.prototype,
    HTMLVideoElement.prototype,
    HTMLCanvasElement.prototype,
  ]) {
    for (const key of ['duration', 'videoWidth', 'videoHeight', 'currentTime', 'getContext', 'toDataURL']) {
      delete (proto as unknown as Record<string, unknown>)[key];
    }
  }
}

afterEach(() => {
  if (instance !== null) unmount(instance);
  instance = null;
  document.body.innerHTML = '';
  uninstallPrototypePatches();
});

describe('VideoViewer', () => {
  it('renders a video with controls, preload metadata, CORS mode and the viewfile protocol URL', () => {
    mountViewer();
    const video = byTestId('video-el') as HTMLVideoElement;
    expect(video).not.toBeNull();
    expect(video.tagName).toBe('VIDEO');
    expect(video.getAttribute('src')).toBe(URL_A);
    expect(video.hasAttribute('controls')).toBe(true);
    expect(video.getAttribute('preload')).toBe('metadata');
    // The cross-origin viewfile:// source must be requested in CORS mode,
    // or drawing it into a canvas taints the canvas and toDataURL throws.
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
});

describe('VideoViewer frame capture', () => {
  it('captures a frame at 10 s after metadata loads and restores the playback position', async () => {
    installMediaMock({ duration: 30 });
    installCanvasMock();
    mountViewer();

    const video = byTestId('video-el') as HTMLVideoElement;
    dispatch(video, 'loadedmetadata');
    await settle();

    // The capture seeked to 10 s and came back: playback still starts at 0.
    expect(video.currentTime).toBe(0);
    expect((video as HTMLVideoElement & { __time?: number }).__time).toBe(0);
    const preview = byTestId('frame-preview') as HTMLImageElement;
    expect(preview).not.toBeNull();
    expect(preview.getAttribute('src')).toBe('data:image/jpeg;base64,frame');
    expect(byTestId('frame-caption')?.textContent).toContain('10');
    const input = byTestId('frame-second-input') as HTMLInputElement;
    expect(input.value).toBe('10');
    expect((byTestId('frame-capture') as HTMLButtonElement).textContent?.trim()).toBe(
      'Retake frame',
    );
  });

  it('falls back to half of the duration when the video is shorter than 10 s', async () => {
    installMediaMock({ duration: 6 });
    installCanvasMock();
    mountViewer();

    const video = byTestId('video-el') as HTMLVideoElement;
    dispatch(video, 'loadedmetadata');
    await settle();

    expect(video.currentTime).toBe(0);
    expect(byTestId('frame-caption')?.textContent).toContain('3');
    const input = byTestId('frame-second-input') as HTMLInputElement;
    expect(input.value).toBe('3');
  });

  it('captures at the second chosen by the user when retaking, then restores the position', async () => {
    installMediaMock({ duration: 60 });
    installCanvasMock();
    mountViewer();

    dispatch(byTestId('video-el'), 'loadedmetadata');
    await settle();

    const input = byTestId('frame-second-input') as HTMLInputElement;
    input.value = '15';
    input.dispatchEvent(new Event('input'));
    flushSync();

    (byTestId('frame-capture') as HTMLButtonElement).click();
    flushSync();
    await settle();

    const video = byTestId('video-el') as HTMLVideoElement & { __time?: number };
    expect(byTestId('frame-caption')?.textContent).toContain('15');
    expect((byTestId('frame-preview') as HTMLImageElement).getAttribute('src')).toBe(
      'data:image/jpeg;base64,frame',
    );
    // The retake seeked to 15 s and returned to the position before it.
    expect(video.__time).toBe(0);
  });

  it('shows an error state and does not throw when the capture fails', async () => {
    installMediaMock({ duration: 30 });
    installCanvasMock({ toDataUrl: () => {
      throw new Error('tainted canvas');
    } });
    mountViewer();

    dispatch(byTestId('video-el'), 'loadedmetadata');
    await settle();

    expect(byTestId('frame-error')).not.toBeNull();
    expect(byTestId('frame-preview')).toBeNull();
  });

  it('shows an error state when the video reports zero dimensions', async () => {
    installMediaMock({ duration: 30, videoWidth: 0, videoHeight: 0 });
    installCanvasMock();
    mountViewer();

    dispatch(byTestId('video-el'), 'loadedmetadata');
    await settle();

    expect(byTestId('frame-error')).not.toBeNull();
    expect(byTestId('frame-preview')).toBeNull();
  });

  it('gives up on a seek that never settles and shows the error state', async () => {
    vi.useFakeTimers();
    try {
      installMediaMock({ duration: 30 });
      // The seek stalls: setting currentTime fires no seeked event.
      Object.defineProperty(HTMLMediaElement.prototype, 'currentTime', {
        configurable: true,
        get(this: HTMLMediaElement) {
          return 0;
        },
        set(this: HTMLMediaElement) {},
      });
      installCanvasMock();
      mountViewer();

      dispatch(byTestId('video-el'), 'loadedmetadata');
      await vi.advanceTimersByTimeAsync(10_000);

      expect(byTestId('frame-error')).not.toBeNull();
      // The capture button recovers once the stuck seek gave up.
      expect((byTestId('frame-capture') as HTMLButtonElement).disabled).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});
