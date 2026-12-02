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

/**
 * The pairing result for one message: history entries split by whether the
 * desktop already carries their logical attachment (the send-time view of a
 * user upload, or media a live frame delivered before the last save).
 */
export interface HistoryPairing {
  /**
   * Entry views whose (kind, filename, size) matches a view the message
   * already has: the same logical upload, only the backend's storage path
   * (and possibly the caption) is fresher. The merge refreshes the payload
   * instead of appending a second item.
   */
  matched: AttachmentView[];
  /** Entry views with no desktop-side counterpart; appended by the merge. */
  fresh: AttachmentView[];
}

/** The identity key that makes a live-frame merge idempotent across re-deliveries. */
function attachmentKey(view: AttachmentView): string {
  return `${view.kind}:${view.filename}:${view.size}:${view.source}:${view.payload}`;
}

/**
 * The logical identity of a user upload: the backend moves the staged file
 * at request validation (`os.replace` to a uuid name), so the payload is
 * NOT part of the identity across the send/recovery boundary. Two desktop
 * messages may legitimately carry the same logical key (the same file sent
 * twice), which is why the merge below claims one existing view per
 * incoming view instead of deduplicating globally.
 */
function logicalKey(view: AttachmentView): string {
  return `${view.kind}:${view.filename}:${view.size}`;
}

/**
 * Merge recovery views into a message's existing set. An incoming view whose
 * (kind, filename, size) matches an existing view claims it: the existing
 * item keeps its id and position and only adopts the backend's (live)
 * payload and caption, so the just-sent chip never renders twice and never
 * points at the consumed staged path. Unmatched incoming views append
 * (deduped by the full live-frame key). Returns the untouched existing array
 * when nothing changed.
 */
export function mergeRecoveredViews(
  existing: AttachmentView[] | undefined,
  incoming: readonly AttachmentView[],
): { views: AttachmentView[] | undefined; changed: boolean } {
  if (incoming.length === 0) return { views: existing, changed: false };
  const claimed = new Set<number>();
  const appended: AttachmentView[] = [];
  const appendedKeys = new Set<string>();
  const result = (existing ?? []).map((view) => ({ ...view }));
  let changed = false;
  for (const incomingView of incoming) {
    const index = result.findIndex(
      (view, i) =>
        !claimed.has(i) &&
        logicalKey(view) === logicalKey(incomingView) &&
        !appendedKeys.has(attachmentKey(view)),
    );
    if (index >= 0) {
      claimed.add(index);
      const current = result[index]!;
      const payload = incomingView.payload;
      const caption = incomingView.caption ?? current.caption ?? null;
      if (current.payload !== payload || current.caption !== caption) {
        result[index] = { ...current, payload, caption };
        changed = true;
      }
      continue;
    }
    // No desktop-side counterpart: a genuinely new item (agent media whose
    // live frame was lost, media from another client). Full-key dedup keeps
    // a recovery re-run from appending it twice.
    const key = attachmentKey(incomingView);
    if (!appendedKeys.has(key)) {
      appendedKeys.add(key);
      appended.push(incomingView);
      changed = true;
    }
  }
  if (!changed) return { views: existing, changed: false };
  return { views: appended.length > 0 ? [...result, ...appended] : result, changed: true };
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
 * entry names the backend message (`messageId`) and its role, but the
 * desktop's own ids are unrelated: the backend's `Message.id` is a
 * nanosecond creation timestamp (not a per-thread sequence), and the wire
 * carries only the messages that HAVE attachments, so an entry's absolute
 * position in the per-role history cannot be derived from the id. Placement
 * therefore works in two tiers:
 *
 * 1. Exact content match (position-free): an entry whose (kind, filename,
 *    size) matches a view the message already carries is the same logical
 *    upload (the send-time chip of a user upload, or media a live frame
 *    delivered). This is the exact path for every attachment the desktop
 *    itself sent or received, including after a restart.
 * 2. Timestamp-ordered walk for the leftovers: all groups sorted by the
 *    backend id (a creation timestamp, so group order is conversation
 *    order) walk the message list once; each unmatched group takes the
 *    LAST message of its role that still leaves room for the groups after
 *    it. A lone attachment therefore lands on the last message of its role
 *    (the common recent-media case, pinned by the sparse test), while a
 *    fully-populated history still interleaves user and assistant groups
 *    in id order. When nothing feasible remains, the group falls back to
 *    the last message of its role so recovered media stays visible even
 *    when the histories drift (superseded turns the desktop never kept).
 *
 * Returns a message-id → pairing map with the describe-copy twins already
 * dropped per wire message.
 */
export function pairHistoryAttachments(
  messages: readonly { id: string; role: string; attachments?: readonly AttachmentView[] | null }[],
  entries: readonly AttachmentWire[],
): Map<string, HistoryPairing> {
  // Group by (role, messageId) in arrival order: one wire message's media
  // stays one bubble item set (and one describe-copy group).
  interface Group {
    role: 'user' | 'assistant';
    messageId: number | null;
    views: AttachmentView[];
    matched: Map<string, AttachmentView[]>;
    leftovers: AttachmentView[];
  }
  const groups: Group[] = [];
  const byKey = new Map<string, Group>();
  for (const entry of entries) {
    const role = entry.role === 'user' ? ('user' as const) : ('assistant' as const);
    const key = `${role}:${entry.messageId ?? 'live'}`;
    let group = byKey.get(key);
    if (!group) {
      group = { role, messageId: entry.messageId ?? null, views: [], matched: new Map(), leftovers: [] };
      byKey.set(key, group);
      groups.push(group);
    }
    group.views.push(attachmentViewFromWire(entry));
  }
  const result = new Map<string, HistoryPairing>();
  if (groups.length === 0) return result;

  // One claimed slot per existing view, so two uploads of the same file (two
  // turns, or twice in one message) each pair with their own entry.
  const claimed = new Map<string, Set<number>>();

  function pairingOf(messageId: string): HistoryPairing {
    let pairing = result.get(messageId);
    if (!pairing) {
      pairing = { matched: [], fresh: [] };
      result.set(messageId, pairing);
    }
    return pairing;
  }

  /** First message of the role holding an unclaimed view of the same logical upload. */
  function contentMatch(role: 'user' | 'assistant', view: AttachmentView): string | null {
    for (const message of messages) {
      if (message.role !== role) continue;
      const views = message.attachments ?? [];
      const used = claimed.get(message.id) ?? new Set<number>();
      for (let i = 0; i < views.length; i++) {
        if (used.has(i)) continue;
        if (logicalKey(views[i]!) === logicalKey(view)) {
          used.add(i);
          claimed.set(message.id, used);
          return message.id;
        }
      }
    }
    return null;
  }

  // Tier 1: exact content matches, per view.
  for (const group of groups) {
    for (const view of dropDescribeCopyTwins(group.views)) {
      const target = contentMatch(group.role, view);
      if (target === null) group.leftovers.push(view);
      else {
        const bucket = group.matched.get(target) ?? [];
        bucket.push(view);
        group.matched.set(target, bucket);
      }
    }
  }

  // Tier 2: the leftovers walk the snapshot in backend-timestamp order.
  const ordered = [...groups].sort(
    (a, b) => (a.messageId ?? Number.POSITIVE_INFINITY) - (b.messageId ?? Number.POSITIVE_INFINITY),
  );
  const positionOf = new Map(messages.map((m, i) => [m.id, i]));
  const roleAfter = (pos: number, role: string): number =>
    messages.filter((m, i) => i > pos && m.role === role).length;
  let lastPos = -1;
  for (let g = 0; g < ordered.length; g++) {
    const group = ordered[g]!;
    if (group.matched.size > 0) {
      for (const [targetId, views] of group.matched) {
        for (const view of views) pairingOf(targetId).matched.push(view);
        lastPos = Math.max(lastPos, positionOf.get(targetId) ?? -1);
      }
    }
    if (group.leftovers.length === 0) continue;
    // Room each later group of a role still needs after this one.
    const remaining: Record<string, number> = { user: 0, assistant: 0 };
    for (let j = g + 1; j < ordered.length; j++) remaining[ordered[j]!.role] += 1;
    let pick = -1;
    let bestFeasible = -1;
    let lastCandidate = -1;
    for (let p = lastPos + 1; p < messages.length; p++) {
      if (messages[p]!.role !== group.role) continue;
      lastCandidate = p;
      let feasible = true;
      for (const role of ['user', 'assistant'] as const) {
        if (roleAfter(p, role) < remaining[role]) {
          feasible = false;
          break;
        }
      }
      if (feasible) bestFeasible = p;
    }
    // The latest slot that still leaves room for the later groups; when no
    // slot is feasible (drifted histories), the role's last candidate keeps
    // the media visible instead of dropping it.
    pick = bestFeasible >= 0 ? bestFeasible : lastCandidate;
    if (pick < 0) {
      for (let p = messages.length - 1; p >= 0; p--) {
        if (messages[p]!.role === group.role) {
          pick = p;
          break;
        }
      }
    }
    if (pick >= 0) {
      const target = messages[pick]!;
      pairingOf(target.id).fresh.push(...group.leftovers);
      lastPos = Math.max(lastPos, pick);
    }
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

