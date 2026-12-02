/**
 * Media attachments in bubbles (media capability): the pure logic behind
 * rendering and history recovery. One `AttachmentView` per logical
 * attachment, the wire-to-view conversion, the describe-copy pairing (an
 * oversized image registers original + flagged copy on the backend; the copy
 * is backend-internal and never renders as its own item), the history
 * pairing of `attachments_result` entries onto stored messages, the
 * lightbox deep link and the shared lightbox state.
 */
import type {
  AttachmentWire,
  RequestAttachmentSpec,
  StoredAttachment,
} from '../../transport/types';

/** Presentation kind, identical to the backend's `AttachmentKind`. */
export type AttachmentKind = 'image' | 'video' | 'audio' | 'file';

/** One renderable media entry of a chat message. */
export interface AttachmentView {
  /** Stable list key (payload + filename, minted on conversion). */
  id: string;
  kind: AttachmentKind;
  mimeType: string;
  filename: string;
  size: number;
  /** `file` (backend storage path) or `url`. */
  source: 'file' | 'url';
  /** Path-or-url the bytes load from (before the asset-URI conversion). */
  payload: string;
  caption?: string | null;
}

/** Backend image formats the vision path accepts (the describe-copy pool). */

let viewSeq = 0;

function mintViewId(prefix: string): string {
  viewSeq += 1;
  return `${prefix}-${viewSeq}`;
}

/**
 * Convert one wire attachment (live frame, background frame or history
 * entry) into a renderable view. Fields the wire omits fall back honestly:
 * an unknown mime renders as a file, a zero size renders without a size.
 */
export function attachmentViewFromWire(wire: AttachmentWire): AttachmentView {
  return {
    id: mintViewId('att'),
    kind: wire.kind,
    mimeType: wire.mimeType,
    filename: wire.filename,
    size: wire.size,
    source: wire.source,
    payload: wire.payload,
    caption: wire.caption ?? null,
  };
}

/**
 * The user-message views for a send: one per registered upload, the flagged
 * describe-copy entries dropped (they are backend-internal; the original
 * keeps preview/lightbox).
 */
export function viewsFromSpecs(specs: readonly RequestAttachmentSpec[]): AttachmentView[] {
  const views: AttachmentView[] = [];
  for (const spec of specs) {
    if (spec.describeCopy === true) continue;
    const mime = (spec.mimeType ?? '').split(';', 1)[0].trim().toLowerCase();
    const kind: AttachmentKind = mime.startsWith('image/')
      ? 'image'
      : mime.startsWith('audio/')
        ? 'audio'
        : mime.startsWith('video/')
          ? 'video'
          : 'file';
    views.push({
      id: mintViewId('att'),
      kind,
      mimeType: mime === '' ? 'application/octet-stream' : mime,
      filename: spec.filename ?? spec.path.split(/[\\/]/).pop() ?? spec.path,
      size: spec.size ?? 0,
      source: 'file',
      payload: spec.path,
      caption: null,
    });
  }
  return views;
}

/**
 * Keep ONE item per logical image: within one message's attachment set the
 * backend also persists the downscaled describe-copy of an oversized image
 * (same filename, smaller jpeg). The copy is backend-internal, so any
 * same-filename image group renders only its largest member. Live sends
 * never need this (the composer drops the copy before it becomes a view);
 * history recovery does.
 */
export function dropDescribeCopyTwins(views: readonly AttachmentView[]): AttachmentView[] {
  const groups = new Map<string, AttachmentView[]>();
  const position = new Map<AttachmentView, number>();
  views.forEach((view, index) => {
    position.set(view, index);
    if (view.kind !== 'image') return;
    const key = view.filename;
    const group = groups.get(key);
    if (group) group.push(view);
    else groups.set(key, [view]);
  });
  const keep = new Set<AttachmentView>(views);
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    // The internal copy is the smaller sibling; when sizes tie (a legitimate
    // duplicate pick) the later entry wins, matching the composer's dedup.
    let largest = group[0];
    for (const view of group) {
      if (view.size > largest.size || (view.size === largest.size && view !== largest)) {
        largest = view;
      }
    }
    for (const view of group) {
      if (view !== largest) keep.delete(view);
    }
  }
  return views.filter((view) => keep.has(view));
}

/** The identity key that makes a merge idempotent across recoveries. */
function attachmentKey(view: AttachmentView): string {
  return `${view.kind}:${view.filename}:${view.size}:${view.source}:${view.payload}`;
}

/**
 * Merge incoming views into an existing set without duplicates (a history
 * recovery re-run, or a live frame for media the message already carries).
 * Returns the existing array when nothing is new.
 */
export function mergeAttachmentViews(
  existing: AttachmentView[] | undefined,
  incoming: readonly AttachmentView[],
): AttachmentView[] | undefined {
  if (incoming.length === 0) return existing;
  const seen = new Set((existing ?? []).map(attachmentKey));
  const fresh = incoming.filter((view) => !seen.has(attachmentKey(view)));
  if (fresh.length === 0) return existing;
  return [...(existing ?? []), ...fresh];
}

/**
 * Pair `attachments_result` history entries onto stored messages. The wire
 * entry names the backend message (`messageId`, an integer) and its role;
 * the desktop's message ids are its own, so the pairing walks both lists
 * role-ordinal (the backend history and the local snapshot carry the same
 * per-role order). Entries beyond the snapshot's message count of a role
 * land on that role's last message, so recovered media stays visible even
 * when the two histories drift (superseded turns the desktop never kept).
 * Returns a message-id → views map with the describe-copy twins already
 * dropped per message.
 */
export function pairHistoryAttachments(
  messages: readonly { id: string; role: string }[],
  entries: readonly AttachmentWire[],
): Map<string, AttachmentView[]> {
  // Group by (role, messageId) in arrival order: one wire message's media
  // stays one bubble item set.
  const groups: { role: 'user' | 'assistant'; views: AttachmentView[] }[] = [];
  const byKey = new Map<string, { role: 'user' | 'assistant'; views: AttachmentView[] }>();
  for (const entry of entries) {
    const role = entry.role === 'user' ? ('user' as const) : ('assistant' as const);
    const key = `${role}:${entry.messageId ?? 'live'}`;
    let group = byKey.get(key);
    if (!group) {
      group = { role, views: [] };
      byKey.set(key, group);
      groups.push(group);
    }
    group.views.push(attachmentViewFromWire(entry));
  }
  const result = new Map<string, AttachmentView[]>();
  if (groups.length === 0) return result;
  const users = messages.filter((m) => m.role === 'user');
  const assistants = messages.filter((m) => m.role === 'assistant');
  const counters: Record<'user' | 'assistant', number> = { user: 0, assistant: 0 };
  for (const group of groups) {
    const pool = group.role === 'user' ? users : assistants;
    if (pool.length === 0) continue;
    const index = counters[group.role];
    counters[group.role] += 1;
    const target = pool[Math.min(index, pool.length - 1)];
    const views = dropDescribeCopyTwins(group.views);
    const merged = mergeAttachmentViews(result.get(target.id), views) ?? views;
    result.set(target.id, merged);
  }
  return result;
}

/**
 * The lightbox deep link of the approved mockup:
 * `#thread=<id>&lightbox=<image|video>` (the pane kind only; the app always
 * opens the open thread's most recent media of that kind).
 */
export function parseLightboxDeepLink(hash: string): 'image' | 'video' | null {
  const match = hash.match(/lightbox=(image|video)/);
  if (!match) return null;
  return match[1] === 'video' ? 'video' : 'image';
}

/** The `thread=<id>` companion of a lightbox deep link, when present. */
export function parseLightboxThread(hash: string): string | null {
  const match = hash.match(/thread=([^&]+)/);
  return match ? decodeURIComponent(match[1]) : null;
}

/**
 * The snapshot form of one media entry (the subset of the wire shape the
 * thread store round-trips verbatim in `StoredMessage.extra`).
 */
export function toStoredAttachment(view: AttachmentView): StoredAttachment {
  return {
    kind: view.kind,
    mimeType: view.mimeType,
    filename: view.filename,
    size: view.size,
    source: view.source,
    payload: view.payload,
    caption: view.caption ?? null,
  };
}

/** Rehydrate one stored entry into a renderable view (fresh id). */
export function attachmentViewFromStored(stored: StoredAttachment): AttachmentView {
  return {
    id: mintViewId('att'),
    kind: stored.kind,
    mimeType: stored.mimeType,
    filename: stored.filename,
    size: stored.size,
    source: stored.source,
    payload: stored.payload,
    caption: stored.caption ?? null,
  };
}

