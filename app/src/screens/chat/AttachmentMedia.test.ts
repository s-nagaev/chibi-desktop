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
  mock().reset();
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

describe('extension-less attachment names', () => {
  const HASH = 'c5a4a49145b54c9a94942b103345ffa3';
  const PAYLOAD = `/Users/dev/chibi-bot/data/media/-100/9003/${HASH}`;

  function hashView(): AttachmentView {
    return {
      id: `att-${HASH}`,
      kind: 'image',
      mimeType: 'image/png',
      filename: HASH,
      size: 9_088_218,
      source: 'file',
      payload: PAYLOAD,
      caption: null,
    };
  }

  it('shows the resolved name with its extension while data-att-filename stays the hash', async () => {
    mock().respond('attachment_asset_uri', 'asset://localhost/hash');
    mock().respond('resolve_attachment_filename', `${HASH}.jpg`);
    instance = mount(AttachmentMedia, {
      target: target(),
      props: { view: hashView(), role: 'assistant' },
    });
    await settle();

    const figure = document.body.querySelector('[data-testid="att-image"]') as HTMLElement | null;
    expect(figure).not.toBeNull();
    expect(figure!.textContent).toContain(`${HASH}.jpg`);
    expect(figure!.textContent).not.toContain(`${HASH} ·`);
    expect(hashView().filename).toBe(HASH);
    expect(mock().invocations).toContainEqual({
      cmd: 'resolve_attachment_filename',
      args: { sourcePath: PAYLOAD, filename: HASH },
    });
  });

  it('proposes the resolved name in the save dialog of an extension-less file row', async () => {
    mock().respond('attachment_asset_uri', 'asset://localhost/hash');
    mock().respond('resolve_attachment_filename', `${HASH}.jpg`);
    mock().respond('pick_save_path', `/Users/me/Downloads/${HASH}.jpg`);
    mock().respond('download_attachment', { savedPath: `/Users/me/Downloads/${HASH}.jpg` });
    instance = mount(AttachmentMedia, {
      target: target(),
      props: {
        view: { ...hashView(), kind: 'file', mimeType: 'application/octet-stream' },
        role: 'assistant',
      },
    });
    await settle();

    const button = document.body.querySelector('[data-testid="att-download"]') as HTMLButtonElement;
    expect(button).not.toBeNull();
    button.click();
    await settle();

    expect(mock().invocations).toContainEqual({
      cmd: 'pick_save_path',
      args: { title: 'Save attachment', defaultName: `${HASH}.jpg` },
    });
    expect(mock().invocations).toContainEqual({
      cmd: 'download_attachment',
      args: {
        sourcePath: PAYLOAD,
        destinationPath: `/Users/me/Downloads/${HASH}.jpg`,
      },
    });
  });

  it('keeps the original name when the command fails without an unhandled rejection', async () => {
    mock().respond('attachment_asset_uri', 'asset://localhost/hash');
    mock().respondWith('resolve_attachment_filename', () => {
      throw { code: 'not_found', message: 'attachment not found' };
    });
    instance = mount(AttachmentMedia, {
      target: target(),
      props: {
        view: { ...hashView(), kind: 'file', filename: 'failing-hash-123', payload: PAYLOAD },
        role: 'assistant',
      },
    });
    await settle();

    expect(document.body.textContent).toContain('failing-hash-123');
    expect(document.body.querySelectorAll('[role="alert"]')).toHaveLength(0);
  });
});
