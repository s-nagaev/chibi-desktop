import { afterEach, describe, expect, it } from 'vitest';

import { cachedPosterFrame, cachePosterFrame, clearPosterFrameCache } from './attachmentMediaCaches';

// The poster-frame cache is session state shared by every bubble: a hit
// spares a remount both the poster element and the capture round trip, and
// the entry count is bounded because every value is a data URL.

const FRAME_URL = 'data:image/jpeg;base64,FRAME';

afterEach(() => {
  clearPosterFrameCache();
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
