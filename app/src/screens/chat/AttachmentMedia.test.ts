import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import AttachmentMedia from './AttachmentMedia.svelte';
import { transport } from '../../transport';
import type { MockTransport } from '../../transport/mock';
import type { AttachmentView } from './media';
import type { FrameResult } from './videoFrame';
import { clearPosterCaptureCache, clearPosterFrameCache } from './attachmentMediaCaches';
import { lightbox } from './lightbox.svelte';
import { playback } from '../../stores/playback.svelte';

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

/** Lets the scheduled media releases land: they run on macrotasks. */
async function flushDeferred(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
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

function posterFrame(): HTMLImageElement | null {
  return document.body.querySelector('[data-testid="att-video-frame"]') as HTMLImageElement | null;
}

/** The plain black placeholder: the state of a block without any poster. */
function posterPlaceholder(): HTMLElement | null {
  return document.body.querySelector('.att-poster-idle') as HTMLElement | null;
}

afterEach(() => {
  if (instance !== null) unmount(instance);
  instance = null;
  document.body.innerHTML = '';
  lightbox.close();
  playback.stop();
  vi.clearAllMocks();
});

beforeEach(() => {
  clearPosterFrameCache();
  clearPosterCaptureCache();
  lightbox.close();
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
    const preview = posterFrame();
    expect(preview).not.toBeNull();
    expect(preview?.getAttribute('src')).toBe(FRAME_URL);
    // The captured frame IS the poster now: the element and its media
    // session are gone instead of sitting parked at the captured position.
    expect(document.body.querySelector('[data-testid="att-video-poster"]')).toBeNull();
    expect(video.hasAttribute('src')).toBe(false);
  });

  it('falls back to the placeholder with no error UI when the capture fails', async () => {
    videoFrame.captureVideoFrame.mockResolvedValue({
      ok: false,
      aborted: false,
      error: 'Could not capture the frame.',
    });
    await mountVideo();

    const video = posterVideo();
    video.dispatchEvent(new Event('loadedmetadata'));
    await settle();

    expect(posterFrame()).toBeNull();
    expect(document.body.querySelector('[role="alert"]')).toBeNull();
    expect(document.body.textContent).not.toContain('Could not capture the frame.');
    // A failed capture releases the element too: no live media session is
    // left parked, the plain black placeholder takes the stage.
    expect(document.body.querySelector('video')).toBeNull();
    expect(posterPlaceholder()).not.toBeNull();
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
    expect(posterFrame()).toBeNull();
  });

  it('releases the poster session on a macrotask, never synchronously inside a flush', async () => {
    await mountVideo();
    const video = posterVideo();
    const removeSpy = vi.spyOn(video, 'removeAttribute');

    // A media element error ends the poster: no capture can ever start.
    video.dispatchEvent(new Event('error'));
    flushSync();

    // The element left the tree, but its src is still attached: the release
    // lands on a later macrotask, never inside the reactive flush.
    expect(document.body.querySelector('[data-testid="att-video-poster"]')).toBeNull();
    expect(removeSpy).not.toHaveBeenCalled();

    await flushDeferred();
    expect(removeSpy).toHaveBeenCalledWith('src');
    expect(video.getAttribute('src')).toBeNull();
    expect(posterPlaceholder()).not.toBeNull();
  });

  it('releases the poster session on a macrotask after unmount', async () => {
    await mountVideo();
    const video = posterVideo();
    const removeSpy = vi.spyOn(video, 'removeAttribute');

    unmount(instance!);
    instance = null;

    expect(removeSpy).not.toHaveBeenCalled();
    await flushDeferred();
    expect(removeSpy).toHaveBeenCalledWith('src');
  });

  it('releases a poster whose metadata never arrives', async () => {
    vi.useFakeTimers();
    try {
      instance = mount(AttachmentMedia, {
        target: target(),
        props: { view: videoView(), role: 'assistant' },
      });
      await vi.advanceTimersByTimeAsync(50);
      flushSync();
      expect(document.body.querySelector('[data-testid="att-video-poster"]')).not.toBeNull();

      await vi.advanceTimersByTimeAsync(60_000);
      flushSync();

      // No metadata, no capture: the stuck session is released instead of
      // sitting parked in the middle of a seek forever.
      expect(document.body.querySelector('[data-testid="att-video-poster"]')).toBeNull();
      expect(posterPlaceholder()).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows the cached frame after a remount without mounting the poster video', async () => {
    videoFrame.captureVideoFrame.mockResolvedValue({ ok: true, dataUrl: FRAME_URL });
    await mountVideo();
    posterVideo().dispatchEvent(new Event('loadedmetadata'));
    await settle();
    expect(posterFrame()).not.toBeNull();

    unmount(instance!);
    instance = null;
    await mountVideo();

    // Cache hit: the frame is the whole poster, no element is mounted and no
    // capture runs a second time.
    expect(document.body.querySelector('video')).toBeNull();
    expect(posterFrame()?.getAttribute('src')).toBe(FRAME_URL);
    expect(videoFrame.captureVideoFrame).toHaveBeenCalledTimes(1);
  });

  it('keeps the poster mounted when a superseded capture resolves aborted', async () => {
    let finish: (result: FrameResult) => void = () => {};
    videoFrame.captureVideoFrame.mockReturnValueOnce(
      new Promise<FrameResult>((resolve) => {
        finish = resolve;
      }),
    );
    await mountVideo();
    const video = posterVideo();
    video.dispatchEvent(new Event('loadedmetadata'));
    flushSync();

    // A second metadata event supersedes the first capture.
    videoFrame.captureVideoFrame.mockReturnValueOnce(new Promise<FrameResult>(() => {}));
    video.dispatchEvent(new Event('loadedmetadata'));
    flushSync();

    // The superseded capture owns nothing: it must not release the element
    // the newer capture is working on.
    finish({ ok: false, aborted: true, error: null });
    await settle();

    expect(document.body.querySelector('[data-testid="att-video-poster"]')).toBe(video);
    expect(posterPlaceholder()).toBeNull();
  });
});

describe('lightbox open cancels the poster capture and releases the poster', () => {
  // The URI the parent opens the lightbox with is the attachment display
  // URI, the same `src` it passes to the video block.
  const SRC = 'asset://localhost/clip';

  it('cancels an in-flight capture and releases the poster when this file opens fullscreen', async () => {
    let finish: (result: FrameResult) => void = () => {};
    videoFrame.captureVideoFrame.mockReturnValue(
      new Promise<FrameResult>((resolve) => {
        finish = resolve;
      }),
    );
    await mountVideo();
    const video = posterVideo();
    video.dispatchEvent(new Event('loadedmetadata'));
    flushSync();
    const options = videoFrame.captureVideoFrame.mock.calls[0][2] as { signal: AbortSignal };
    const removeSpy = vi.spyOn(video, 'removeAttribute');

    lightbox.open(videoView(), SRC);
    flushSync();

    // The capture is cancelled and the element left the tree, but the media
    // release itself never runs inside the reactive flush.
    expect(options.signal.aborted).toBe(true);
    expect(document.body.querySelector('[data-testid="att-video-poster"]')).toBeNull();
    expect(removeSpy).not.toHaveBeenCalled();

    await flushDeferred();
    expect(removeSpy).toHaveBeenCalledWith('src');
    expect(video.hasAttribute('src')).toBe(false);

    // The cancelled capture owns nothing: its late resolution changes nothing.
    finish({ ok: false, aborted: true, error: null });
    await settle();
    expect(posterFrame()).toBeNull();
    expect(posterPlaceholder()).not.toBeNull();

    // Closing the pane does not bring the poster back either.
    lightbox.close();
    flushSync();
    await settle();
    expect(document.body.querySelector('video')).toBeNull();
    expect(videoFrame.captureVideoFrame).toHaveBeenCalledTimes(1);
  });

  it('keeps the poster released after the lightbox closes, with no recapture', async () => {
    await mountVideo();
    expect(posterVideo()).not.toBeNull();

    lightbox.open(videoView(), SRC);
    flushSync();
    await settle();
    // The release lands on open, before the pane starts playing.
    expect(document.body.querySelector('video')).toBeNull();

    lightbox.close();
    flushSync();
    await settle();
    await flushDeferred();

    // Closing the pane neither remounts the poster element nor restarts the
    // capture: the block stays on the plain placeholder.
    expect(document.body.querySelector('video')).toBeNull();
    expect(posterPlaceholder()).not.toBeNull();
    expect(videoFrame.captureVideoFrame).not.toHaveBeenCalled();
  });

  it('ignores a lightbox opened for another file', async () => {
    let finish: (result: FrameResult) => void = () => {};
    videoFrame.captureVideoFrame.mockReturnValue(
      new Promise<FrameResult>((resolve) => {
        finish = resolve;
      }),
    );
    await mountVideo();
    const video = posterVideo();
    video.dispatchEvent(new Event('loadedmetadata'));
    flushSync();
    const options = videoFrame.captureVideoFrame.mock.calls[0][2] as { signal: AbortSignal };

    lightbox.open(videoView('/data/media/other-clip.mov'), 'asset://localhost/other');
    flushSync();
    await settle();
    await flushDeferred();

    // A different file in the fullscreen pane says nothing about this one:
    // its capture keeps running and its poster element stays mounted.
    expect(options.signal.aborted).toBe(false);
    expect(document.body.querySelector('[data-testid="att-video-poster"]')).toBe(video);
    expect(video.hasAttribute('src')).toBe(true);
    expect(posterPlaceholder()).toBeNull();

    finish({ ok: false, aborted: true, error: null });
    await settle();
  });
});

describe('playback start cancels the poster capture and releases the poster', () => {
  const SRC = 'asset://localhost/clip';

  /** Mounts with a never-resolving capture, fires the metadata event. */
  async function mountWithPendingCapture(): Promise<{
    video: HTMLVideoElement;
    options: { signal: AbortSignal };
    finish: (result: FrameResult) => void;
    removeSpy: ReturnType<typeof vi.spyOn>;
  }> {
    let finish: (result: FrameResult) => void = () => {};
    videoFrame.captureVideoFrame.mockReturnValue(
      new Promise<FrameResult>((resolve) => {
        finish = resolve;
      }),
    );
    await mountVideo();
    const video = posterVideo();
    video.dispatchEvent(new Event('loadedmetadata'));
    flushSync();
    const options = videoFrame.captureVideoFrame.mock.calls[0][2] as { signal: AbortSignal };
    expect(options.signal.aborted).toBe(false);
    const removeSpy = vi.spyOn(video, 'removeAttribute');
    return { video, options, finish, removeSpy };
  }

  it('cancels an in-flight capture when the inline channel starts playing', async () => {
    const { video, options, finish, removeSpy } = await mountWithPendingCapture();

    playback.play(SRC, { kind: 'video', label: 'crash-clip.mov', ownerChatId: 'chat-1' });
    flushSync();

    // The playback start cancelled the capture and released the poster: no
    // second heavy media session competes with the player for decode.
    expect(options.signal.aborted).toBe(true);
    expect(document.body.querySelector('[data-testid="att-video-poster"]')).toBeNull();
    expect(removeSpy).not.toHaveBeenCalled();
    await flushDeferred();
    expect(removeSpy).toHaveBeenCalledWith('src');
    expect(video.hasAttribute('src')).toBe(false);

    // The cancelled capture owns nothing: its late resolution changes nothing.
    finish({ ok: true, dataUrl: FRAME_URL });
    await settle();
    expect(posterFrame()).toBeNull();
    expect(posterPlaceholder()).not.toBeNull();
  });

  it('cancels an in-flight capture when a pane video starts (noteVideoStart)', async () => {
    const { options, finish, removeSpy } = await mountWithPendingCapture();

    playback.noteVideoStart();
    flushSync();

    expect(options.signal.aborted).toBe(true);
    expect(document.body.querySelector('[data-testid="att-video-poster"]')).toBeNull();
    await flushDeferred();
    expect(removeSpy).toHaveBeenCalledWith('src');

    finish({ ok: false, aborted: true, error: null });
    await settle();
    expect(posterPlaceholder()).not.toBeNull();
  });

  it('never starts a capture for a playback that began before the metadata arrived', async () => {
    await mountVideo();
    expect(posterVideo()).not.toBeNull();

    // The player takes the file's bytes while the poster element is still
    // waiting for its metadata: the element is released, so the later
    // `loadedmetadata` has no capture to start.
    playback.play(SRC, { kind: 'video', label: 'crash-clip.mov', ownerChatId: 'chat-1' });
    flushSync();
    await flushDeferred();
    expect(document.body.querySelector('video')).toBeNull();

    expect(videoFrame.captureVideoFrame).not.toHaveBeenCalled();
    expect(posterPlaceholder()).not.toBeNull();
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
    expect(posterFrame()).toBeNull();
    expect(document.body.querySelector('[role="alert"]')).toBeNull();
    // The released element leaves the placeholder, no error UI either.
    expect(document.body.querySelector('video')).toBeNull();
    expect(posterPlaceholder()).not.toBeNull();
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

describe('tiered poster capture (heavy files)', () => {
  it('shows the shell frame for a heavy file and never mounts the poster video', async () => {
    const heavyUrl = 'data:image/jpeg;base64,HEAVY';
    mock().respond('capture_video_poster', heavyUrl);
    await mountVideo();

    // The shell's ffmpeg frame IS the poster: no WebKit media session is
    // ever mounted for a heavy file, no WebKit capture runs.
    expect(document.body.querySelector('video')).toBeNull();
    expect(posterFrame()?.getAttribute('src')).toBe(heavyUrl);
    expect(videoFrame.captureVideoFrame).not.toHaveBeenCalled();
    expect(mock().invocations).toContainEqual({
      cmd: 'capture_video_poster',
      args: { path: '/data/media/crash-clip.mov' },
    });
  });

  it('proceeds to the WebKit poster path for a light file', async () => {
    // A payload no other test touched: the module-level poster-URI cache is
    // shared, and a reused payload would answer from it without a fresh
    // approval round trip.
    const payload = '/data/media/light-clip.mov';
    mock().respond('capture_video_poster', null);
    await mountVideo(payload);

    // `null` means light: the block falls back to the existing WebKit
    // seek+capture path, the viewfile:// approval included.
    expect(posterVideo()).not.toBeNull();
    expect(mock().invocations).toContainEqual({
      cmd: 'approve_view_file',
      args: { path: payload },
    });
  });

  it('keeps the placeholder and shows the install hint when ffmpeg is missing', async () => {
    mock().respondWith('capture_video_poster', () => {
      throw { code: 'ffmpeg_missing', message: 'ffmpeg is not installed' };
    });
    await mountVideo();

    // A heavy file without ffmpeg keeps the silent placeholder plus the soft
    // hint; it never falls back to the WebKit session the tiering exists to
    // avoid.
    expect(document.body.querySelector('video')).toBeNull();
    expect(posterPlaceholder()).not.toBeNull();
    expect(document.body.textContent).toContain('для превью 4K установите ffmpeg');
    expect(videoFrame.captureVideoFrame).not.toHaveBeenCalled();
  });

  it('keeps the placeholder without the hint when the capture fails otherwise', async () => {
    mock().respondWith('capture_video_poster', () => {
      throw { code: 'failed', message: 'ffmpeg produced no frame' };
    });
    await mountVideo();

    expect(document.body.querySelector('video')).toBeNull();
    expect(posterPlaceholder()).not.toBeNull();
    expect(document.body.textContent).not.toContain('установите ffmpeg');
    expect(videoFrame.captureVideoFrame).not.toHaveBeenCalled();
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
