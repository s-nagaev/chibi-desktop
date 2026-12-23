import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import AttachmentMedia from './AttachmentMedia.svelte';
import { transport } from '../../transport';
import type { MockTransport } from '../../transport/mock';
import type { AttachmentView } from './media';
import type { FrameResult } from './videoFrame';

// jsdom decodes no media: the capture helper is mocked, so the tests drive
// the FrameResult directly instead of relying on real video decoding.
const videoFrame = vi.hoisted(() => ({
  captureVideoFrame: vi.fn(),
  DEFAULT_FRAME_TIME: 10,
}));

vi.mock('./videoFrame', () => ({
  captureVideoFrame: videoFrame.captureVideoFrame,
  DEFAULT_FRAME_TIME: videoFrame.DEFAULT_FRAME_TIME,
}));

const mock = () => transport as MockTransport;

const FRAME_URL = 'data:image/jpeg;base64,FRAME';

let instance: ReturnType<typeof mount> | null = null;

function target(): HTMLElement {
  document.body.innerHTML = '';
  const div = document.createElement('div');
  document.body.appendChild(div);
  return div;
}

function videoView(payload: string = '/data/media/crash-clip.mov'): AttachmentView {
  return {
    id: 'att-v',
    kind: 'video',
    mimeType: 'video/mp4',
    filename: 'crash-clip.mov',
    size: 20 * 1024 * 1024,
    source: 'file',
    payload,
    caption: null,
  };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 3; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    flushSync();
  }
}

async function mountVideo(payload?: string): Promise<void> {
  instance = mount(AttachmentMedia, {
    target: target(),
    props: { view: videoView(payload), role: 'assistant' },
  });
  await settle();
}

function posterVideo(): HTMLVideoElement {
  const video = document.body.querySelector(
    '[data-testid="att-video-poster"]',
  ) as HTMLVideoElement | null;
  expect(video).not.toBeNull();
  return video!;
}

afterEach(() => {
  if (instance !== null) unmount(instance);
  instance = null;
  document.body.innerHTML = '';
  vi.clearAllMocks();
});

beforeEach(() => {
  mock().invocations.length = 0;
  mock().autoPump = true;
  mock().respond('attachment_asset_uri', 'asset://localhost/clip');
});

describe('chat video attachment preview frame', () => {
  it('loads the poster video with crossorigin anonymous so the canvas stays readable', async () => {
    await mountVideo();

    expect(posterVideo().getAttribute('crossorigin')).toBe('anonymous');
  });

  it('shows the frame captured past 0 s as the visible preview', async () => {
    videoFrame.captureVideoFrame.mockResolvedValue({ ok: true, dataUrl: FRAME_URL });
    await mountVideo();

    const video = posterVideo();
    video.dispatchEvent(new Event('loadedmetadata'));
    await settle();

    expect(videoFrame.captureVideoFrame).toHaveBeenCalledWith(
      video,
      videoFrame.DEFAULT_FRAME_TIME,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    const preview = document.body.querySelector(
      '[data-testid="att-video-frame"]',
    ) as HTMLImageElement | null;
    expect(preview).not.toBeNull();
    expect(preview?.getAttribute('src')).toBe(FRAME_URL);
    // The poster attribute carries the same frame: the 0 s frame is gone.
    expect(video.getAttribute('poster')).toBe(FRAME_URL);
  });

  it('keeps the plain first frame with no error UI when the capture fails', async () => {
    videoFrame.captureVideoFrame.mockResolvedValue({
      ok: false,
      aborted: false,
      error: 'Could not capture the frame.',
    });
    await mountVideo();

    const video = posterVideo();
    video.dispatchEvent(new Event('loadedmetadata'));
    await settle();

    expect(document.body.querySelector('[data-testid="att-video-frame"]')).toBeNull();
    expect(video.hasAttribute('poster')).toBe(false);
    expect(document.body.querySelector('[role="alert"]')).toBeNull();
    expect(document.body.textContent).not.toContain('Could not capture the frame.');
    // The plain video element is still the preview.
    expect(document.body.querySelector('video')).not.toBeNull();
  });

  it('aborts an in-flight capture on unmount', async () => {
    let finish: (result: FrameResult) => void = () => {};
    videoFrame.captureVideoFrame.mockReturnValue(
      new Promise<FrameResult>((resolve) => {
        finish = resolve;
      }),
    );
    await mountVideo();

    posterVideo().dispatchEvent(new Event('loadedmetadata'));
    flushSync();

    const options = videoFrame.captureVideoFrame.mock.calls[0][2] as { signal: AbortSignal };
    expect(options.signal.aborted).toBe(false);

    unmount(instance!);
    instance = null;
    expect(options.signal.aborted).toBe(true);

    // A late resolution of the aborted capture leaves the preview untouched.
    finish({ ok: true, dataUrl: FRAME_URL });
    await settle();
    expect(document.body.querySelector('[data-testid="att-video-frame"]')).toBeNull();
  });
});

describe('chat video poster URI and capture failure logging', () => {
  it('loads the poster video through the approved viewfile:// URL', async () => {
    mock().respond('approve_view_file', '/data/media/viewfile-clip.mov');
    await mountVideo('/data/media/viewfile-clip.mov');

    expect(mock().invocations).toContainEqual({
      cmd: 'approve_view_file',
      args: { path: '/data/media/viewfile-clip.mov' },
    });
    expect(posterVideo().getAttribute('src')).toBe(
      'viewfile://localhost/%2Fdata%2Fmedia%2Fviewfile-clip.mov',
    );
  });

  it('falls back to the asset URI when the poster approval fails', async () => {
    mock().respond('approve_view_file', new Error('invalid_value'));
    await mountVideo('/data/media/fallback-clip.mov');

    expect(posterVideo().getAttribute('src')).toBe('asset://localhost/clip');
    // No error UI for the failed approval either.
    expect(document.body.querySelector('[role="alert"]')).toBeNull();
  });

  it('warns on a failed capture and keeps the silent no-error fallback', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    videoFrame.captureVideoFrame.mockResolvedValue({
      ok: false,
      aborted: false,
      error: 'Could not capture the frame.',
    });
    await mountVideo();

    posterVideo().dispatchEvent(new Event('loadedmetadata'));
    await settle();

    expect(warn).toHaveBeenCalledWith('frame capture failed', 'Could not capture the frame.');
    expect(document.body.querySelector('[data-testid="att-video-frame"]')).toBeNull();
    expect(document.body.querySelector('[role="alert"]')).toBeNull();
    expect(document.body.querySelector('video')).not.toBeNull();
    warn.mockRestore();
  });

  it('does not warn when a superseded capture is aborted', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    videoFrame.captureVideoFrame.mockResolvedValue({ ok: false, aborted: true, error: null });
    await mountVideo();

    posterVideo().dispatchEvent(new Event('loadedmetadata'));
    await settle();

    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});
