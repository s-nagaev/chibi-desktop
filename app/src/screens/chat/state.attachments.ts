/**
 * The attachment registry: media frames (`backend://attachment`), the
 * per-thread park of background media and the `get_attachments` history
 * recovery.
 *
 * Stateless by design: the parks, the correlation map and the recovery
 * promise live on the `ChatState` host.
 */
import type { AttachmentEvent, AttachmentWire, ChibiTransport } from '../../transport/types';
import {
  attachmentViewFromWire,
  mergeAttachmentViews,
  mergeRecoveredViews,
  pairHistoryAttachments,
  type AttachmentView,
  type HistoryPairing,
} from './media';
import type { ChatStateHost } from './state.host';
import type { ChatMessage, PendingEntry } from './state.types';

/** Park cap per thread (frames a lost background message can strand). */
const BACKGROUND_ATTACHMENT_LIMIT = 50;

export class AttachmentRegistry {
  constructor(
    private readonly host: ChatStateHost,
    private readonly client: ChibiTransport,
  ) {}

  /** Merge views onto a message through a fresh array (reactivity rules). */
  attachViews(message: ChatMessage, views: readonly AttachmentView[]): void {
    const merged = mergeAttachmentViews(message.attachments, views);
    if (merged !== undefined && merged !== message.attachments) message.attachments = merged;
  }

  /**
   * One media frame (`backend://attachment`). Request-scoped frames route
   * like tool events (pending correlation, ack-race parking, late reattach
   * through the retained request correlation); background frames
   * (`request_id: null`, scheduled turns) park per thread until the thread's
   * background answer lands. Unroutable frames drop: the backend has already
   * persisted them, and `get_attachments` recovers them on the next open or
   * reconnect.
   */
  onAttachment(event: AttachmentEvent): void {
    // Another pane owns this thread: drop before the background park (a
    // parked frame there could never drain and would leak per thread).
    if (this.host.foreignFrame(event.threadId)) return;
    const view = attachmentViewFromWire(event);
    const threadId = event.threadId ?? null;
    if (event.requestId) {
      const found = this.host.turns.entry(event.requestId);
      if (found) {
        this.attachViews(found.message, [view]);
        return;
      }
      if (threadId !== null && this.applyLateAttachment(event.requestId, threadId, view)) {
        return;
      }
      if (threadId === null || threadId !== this.host.threadId) return;
      const stash = this.host.orphanAttachments.get(event.requestId) ?? [];
      stash.push(view);
      this.host.orphanAttachments.set(event.requestId, stash);
      return;
    }
    if (threadId === null) return;
    const park = this.host.backgroundAttachments.get(threadId) ?? [];
    park.push(view);
    while (park.length > BACKGROUND_ATTACHMENT_LIMIT) park.shift();
    this.host.backgroundAttachments.set(threadId, park);
  }

  /**
   * Correlate an attachment frame to its turn's message after the pending
   * entry is gone (terminal frame processed first, or the request
   * superseded). Background turns whose in-memory copy is already gone drop
   * the frame: the backend persisted the media and the regular
   * `get_attachments` recovery merges it on the next open.
   */
  applyLateAttachment(requestId: string, threadId: string, view: AttachmentView): boolean {
    const messageId = this.host.requestMessages.get(requestId);
    if (messageId === undefined) return false;
    const retained = this.host.liveTurns.get(threadId);
    const message =
      this.host.messages.find((m) => m.id === messageId) ??
      retained?.messages.find((m) => m.id === messageId);
    if (!message) return threadId === this.host.threadId;
    this.attachViews(message, [view]);
    // The turn may already be snapshotted (its terminal frame landed first):
    // persist the media instead of waiting for the next turn, or a chat
    // switch would rehydrate the message without it.
    if (threadId === this.host.threadId) {
      void this.host.save();
    } else if (retained) {
      void this.host.persistBackgroundTurn(threadId);
    }
    return true;
  }

  /** Drain a thread's parked background media onto a message. */
  drainBackgroundAttachments(threadId: string, message: ChatMessage): void {
    const parked = this.host.backgroundAttachments.get(threadId);
    if (!parked || parked.length === 0) return;
    this.host.backgroundAttachments.delete(threadId);
    this.attachViews(message, parked);
  }

  /**
   * History recovery (plan decision 11, the single recovery path): fetch the
   * thread's persisted attachments and merge them into the open thread's
   * messages, then snapshot. Best effort on every failure: a missing
   * capability, a failed command or a backend without history leaves the
   * messages untouched. Open thread only: background threads recover on
   * open. The run is tracked on `recoverySettled`, so callers that need the
   * merged media (the lightbox deep link) can await it.
   */
  async recoverAttachments(threadId: string = this.host.threadId): Promise<void> {
    const run = this.runRecovery(threadId);
    this.host.recoverySettled = run;
    await run;
  }

  async runRecovery(threadId: string): Promise<void> {
    if (!this.host.mediaEnabled || threadId === '' || threadId !== this.host.threadId) return;
    let entries: AttachmentWire[];
    try {
      entries = await this.client.invoke('get_attachments', { threadId });
    } catch {
      return;
    }
    // The staleness check ran before the await: a thread switch during the
    // history round trip leaves `this.host.messages` holding the newly open
    // thread's conversation, and pairing the fetched media into it (plus the
    // snapshot save that follows) would land the original thread's
    // attachments in the other thread's snapshot. Discard: recovery is
    // open-thread-only (see `recoverAttachments`), so the original thread
    // re-runs the merge on its next open or reconnect.
    if (this.host.threadId !== threadId) return;
    if (entries.length === 0) return;
    // A still-streaming assistant message has no backend counterpart yet;
    // pairing walks only the settled ones.
    const settled = this.host.messages.filter((m) => !m.streaming);
    const pairing = pairHistoryAttachments(settled, entries);
    let changed = false;
    for (const [messageId, views] of pairing) {
      const message = this.host.messages.find((m) => m.id === messageId);
      if (!message) continue;
      if (this.applyRecoveredPairing(message, views)) changed = true;
    }
    if (changed) void this.host.save();
  }

  /**
   * Apply one message's recovery pairing: matched entries refresh the
   * payload of the view they belong to (the backend moved the staged file to
   * its uuid storage name), fresh entries append. Returns true when the
   * message changed and needs a snapshot.
   */
  applyRecoveredPairing(message: ChatMessage, pairing: HistoryPairing): boolean {
    let changed = false;
    if (pairing.matched.length > 0) {
      const merged = mergeRecoveredViews(message.attachments, pairing.matched);
      if (merged.changed && merged.views !== undefined) {
        message.attachments = merged.views;
        changed = true;
      }
    }
    if (pairing.fresh.length > 0) {
      const before = message.attachments;
      this.attachViews(message, pairing.fresh);
      changed ||= message.attachments !== before;
    }
    return changed;
  }

  /**
   * Refresh the just-settled turn's user chips from history (one
   * capability-gated command): the backend consumed the staged upload paths
   * at request validation (`os.replace` to its uuid storage name), so the
   * send-time views point at a file that no longer exists. The recovery
   * merge matches the entries on kind + filename + size and adopts the
   * backend path, which also keeps a later recovery from rendering the same
   * upload twice. Best effort: a failed refresh leaves the chips to the next
   * recovery (open, reconnect), which converges on the same merge.
   */
  refreshSettledTurnAttachments(entry: PendingEntry): void {
    const index = this.host.messages.findIndex((m) => m.id === entry.messageId);
    const user = index > 0 ? this.host.messages[index - 1] : undefined;
    if (user === undefined || user.role !== 'user' || (user.attachments?.length ?? 0) === 0) return;
    void this.recoverAttachments(entry.threadId);
  }
}
