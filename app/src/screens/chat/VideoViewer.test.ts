import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it } from 'vitest';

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
