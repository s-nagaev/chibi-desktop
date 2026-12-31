import { transport } from '../../transport';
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
