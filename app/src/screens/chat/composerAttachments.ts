/**
 * Composer chip list helpers: the pure operations the composer's upload
 * pipeline runs on its attachment chips (`ComposerAttachment[]`) plus the
 * plan of one native pick. No DOM, no transport, no reactive state of their
 * own: the composer keeps the `$state` array and passes it in, so every
 * helper here returns the value (or a fresh array) the caller assigns back.
 */
import type { UploadProgressEvent } from '../../transport/types';
import {
  MAX_ATTACHMENTS_PER_MESSAGE,
  basename,
  planPicks,
  wireEntryCount,
} from './attachments';
import type { ComposerAttachment } from './attachments';

/** Chip lookup: `$state` arrays must be read through the reactive proxy. */
export function findChip(
  attachments: readonly ComposerAttachment[],
  id: string,
): ComposerAttachment | undefined {
  return attachments.find((a) => a.id === id);
}

/** Patch one chip through a fresh array so the reactivity sees the write. */
export function updateChip(
  attachments: readonly ComposerAttachment[],
  id: string,
  patch: Partial<ComposerAttachment>,
): ComposerAttachment[] {
  return attachments.map((a) => (a.id === id ? { ...a, ...patch } : a));
}

/** New stable list key for a chip (UUID where the webview has one). */
export function newChipId(): string {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `att-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

/**
 * Fold one `upload://progress` event into the chips: the copying chip keyed
 * by the picked `sourcePath` gets the reported byte counts, every other chip
 * stays as it is. Determinate copy progress: the command streams the file in
 * chunks and emits `upload://progress`.
 */
export function applyUploadProgress(
  attachments: readonly ComposerAttachment[],
  event: UploadProgressEvent,
): ComposerAttachment[] {
  return attachments.map((a) =>
    a.state === 'copying' && a.sourcePath === event.sourcePath
      ? { ...a, progress: { copied: event.copied, total: event.total } }
      : a,
  );
}

/** What one native pick does to the draft: the accepted paths and the notice. */
export interface PickPlan {
  accepted: string[];
  notice: string | null;
}

/**
 * Plan one native pick against the current chips: the dedup + budget
 * admission (`planPicks`) bounded by the wire headroom the describe copies
 * already admitted leave behind, plus the visible notice for the rejected
 * paths. The composer stages `accepted` and shows `notice` when it is set.
 */
export function planComposerPick(
  paths: readonly string[],
  attachments: readonly ComposerAttachment[],
): PickPlan {
  // Chips take priority over describe copies in the shared wire budget:
  // the headroom left by already-admitted copies bounds the new chips,
  // so the eventual entry list never grows past the cap.
  const headroom = MAX_ATTACHMENTS_PER_MESSAGE - wireEntryCount(attachments);
  const plan = planPicks([...paths], attachments, headroom);
  let notice: string | null = null;
  if (plan.rejected.length > 0) {
    const first = plan.rejected[0];
    notice =
      plan.rejected.length === 1
        ? `${basename(first.path)}: ${first.reason}`
        : `${plan.rejected.length} files not attached: ${first.reason}`;
  }
  return { accepted: plan.accepted, notice };
}
