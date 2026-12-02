/**
 * Composer upload pipeline (media capability): the pure logic behind the
 * composer's attachment chips — MIME/kind classification, the shared size
 * caps, pick planning (dedup + per-message cap), request-metadata building
 * and the downscaled describe-copy the backend's vision path consumes for
 * oversized images.
 *
 * The caps are the frontend mirror of the backend's attachment storage
 * (`chibi/storage/attachments.py`) and vision reference cap
 * (`chibi/services/providers/tools/media.py`); they live here once and the
 * UI reads them — no hardcoded sizes anywhere else. The backend re-validates
 * everything on receipt: these checks only shape the UX.
 */
import type { RequestAttachmentSpec } from '../../transport/types';

/** Presentation kind, identical to the backend's `AttachmentKind`. */
export type AttachmentKind = 'image' | 'audio' | 'video' | 'file';

/** At most 20 uploads ride one message (backend `MAX_ATTACHMENTS_PER_MESSAGE`). */
export const MAX_ATTACHMENTS_PER_MESSAGE = 20;

/** Per-kind size caps in bytes (backend `MAX_ATTACHMENT_BYTES`). */
export const ATTACHMENT_CAPS_BYTES: Record<AttachmentKind, number> = {
  image: 20 * 1024 * 1024,
  audio: 25 * 1024 * 1024,
  video: 200 * 1024 * 1024,
  file: 50 * 1024 * 1024,
};

/**
 * Vision reference cap (backend `MAX_REFERENCE_IMAGE_BYTES`): images at or
 * under it reach the vision provider as-is; anything larger also gets a
 * downscaled describe-copy written next to it.
 */
export const MAX_REFERENCE_IMAGE_BYTES = 10 * 1024 * 1024;

/** The describe-copy is always rendered to this vision-eligible format. */
export const DESCRIBE_COPY_MIME_TYPE = 'image/jpeg';

/** Image formats the backend's vision providers accept (`ALLOWED_REFERENCE_MIME_TYPES`). */
export const VISION_ELIGIBLE_IMAGE_MIME_TYPES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
]);

/** Backend `IMAGE_MIME_TYPES` (the image attachment allowlist). */
export const IMAGE_MIME_TYPES: ReadonlySet<string> = new Set([
  'image/avif',
  'image/bmp',
  'image/gif',
  'image/jpeg',
  'image/png',
  'image/tiff',
  'image/webp',
]);

/** Backend `AUDIO_MIME_TYPES` (the audio attachment allowlist). */
export const AUDIO_MIME_TYPES: ReadonlySet<string> = new Set([
  'audio/aac',
  'audio/flac',
  'audio/mp4',
  'audio/mpeg',
  'audio/ogg',
  'audio/wav',
  'audio/webm',
  'audio/x-m4a',
  'audio/x-wav',
]);

/** Backend `VIDEO_MIME_TYPES` (the video attachment allowlist). */
export const VIDEO_MIME_TYPES: ReadonlySet<string> = new Set([
  'video/mp4',
  'video/ogg',
  'video/quicktime',
  'video/webm',
  'video/x-matroska',
]);

export const UNKNOWN_MIME_TYPE = 'application/octet-stream';

/** Extension → MIME map for the formats the backend allowlists name. */
const EXTENSION_MIME_TYPES: Readonly<Record<string, string>> = {
  avif: 'image/avif',
  bmp: 'image/bmp',
  gif: 'image/gif',
  jpeg: 'image/jpeg',
  jpg: 'image/jpeg',
  png: 'image/png',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  webp: 'image/webp',
  aac: 'audio/aac',
  flac: 'audio/flac',
  m4a: 'audio/x-m4a',
  mp3: 'audio/mpeg',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  ogv: 'video/ogg',
  mkv: 'video/x-matroska',
  wav: 'audio/wav',
  webm: 'audio/webm',
};

/** Guess a bare MIME type from a filename's extension (backend `guess_mime_type`). */
export function guessMimeTypeFromName(filename: string): string {
  const dot = filename.lastIndexOf('.');
  if (dot === -1 || dot === filename.length - 1) return UNKNOWN_MIME_TYPE;
  const ext = filename.slice(dot + 1).toLowerCase();
  return EXTENSION_MIME_TYPES[ext] ?? UNKNOWN_MIME_TYPE;
}

/** Derive the attachment kind from a MIME type (backend `kind_from_mime`). */
export function kindFromMimeType(mimeType: string): AttachmentKind {
  const mime = normalizeMimeType(mimeType);
  if (IMAGE_MIME_TYPES.has(mime)) return 'image';
  if (AUDIO_MIME_TYPES.has(mime)) return 'audio';
  if (VIDEO_MIME_TYPES.has(mime)) return 'video';
  return 'file';
}

/** Lowercase a MIME type and drop parameters (backend `normalize_mime_type`). */
export function normalizeMimeType(mimeType: string): string {
  return mimeType.split(';', 1)[0].trim().toLowerCase();
}

/** Human-readable byte size for a chip line ("340 KB", "3.1 MB"). */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** The over-cap error message for a kind + size, or null when it fits. */
export function capErrorFor(kind: AttachmentKind, size: number): string | null {
  const cap = ATTACHMENT_CAPS_BYTES[kind];
  if (size <= cap) return null;
  return `exceeds the ${formatBytes(cap)} ${kind} limit`;
}

/**
 * One composer attachment chip (the upload draft of the message being
 * written). Lifecycle: `copying` (the `stage_upload` copy is in flight) →
 * `ready` (staged, size known) or `error` (cap rejection or copy failure,
 * retryable).
 */
export interface ComposerAttachment {
  /** Stable list key for the `#each` block and the update lookups. */
  id: string;
  /** The user's picked file (native path); the dedup and retry key. */
  sourcePath: string;
  /** Original filename, display + request metadata. */
  filename: string;
  kind: AttachmentKind;
  mimeType?: string;
  state: 'copying' | 'ready' | 'error';
  /** The staged copy inside the backend uploads dir; set when ready. */
  staged?: { path: string; size: number };
  /** Downscaled ≤10 MB jpeg describe-copy of an oversized image. */
  describeCopy?: { path: string; size: number } | null;
  /** Asset URI of the staged copy, for image chip thumbnails. */
  previewUrl?: string | null;
  /** Determinate copy progress (`upload://progress`), copying chips only. */
  progress?: { copied: number; total: number };
  /** Failure reason (cap message or command error), error chips only. */
  error?: string;
}

/** Basename of a picked path (all platforms; Windows separators included). */
export function basename(path: string): string {
  const normalized = path.replace(/\\/g, '/');
  const idx = normalized.lastIndexOf('/');
  return idx === -1 ? normalized : normalized.slice(idx + 1);
}

/**
 * How many entries a draft contributes to the `Request.attachments` wire
 * list: one per live chip (every non-error chip holds its slot from the
 * moment it starts copying — a later pick is admitted against the slots the
 * in-flight chips already reserved), plus one more for every describe-copy
 * already produced. The backend validates the raw list length against its
 * own `MAX_ATTACHMENTS_PER_MESSAGE` (the chips and the synthetic copies
 * share the same budget), so the composer counts entries, not chips.
 */
export function wireEntryCount(
  entries: readonly Pick<ComposerAttachment, 'state' | 'staged' | 'describeCopy'>[],
): number {
  let count = 0;
  for (const entry of entries) {
    if (entry.state === 'error') continue;
    count += 1;
    if (entry.state === 'ready' && entry.describeCopy) count += 1;
  }
  return count;
}

/**
 * Whether one more describe-copy entry still fits the per-message wire
 * budget: `wireEntryCount` (live chips included) plus the saves already
 * committed to in flight (they land after the copy is written) must stay at
 * or under the cap. Describe copies are the lowest-priority consumers: when
 * the live chips fill the budget, no copy is admitted (the image attaches
 * without vision) — a chip the user sees is never dropped to make room.
 */
export function canAddDescribeCopy(wireEntries: number, pendingSaves: number): boolean {
  return wireEntries + pendingSaves + 1 <= MAX_ATTACHMENTS_PER_MESSAGE;
}

/** Integer percent of a copying chip's progress (0 when nothing reported yet). */
export function uploadPercent(progress: { copied: number; total: number } | undefined): number {
  if (!progress || progress.total <= 0) return 0;
  return Math.min(100, Math.floor((progress.copied / progress.total) * 100));
}

/** The copying chip's progress line (mockup conv-t6: `62% · 3.1 of 5.0 MB`). */
export function progressLabel(progress: { copied: number; total: number }): string {
  const percent = uploadPercent(progress);
  const copied = formatBytes(progress.copied);
  const total = formatBytes(progress.total);
  const unitOf = (formatted: string) => formatted.split(' ')[1] ?? '';
  return unitOf(copied) === unitOf(total)
    ? `${percent}% · ${copied.split(' ')[0]} of ${total}`
    : `${percent}% · ${copied} of ${total}`;
}

/**
 * Decide which picked paths become new chips: a path already staged for this
 * draft is deduplicated (never copied or sent twice), and two bounds share
 * one rejection reason — the per-message chip cap, and the wire headroom
 * left by the describe copies already admitted (each live chip holds a wire
 * slot, so a pick that would push the eventual entry list past the cap is
 * refused up front instead of being dropped at send time). Returns the
 * accepted paths plus the rejections with their human reasons (the composer
 * surfaces them as a visible notice — they are rare: the picker allows
 * multi-select beyond the budget).
 */
export function planPicks(
  paths: string[],
  existing: readonly { sourcePath: string }[],
  wireHeadroom: number = MAX_ATTACHMENTS_PER_MESSAGE,
): { accepted: string[]; rejected: { path: string; reason: string }[] } {
  const staged = new Set(existing.map((entry) => entry.sourcePath));
  const accepted: string[] = [];
  const rejected: { path: string; reason: string }[] = [];
  const room = Math.min(MAX_ATTACHMENTS_PER_MESSAGE - existing.length, wireHeadroom);
  for (const path of paths) {
    if (staged.has(path)) {
      rejected.push({ path, reason: 'already attached' });
      continue;
    }
    if (accepted.length >= room) {
      rejected.push({
        path,
        reason: `at most ${MAX_ATTACHMENTS_PER_MESSAGE} attachments per message`,
      });
      continue;
    }
    staged.add(path);
    accepted.push(path);
  }
  return { accepted, rejected };
}


/**
 * True when the backend's vision path cannot read the staged image directly
 * and needs the downscaled describe-copy: only the vision-eligible formats
 * (png/jpeg/webp) larger than the reference cap qualify — other image
 * formats attach as plain files without vision either way, and the copy
 * would be dead weight.
 */
export function needsDescribeCopy(mimeType: string | undefined, size: number): boolean {
  if (mimeType === undefined) return false;
  const mime = normalizeMimeType(mimeType);
  return VISION_ELIGIBLE_IMAGE_MIME_TYPES.has(mime) && size > MAX_REFERENCE_IMAGE_BYTES;
}

/**
 * The `Request.attachments` payload for a send: one entry per ready chip,
 * deduplicated by staged path (a file already registered for this message is
 * never re-sent), plus the flagged describe-copy entry of every oversized
 * image so the backend's vision path consumes the copy while the original
 * keeps preview/lightbox. `null` when nothing is ready. Throws when the
 * draft would exceed the per-message wire budget — the admission checks
 * above make that unreachable, so a hit means a broken invariant and the
 * composer surfaces the error instead of silently dropping chips.
 */
export function buildRequestAttachments(
  entries: readonly ComposerAttachment[],
): RequestAttachmentSpec[] | null {
  const seen = new Set<string>();
  const specs: RequestAttachmentSpec[] = [];
  for (const entry of entries) {
    if (entry.state !== 'ready' || !entry.staged) continue;
    if (seen.has(entry.staged.path)) continue;
    seen.add(entry.staged.path);
    specs.push({
      path: entry.staged.path,
      filename: entry.filename,
      mimeType: entry.mimeType ?? null,
      size: entry.staged.size,
    });
    if (entry.describeCopy && !seen.has(entry.describeCopy.path)) {
      seen.add(entry.describeCopy.path);
      specs.push({
        path: entry.describeCopy.path,
        filename: entry.filename,
        mimeType: DESCRIBE_COPY_MIME_TYPE,
        size: entry.describeCopy.size,
        describeCopy: true,
      });
    }
  }
  // The budget keeps every producer (picks, copies, retries) at or under
  // the cap, so an over-budget list means a broken invariant, not a trim:
  // the composer surfaces the error instead of shipping a shorter list than
  // the chips on screen.
  if (specs.length > MAX_ATTACHMENTS_PER_MESSAGE) {
    throw new Error(
      `attachment draft exceeds the ${MAX_ATTACHMENTS_PER_MESSAGE}-entry per-message wire budget`,
    );
  }
  return specs.length > 0 ? specs : null;
}


/** Read a Blob as the base64 payload `save_describe_copy` expects. */
export async function blobToBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/** Minimal canvas surface `renderDescribeCopy` needs (injection seam). */
export interface DescribeCopySurface {
  width: number;
  height: number;
  drawImage(source: DescribeCopyImage, width: number, height: number): void;
  toBlob(quality: number): Promise<Blob>;
}

/** Minimal image surface (an `ImageBitmap` satisfies it). */
export interface DescribeCopyImage {
  width: number;
  height: number;
}

/** Encoding ladder of `renderDescribeCopy`: quality first, then dimensions. */
const DESCRIBE_COPY_LADDER: ReadonlyArray<{ scale: number; quality: number }> = [
  { scale: 1, quality: 0.85 },
  { scale: 1, quality: 0.6 },
  { scale: 0.75, quality: 0.7 },
  { scale: 0.5, quality: 0.7 },
  { scale: 0.33, quality: 0.6 },
];

/**
 * Render the downscaled jpeg describe-copy of one image: the ladder encodes
 * at decreasing quality, then decreasing dimensions, until the blob fits the
 * reference cap. Returns null when even the smallest rung does not fit (the
 * composer then degrades silently: the image attaches without vision, never
 * drops).
 */
export async function renderDescribeCopy(
  image: DescribeCopyImage,
  maxBytes: number,
  createSurface: (width: number, height: number) => DescribeCopySurface,
): Promise<Blob | null> {
  let smallest: Blob | null = null;
  for (const rung of DESCRIBE_COPY_LADDER) {
    const width = Math.max(1, Math.round(image.width * rung.scale));
    const height = Math.max(1, Math.round(image.height * rung.scale));
    const surface = createSurface(width, height);
    surface.drawImage(image, width, height);
    const blob = await surface.toBlob(rung.quality);
    if (smallest === null || blob.size < smallest.size) smallest = blob;
    if (blob.size <= maxBytes) return blob;
  }
  return smallest !== null && smallest.size <= maxBytes ? smallest : null;
}

/**
 * Webview default of the surface seam: an `OffscreenCanvas` (available in the
 * Tauri webview) that `drawImage` blits the loaded image onto and that
 * encodes to jpeg.
 */
export function createOffscreenSurface(
  width: number,
  height: number,
): DescribeCopySurface {
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('OffscreenCanvas 2d context unavailable');
  return {
    width,
    height,
    drawImage(image: DescribeCopyImage, drawWidth: number, drawHeight: number): void {
      ctx.drawImage(image as CanvasImageSource, 0, 0, drawWidth, drawHeight);
    },
    async toBlob(quality: number): Promise<Blob> {
      return canvas.convertToBlob({ type: DESCRIBE_COPY_MIME_TYPE, quality });
    },
  };
}

/** Load the staged image bytes (via its asset URI) as an `ImageBitmap`. */
export async function loadBitmap(assetUri: string): Promise<ImageBitmap> {
  const response = await fetch(assetUri);
  if (!response.ok) throw new Error(`image fetch failed: ${response.status}`);
  return createImageBitmap(await response.blob());
}
