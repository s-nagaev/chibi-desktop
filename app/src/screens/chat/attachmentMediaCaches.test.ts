import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { transport } from '../../transport';
import type { MockTransport } from '../../transport/mock';
import {
  cachedPosterFrame,
  cachePosterFrame,
  clearPosterCaptureCache,
  clearPosterFrameCache,
  resolvePosterCapture,
} from './attachmentMediaCaches';

// The poster-frame cache is session state shared by every bubble: a hit
// spares a remount both the poster element and the capture round trip, and
// the entry count is bounded because every value is a data URL.

const FRAME_URL = 'data:image/jpeg;base64,FRAME';

const mock = () => transport as MockTransport;

beforeEach(() => {
  mock().reset();
  mock().invocations.length = 0;
});

afterEach(() => {
  clearPosterFrameCache();
  clearPosterCaptureCache();
});

describe('poster frame cache', () => {
  it('returns null for a payload that was never captured', () => {
    expect(cachedPosterFrame('/data/media/never-captured.mov')).toBeNull();
  });

  it('returns the frame captured for the same payload only', () => {
    cachePosterFrame('/data/media/clip.mov', FRAME_URL);

    expect(cachedPosterFrame('/data/media/clip.mov')).toBe(FRAME_URL);
    expect(cachedPosterFrame('/data/media/other.mov')).toBeNull();
  });

  it('replaces the frame of a payload instead of adding a second entry', () => {
    const second = 'data:image/jpeg;base64,SECOND';
    cachePosterFrame('/data/media/clip.mov', FRAME_URL);
    cachePosterFrame('/data/media/clip.mov', second);

    expect(cachedPosterFrame('/data/media/clip.mov')).toBe(second);
  });

  it('evicts the least recently read payload once the cache is full', () => {
    const payloads = Array.from({ length: 32 }, (_, index) => `/data/media/clip-${index}.mov`);
    for (const payload of payloads) cachePosterFrame(payload, FRAME_URL);
    // Reading the oldest entry makes it the youngest one.
    expect(cachedPosterFrame(payloads[0])).toBe(FRAME_URL);

    cachePosterFrame('/data/media/clip-32.mov', FRAME_URL);

    expect(cachedPosterFrame(payloads[0])).toBe(FRAME_URL);
    expect(cachedPosterFrame(payloads[1])).toBeNull();
  });
});

describe('tiered capture cache', () => {
  it('runs one command round trip per payload, whatever the caller count', async () => {
    mock().respond('capture_video_poster', FRAME_URL);

    const [first, second] = await Promise.all([
      resolvePosterCapture('/data/media/clip.mov'),
      resolvePosterCapture('/data/media/clip.mov'),
    ]);

    expect(first).toEqual({ status: 'captured', dataUrl: FRAME_URL });
    expect(second).toEqual({ status: 'captured', dataUrl: FRAME_URL });
    expect(mock().invocations).toHaveLength(1);
  });

  it('flattens a null answer into the light shape', async () => {
    mock().respond('capture_video_poster', null);

    await expect(resolvePosterCapture('/data/media/clip.mov')).resolves.toEqual({
      status: 'light',
    });
  });

  it('flattens the ffmpeg-missing error into its own shape', async () => {
    mock().respondWith('capture_video_poster', () => {
      throw { code: 'ffmpeg_missing', message: 'ffmpeg is not installed' };
    });

    await expect(resolvePosterCapture('/data/media/clip.mov')).resolves.toEqual({
      status: 'ffmpeg_missing',
    });
  });

  it('flattens any other error into the failed shape', async () => {
    mock().respondWith('capture_video_poster', () => {
      throw { code: 'failed', message: 'ffmpeg produced no frame' };
    });

    await expect(resolvePosterCapture('/data/media/clip.mov')).resolves.toEqual({
      status: 'failed',
    });
  });
});
