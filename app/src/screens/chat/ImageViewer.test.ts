import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it } from 'vitest';

import ImageViewer from './ImageViewer.svelte';

function target(): HTMLElement {
  document.body.innerHTML = '';
  const div = document.createElement('div');
  document.body.appendChild(div);
  return div;
}

function byTestId(id: string): HTMLElement | null {
  return document.body.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
}

const URL_A = 'viewfile://localhost/%2Ftmp%2Fphoto.png';

let instance: ReturnType<typeof mount> | null = null;

function mountViewer(url: string = URL_A, name: string = 'photo.png'): ReturnType<typeof mount> {
  instance = mount(ImageViewer, { target: target(), props: { url, name } });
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

describe('ImageViewer', () => {
  it('renders the image with the viewfile protocol URL, the file name and a loading state', () => {
    mountViewer();
    const img = byTestId('image-el') as HTMLImageElement;
    expect(img).not.toBeNull();
    expect(img.tagName).toBe('IMG');
    expect(img.getAttribute('src')).toBe(URL_A);
    expect(img.getAttribute('alt')).toBe('photo.png');
    expect(byTestId('image-name')?.textContent).toBe('photo.png');
    expect(byTestId('image-loading')).not.toBeNull();
    expect(byTestId('image-error')).toBeNull();
  });

  it('clears the loading state on load and starts in fit mode', () => {
    mountViewer();
    dispatch(byTestId('image-el'), 'load');
    expect(byTestId('image-loading')).toBeNull();
    expect(byTestId('image-zoom-label')?.textContent).toBe('Fit');
    const fit = byTestId('image-fit') as HTMLButtonElement;
    expect(fit.getAttribute('aria-pressed')).toBe('true');
    expect(byTestId('image-el')?.classList.contains('fit')).toBe(true);
  });

  it('zooms in and out and returns to fit mode', () => {
    mountViewer();
    dispatch(byTestId('image-el'), 'load');

    (byTestId('image-zoom-in') as HTMLButtonElement).click();
    flushSync();
    expect(byTestId('image-zoom-label')?.textContent).toBe('125%');
    expect(byTestId('image-fit')?.getAttribute('aria-pressed')).toBe('false');
    expect(byTestId('image-el')?.classList.contains('fit')).toBe(false);

    (byTestId('image-zoom-in') as HTMLButtonElement).click();
    flushSync();
    expect(byTestId('image-zoom-label')?.textContent).toBe('156%');

    (byTestId('image-zoom-out') as HTMLButtonElement).click();
    flushSync();
    expect(byTestId('image-zoom-label')?.textContent).toBe('125%');

    (byTestId('image-fit') as HTMLButtonElement).click();
    flushSync();
    expect(byTestId('image-zoom-label')?.textContent).toBe('Fit');
    expect(byTestId('image-fit')?.getAttribute('aria-pressed')).toBe('true');
  });

  it('clamps zoom to the supported range', () => {
    mountViewer();
    dispatch(byTestId('image-el'), 'load');
    for (let i = 0; i < 30; i++) {
      (byTestId('image-zoom-in') as HTMLButtonElement).click();
    }
    flushSync();
    expect(byTestId('image-zoom-label')?.textContent).toBe('800%');

    for (let i = 0; i < 60; i++) {
      (byTestId('image-zoom-out') as HTMLButtonElement).click();
    }
    flushSync();
    expect(byTestId('image-zoom-label')?.textContent).toBe('10%');
  });

  it('shows a generic error state on a failed load, with the file name and a Retry button', () => {
    mountViewer();
    dispatch(byTestId('image-el'), 'error');

    expect(byTestId('image-error')).not.toBeNull();
    expect(byTestId('image-error-name')?.textContent).toBe('photo.png');
    expect(byTestId('image-error')?.textContent).toContain('Could not open this file');
    expect(byTestId('image-loading')).toBeNull();
    expect(byTestId('image-toolbar')).toBeNull();
  });

  it('re-creates the image on Retry and returns to the loading state', () => {
    mountViewer();
    const firstImg = byTestId('image-el');
    dispatch(firstImg, 'error');
    expect(byTestId('image-error')).not.toBeNull();

    (byTestId('image-retry') as HTMLButtonElement).click();
    flushSync();

    expect(byTestId('image-error')).toBeNull();
    expect(byTestId('image-loading')).not.toBeNull();
    const secondImg = byTestId('image-el');
    expect(secondImg).not.toBeNull();
    expect(secondImg).not.toBe(firstImg);
    expect(secondImg?.getAttribute('src')).toBe(URL_A);
  });
});
