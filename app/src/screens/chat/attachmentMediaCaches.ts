import { transport } from '../../transport';
import { asCmdError } from '../../transport/types';
import { viewfileUrl } from './fileViewers';

/**
 * Asset-URI cache shared by every bubble instance: one command round trip
 * per stored payload path per session. The cached promise resolves to the
 * URI, or to `null` when the resolution failed (missing file, path outside
 * the storage root): the placeholder stays, never a broken image and never
 * a pending hang.
 */
const assetUriCache = new Map<string, Promise<string | null>>();

export function resolveAssetUri(payload: string): Promise<string | null> {
  let pending = assetUriCache.get(payload);
  if (pending === undefined) {
    pending = transport
      .invoke('attachment_asset_uri', { path: payload })
      .then((uri) => uri)
      .catch(() => null);
    assetUriCache.set(payload, pending);
  }
  return pending;
}

/**
 * Poster-URI cache shared by every bubble instance, same shape as the asset
 * cache: one `approve_view_file` round trip per video payload path per
 * session. The cached promise resolves to the `viewfile://` URL of the
 * canonical path the shell approved, or to `null` when the approval failed
 * (the poster then falls back to the asset URI, capture stays silent).
 */
const videoUriCache = new Map<string, Promise<string | null>>();

export function resolveVideoUri(payload: string): Promise<string | null> {
  let pending = videoUriCache.get(payload);
  if (pending === undefined) {
    pending = transport
      .invoke('approve_view_file', { path: payload })
      .then((canonical) => viewfileUrl(canonical))
      .catch(() => null);
    videoUriCache.set(payload, pending);
  }
  return pending;
}

/**
 * How many captured poster frames stay cached. A data URL is hundreds of
 * kilobytes, so the cache is bounded by entry count: a long thread with more
 * distinct videos evicts the least recently shown frames instead of growing
 * without limit.
 */
const POSTER_FRAME_CACHE_LIMIT = 32;

/**
 * Outcome of the tiered poster capture (`capture_video_poster`), already
 * flattened for the video block: `light` sends the block down its existing
 * WebKit seek+capture path, `captured` carries the finished frame, and the
 * two failure shapes keep the placeholder (a heavy file never mounts a
 * WebKit poster session, which is the point of the tiering), the
 * `ffmpeg_missing` one with a soft install hint.
 */
export type PosterCaptureResult =
  | { status: 'light' }
  | { status: 'captured'; dataUrl: string }
  | { status: 'ffmpeg_missing' }
  | { status: 'failed' };

/**
 * Tiered-capture cache shared by every bubble instance, same shape as the
 * URI caches: one `capture_video_poster` round trip per video payload path
 * per session (an ffmpeg run must never repeat for a remounted bubble). The
 * command never rejects: every failure flattens into the matching failure
 * shape, so a caller cannot miss the placeholder fallback.
 */
const posterCaptureCache = new Map<string, Promise<PosterCaptureResult>>();

export function resolvePosterCapture(payload: string): Promise<PosterCaptureResult> {
  let pending = posterCaptureCache.get(payload);
  if (pending === undefined) {
    pending = transport
      .invoke('capture_video_poster', { path: payload })
      .then((dataUrl): PosterCaptureResult =>
        dataUrl === null ? { status: 'light' } : { status: 'captured', dataUrl },
      )
      .catch((err: unknown): PosterCaptureResult =>
        asCmdError(err)?.code === 'ffmpeg_missing'
          ? { status: 'ffmpeg_missing' }
          : { status: 'failed' },
      );
    posterCaptureCache.set(payload, pending);
  }
  return pending;
}

/**
 * Poster-frame cache shared by every bubble instance, keyed by the attachment
 * payload path. A hit lets a remounted bubble show the frame as a plain image:
 * no poster `<video>` is mounted and no capture runs again for a frame that
 * was already captured in this session.
 */
const posterFrameCache = new Map<string, string>();

/** The captured frame of `payload`, or `null` when it was never captured. */
export function cachedPosterFrame(payload: string): string | null {
  const cached = posterFrameCache.get(payload);
  if (cached === undefined) return null;
  // Re-inserting moves the entry to the young end of the Map order.
  posterFrameCache.delete(payload);
  posterFrameCache.set(payload, cached);
  return cached;
}

/** Remembers the captured frame of `payload`, evicting the oldest entries. */
export function cachePosterFrame(payload: string, dataUrl: string): void {
  posterFrameCache.delete(payload);
  posterFrameCache.set(payload, dataUrl);
  while (posterFrameCache.size > POSTER_FRAME_CACHE_LIMIT) {
    const oldest = posterFrameCache.keys().next();
    if (oldest.done === true) break;
    posterFrameCache.delete(oldest.value);
  }
}

/** Drops every cached poster frame (test seam: the cache is session state). */
export function clearPosterFrameCache(): void {
  posterFrameCache.clear();
}

/** Drops the tiered-capture cache (test seam: the cache is session state). */
export function clearPosterCaptureCache(): void {
  posterCaptureCache.clear();
}

export function formatSize(bytes: number): string {
  if (bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** `m:ss` clock label for the media rows. */
export function formatTime(totalSeconds: number): string {
  if (!Number.isFinite(totalSeconds) || totalSeconds <= 0) return '0:00';
  const total = Math.floor(totalSeconds);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}
