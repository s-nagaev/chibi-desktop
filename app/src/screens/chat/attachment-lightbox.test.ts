import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it } from 'vitest';

import AttachmentLightbox from './AttachmentLightbox.svelte';
import { lightbox } from './lightbox.svelte';
import type { AttachmentView } from './media';

// The fullscreen overlay (mockup `.att-lightbox`): image and video panes,
// close via X / backdrop / Esc, caption line.
function target(): HTMLElement {
  document.body.innerHTML = '';
  const div = document.createElement('div');
  document.body.appendChild(div);
  return div;
}

let instance: ReturnType<typeof mount> | null = null;

afterEach(() => {
  if (instance !== null) unmount(instance);
  instance = null;
  lightbox.close();
  document.body.innerHTML = '';
});

function view(kind: 'image' | 'video'): AttachmentView {
  return {
    id: 'att-1',
    kind,
    mimeType: kind === 'image' ? 'image/png' : 'video/mp4',
    filename: 'descent-trace.png',
    size: 340 * 1024,
    source: 'file',
    payload: '/data/media/descent-trace.png',
    caption: null,
  };
}

function mountOverlay(): void {
  instance = mount(AttachmentLightbox, { target: target() });
  flushSync();
}

function pressEsc(): void {
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  flushSync();
}

describe('lightbox overlay', () => {
  it('stays closed while no media is open', () => {
    mountOverlay();
    expect(document.body.querySelector('[data-testid="att-lightbox"]')).toBeNull();
  });

  it('opens the image pane with the resolved URI and the caption', () => {
    mountOverlay();
    lightbox.open({ ...view('image'), caption: '1280x832' }, 'asset://localhost/encoded');
    flushSync();

    const overlay = document.body.querySelector('[data-testid="att-lightbox"]');
    expect(overlay?.getAttribute('data-kind')).toBe('image');
    const img = document.body.querySelector('[data-testid="att-lightbox-img"]') as HTMLImageElement;
    expect(img.src).toBe('asset://localhost/encoded');
    expect(img.alt).toBe('descent-trace.png');
    expect(document.body.querySelector('[data-testid="att-lightbox-caption"]')?.textContent).toContain(
      '1280x832',
    );
    expect(document.body.querySelector('[data-testid="att-lightbox-video"]')).toBeNull();
  });

  it('opens the dedicated video pane', () => {
    mountOverlay();
    lightbox.open(view('video'), 'asset://localhost/clip');
    flushSync();

    expect(document.body.querySelector('[data-testid="att-lightbox"]')?.getAttribute('data-kind')).toBe(
      'video',
    );
    const video = document.body.querySelector('[data-testid="att-lightbox-video"]') as HTMLVideoElement;
    expect(video).not.toBeNull();
    expect(document.body.querySelector('[data-testid="att-lightbox-img"]')).toBeNull();
  });

  it('ignores kinds without a fullscreen pane', () => {
    mountOverlay();
    lightbox.open({ ...view('image'), kind: 'audio' }, 'asset://localhost/song');
    flushSync();
    expect(document.body.querySelector('[data-testid="att-lightbox"]')).toBeNull();
  });

  it('closes via the X button, the backdrop and Esc', () => {
    mountOverlay();
    lightbox.open(view('image'), 'asset://localhost/encoded');
    flushSync();

    (document.body.querySelector('[data-testid="att-lightbox-close"]') as HTMLButtonElement).click();
    flushSync();
    expect(document.body.querySelector('[data-testid="att-lightbox"]')).toBeNull();

    lightbox.open(view('image'), 'asset://localhost/encoded');
    flushSync();
    (document.body.querySelector('[data-testid="att-lightbox"]') as HTMLElement).click();
    flushSync();
    expect(document.body.querySelector('[data-testid="att-lightbox"]')).toBeNull();

    lightbox.open(view('image'), 'asset://localhost/encoded');
    flushSync();
    pressEsc();
    expect(document.body.querySelector('[data-testid="att-lightbox"]')).toBeNull();
  });

  it('keeps the media pane alive on pane clicks (only the backdrop closes)', async () => {
    mountOverlay();
    lightbox.open(view('image'), 'asset://localhost/encoded');
    flushSync();

    const img = document.body.querySelector('[data-testid="att-lightbox-img"]') as HTMLImageElement;
    img.click();
    flushSync();
    expect(document.body.querySelector('[data-testid="att-lightbox"]')).not.toBeNull();
  });

  it('captures the fullscreen video position on close and drops it on the next open', () => {
    mountOverlay();
    lightbox.open(view('video'), 'asset://localhost/clip');
    flushSync();

    lightbox.captureVideoPosition(7.5);
    lightbox.close();
    flushSync();
    expect(lightbox.lastVideoPosition).toEqual({ src: 'asset://localhost/clip', time: 7.5 });

    lightbox.open(view('video'), 'asset://localhost/other');
    flushSync();
    expect(lightbox.lastVideoPosition).toBeNull();
  });

  it('ignores position capture while no video pane is open', () => {
    mountOverlay();
    lightbox.open(view('image'), 'asset://localhost/encoded');
    flushSync();

    lightbox.captureVideoPosition(3);
    expect(lightbox.lastVideoPosition).toBeNull();
  });
});
