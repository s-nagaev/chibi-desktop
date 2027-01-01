/**
 * The ChatScreen-facing public API surface: thread lifecycle, model catalog,
 * prompt dispatch, renames, groups and the fork flow.
 *
 * Stateless by design: the coordinator owns the state graph, and every public
 * method name stays on `ChatState` as a thin delegator into this class.
 */
import { errors } from '../../stores/errors.svelte';
import { threads } from '../../stores/threads.svelte';
import {
  EVENT_CONNECTION,
  EVENT_ERROR,
  EVENT_RESULT,
  asCmdError,
  type ReadyInfo,
  type RequestAttachmentSpec,
  type StoredAttachment,
  type StoredThread,
} from '../../transport/types';
import { attachmentViewFromStored, viewsFromSpecs } from './media';
import type { ChatStateHost } from './state.host';
import type { ChibiTransport } from '../../transport/types';
import { newId } from './state.ids';

/**
 * Client-side bound for the fork outcome wait (the frontend mirror of the
 * bridge's per-request deadlines, e.g. `MODELS_ANSWER_TIMEOUT`): a backend
 * that accepts `fork_thread` and never answers must release `forking` and
 * surface an error instead of disabling Fork for the rest of the session.
 */
const FORK_OUTCOME_TIMEOUT_MS = 30_000;
const FORK_TIMEOUT_MESSAGE =
  'The fork did not finish in time; the backend may still be working. Try again shortly.';

export class ChatApi {
  constructor(
    private readonly host: ChatStateHost,
    private readonly client: ChibiTransport,
  ) {}

  /**
   * Startup open (ChatScreen's mount, once per launch): load the most
   * recently updated thread instead of the blank new-chat state. Best
   * effort: an empty list, a failed refresh or a failed load all leave the
   * blank new chat. The blank state is re-checked after the refresh await,
   * so a prompt the user already sent before the list settles is never
   * clobbered.
   */
  async openMostRecentThread(): Promise<void> {
    if (this.host.threadId !== '' || this.host.messages.length > 0) return;
    try {
      await threads.refresh();
    } catch {
      return;
    }
    if (this.host.threadId !== '' || this.host.messages.length > 0) return;
    const newest = threads.list[0];
    if (!newest) return;
    try {
      await this.host.openThread(newest.id);
    } catch {
      // A broken snapshot stays blank rather than taking down the startup.
    }
  }

  /** Local `/clear`: abandon the conversation, the next turn starts fresh. */
  clearConversation(): void {
    this.host.newThread();
  }

  /**
   * Load the model catalog. Capability-gated (T4): the backend only answers a
   * `models` frame when its ready handshake advertised `capabilities.models`,
   * so an unadvertised backend is never asked, and the selector stays empty
   * instead. Best effort, and failure-tolerant: a transient failure (a busy
   * backend, a timeout, a backend error frame) keeps the previous non-empty
   * catalog usable instead of wiping it, so the picker never goes empty on a
   * hiccup. The list is cleared only when the ready info explicitly reports
   * the capability as unadvertised.
   */
  async refreshModels(): Promise<void> {
    if (this.host.modelsFetching) return;
    this.host.modelsFetching = true;
    try {
      const ready: ReadyInfo | null = await this.client.invoke('get_ready_info');
      this.host.applyCapabilities(ready);
      if (ready === null) {
        // No handshake info right now (not connected yet, mid-reconnect):
        // a transient state, keep the previous catalog instead of wiping it.
        this.host.modelsLoaded = true;
        return;
      }
      if (ready.models !== true) {
        // The ready info explicitly reports the capability as unadvertised:
        // this is the only case that clears the catalog.
        this.host.models = [];
        this.host.modelsLoaded = true;
        return;
      }
      const catalog = await this.client.invoke('list_models', {
        threadId: this.host.threadId === '' ? null : this.host.threadId,
      });
      this.host.models = catalog.models;
      this.host.defaultModel = catalog.default ?? null;
      this.preselectDefault();
      this.host.modelsLoaded = true;
    } catch {
      // Transient failure: keep the previous non-empty list. An empty start
      // still settles as loaded (the selector then reads unsupported).
      this.host.modelsLoaded = true;
    } finally {
      this.host.modelsFetching = false;
    }
  }

  /**
   * New-chat preselect (roadmap item 4): a blank chat with no user choice
   * adopts the account default the `models_result` frame reported. A manual
   * pick, an existing thread's stored model (consumed in `openThread`) or a
   * `default: null` catalog all keep the old no-selection behavior: the
   * backend then runs its own default, exactly as before.
   */
  preselectDefault(): void {
    if (this.host.defaultApplied || this.host.model !== undefined) return;
    if (this.host.messages.length > 0 || this.host.defaultModel === null) return;
    this.host.model = this.host.defaultModel.model;
    this.host.defaultApplied = true;
  }

  /**
   * Mint the implicit thread id before the first send without sending: the
   * composer's upload staging needs the stable uuid (the backend uploads dir
   * is keyed by its wire hash) the moment a file is picked, not when the
   * prompt finally goes out. Keeps a model picked before the mint.
   */
  ensureThreadId(): string {
    this.host.events.newThreadIfNeeded();
    return this.host.threadId;
  }

  /**
   * Submit one turn: the prompt (possibly empty when the turn carries
   * attachments (the backend accepts an attachment-only request) plus the
   * optional staged-upload registrations. Resolves true when the request was
   * accepted (the ack arrived), false when the submit failed. The caller
   * keeps the draft (chips, text) so the send can be retried.
   */
  async sendUserMessage(
    prompt: string,
    attachments?: RequestAttachmentSpec[] | null,
  ): Promise<boolean> {
    const text = prompt.trim();
    if (text.length === 0 && (attachments === undefined || attachments === null || attachments.length === 0)) {
      return false;
    }
    this.host.events.newThreadIfNeeded();

    // Captured before the awaits (the same pinning as `rename`): a thread
    // switch while the snapshot save or the dispatch round trip is in flight
    // must not retarget the prompt to the newly open thread. The model rides
    // the capture too: `openThread` restores the incoming thread's stored
    // model, and dispatching the original thread's turn with it would run
    // the wrong selection.
    const id = this.host.threadId;
    const model = this.host.model ?? null;

    this.host.messages.push(
      {
        id: newId(),
        role: 'user',
        content: text,
        createdAt: Date.now(),
        streaming: false,
        lost: false,
        // The staged uploads render as the bubble's chips (the describe-copy
        // entries are backend-internal and dropped by the view conversion).
        attachments: viewsFromSpecs(attachments ?? []),
      },
      {
        id: newId(),
        role: 'assistant',
        content: '',
        createdAt: Date.now(),
        streaming: true,
        lost: false,
      },
    );
    // Keep the reactive proxy, not the raw literal: mutations must land on
    // the proxied instance the UI reads.
    const assistantRef = this.host.messages[this.host.messages.length - 1];
    // Keep the turn's own array reference: if the user switches away while
    // the save is in flight, the open view is rehydrated and these bubbles
    // leave `this.host.messages`; the stale branch below stashes this array as
    // the thread's live turn so the turn still renders on switch-back.
    const turnMessages = this.host.messages;
    this.host.lostCount = 0;
    this.host.lostPrompt = null;
    // A new send supersedes this thread's earlier in-flight requests; other
    // threads' live turns are untouched.
    this.host.turns.dropThreadRequests(id);
    this.host.inFlight = true;
    await this.host.events.save();

    let ack: { requestId: string };
    try {
      ack = await this.client.invoke('send_request', {
        prompt: text,
        threadId: id,
        // No selection keeps the backend default (the frame omits the field).
        model,
        attachments: attachments ?? null,
      });
    } catch (err) {
      assistantRef.streaming = false;
      const cmdError = asCmdError(err);
      assistantRef.error = cmdError ?? { code: 'send_failed', message: String(err) };
      if (this.host.threadId !== id) {
        // The dispatch failed and the user has already moved on: park the
        // failed turn on its own thread (the stash survives via needsPersist)
        // instead of snapshotting the newly open one.
        this.host.liveTurns.set(id, { messages: turnMessages, needsPersist: true });
        this.host.events.markBackgroundStreaming(id, false);
        this.host.events.syncInFlight();
        return false;
      }
      this.host.inFlight = false;
      await this.host.events.save();
      return false;
    }

    assistantRef.requestId = ack.requestId;
    this.host.pending.set(ack.requestId, {
      requestId: ack.requestId,
      messageId: assistantRef.id,
      prompt: text,
      threadId: id,
    });
    this.host.events.trackRequestMessage(ack.requestId, assistantRef.id);
    // Deltas that arrived before the ack resolve.
    const early = this.host.orphanDeltas.get(ack.requestId);
    if (early) {
      assistantRef.content += early.join('');
      this.host.orphanDeltas.delete(ack.requestId);
    }
    // Tool events that raced the ack replay in arrival order.
    const earlyTools = this.host.orphanToolEvents.get(ack.requestId);
    if (earlyTools) {
      for (const event of earlyTools) this.host.events.applyToolEvent(assistantRef, event);
      this.host.orphanToolEvents.delete(ack.requestId);
    }
    // Attachment frames that raced the ack replay in arrival order.
    const earlyAttachments = this.host.orphanAttachments.get(ack.requestId);
    if (earlyAttachments) {
      this.host.attachments.attachViews(assistantRef, earlyAttachments);
      this.host.orphanAttachments.delete(ack.requestId);
    }
    if (this.host.threadId !== id) {
      // The user switched while the save or the dispatch round trip was in
      // flight: the prompt still belongs to the thread it was typed into,
      // and the ack targets it. Park the turn on that thread's live-turn
      // stash (the same background flow a mid-stream switch takes): deltas
      // resolve through the retained messages, the terminal frame persists
      // via `persistBackgroundTurn`, and the sidebar flags the working row.
      this.host.liveTurns.set(id, { messages: turnMessages, needsPersist: false });
      this.host.events.markBackgroundStreaming(id, assistantRef.streaming);
      this.host.events.syncInFlight();
    }
    return true;
  }

  /** `esc to interrupt`: targeted cancel of the newest in-flight request of the open thread. */
  async cancel(): Promise<void> {
    const entries = [...this.host.pending.values()].filter((e) => e.threadId === this.host.threadId);
    const last = entries[entries.length - 1];
    if (!last) return;
    try {
      await this.client.invoke('cancel_request', { requestId: last.requestId });
    } catch {
      // Cancel is advisory; the terminal frame (or lost-marking) decides.
    }
  }

  /** §9.2 re-submit offer: re-send the last lost prompt as a new request. */
  resubmit(): Promise<boolean> {
    const prompt = this.host.lostPrompt;
    if (prompt === null) return Promise.resolve(false);
    this.host.lostPrompt = null;
    this.host.lostCount = 0;
    return this.sendUserMessage(prompt);
  }

  /**
   * Append one local user-role message to the open thread and snapshot it, with
   * no backend turn (the collection "forward into an agent thread" path inserts
   * the forwarded text as a user message the user can then send or keep).
   * Stored attachments ride along when given (the forward-out path stages the
   * files into this thread's uploads dir first). The background-thread twin
   * lives on the threads store (`appendUserMessage`).
   */
  async appendLocalUserMessage(content: string, attachments?: StoredAttachment[]): Promise<void> {
    if (this.host.threadId === '') return;
    this.host.messages.push({
      id: newId(),
      role: 'user',
      content,
      createdAt: Date.now(),
      streaming: false,
      lost: false,
      attachments: attachments?.length ? attachments.map(attachmentViewFromStored) : undefined,
    });
    await this.host.events.save();
  }

  /**
   * User-initiated rename of the open thread (sidebar context menu): set the
   * override, patch the sidebar entry in place and persist via the regular
   * snapshot. The name is also pushed to the backend (fire-and-forget,
   * best-effort): the first request of a session echoes the backend's stored
   * name, so a rename that only lands locally would be reverted by it.
   * Accepted for v1: a later agent-side `backend://thread_renamed` for the
   * same open thread still overrides this user rename.
   */
  async rename(newTitle: string): Promise<void> {
    const title = newTitle.trim();
    if (title === '' || this.host.threadId === '') return;
    // Captured before the await: a thread switch while the save is in
    // flight must not retarget the backend rename to the newly open thread.
    const id = this.host.threadId;
    this.host.titleOverride = title;
    threads.applyRename(id, title);
    await this.host.events.save();
    void threads.persistBackendRename(id, title);
  }

  /**
   * User-initiated "Move to group" for the open thread (sidebar context
   * menu): set the override, patch the sidebar entry in place and persist
   * via the regular snapshot. `null` clears the group. Background threads
   * go through `threads.setGroup` instead (ThreadSidebar).
   */
  async moveToGroup(group: string | null): Promise<void> {
    if (this.host.threadId === '') return;
    const name = group?.trim() ?? '';
    this.host.groupOverride = name === '' ? null : name;
    threads.applyGroup(this.host.threadId, this.host.groupOverride);
    await this.host.events.save();
  }

  /**
   * Keep the open thread's group override in step with a sidebar group rename
   * (roadmap item 9 follow-up): when the open thread sat in the renamed group,
   * its override follows the new name, so the next regular snapshot save does
   * not restore the old one. A name comparison is case-insensitive, the same
   * identity the sidebar groups by.
   */
  applyGroupRename(from: string, to: string): void {
    const current = this.host.groupOverride;
    if (current === null || current.toLowerCase() !== from.trim().toLowerCase()) return;
    this.host.groupOverride = to.trim();
  }

  /**
   * Drop the open thread's group override when its group is deleted (roadmap
   * item 9 follow-up): the thread becomes ungrouped, so the next snapshot save
   * persists it without a group instead of resurrecting the deleted name.
   */
  clearGroup(name: string): void {
    const current = this.host.groupOverride;
    if (current === null || current.toLowerCase() !== name.trim().toLowerCase()) return;
    this.host.groupOverride = null;
  }

  /**
   * Sidebar `Fork` (roadmap item 5): clone the source thread's backend
   * history into a fresh thread via `fork_thread` (the backend's
   * `/new_thread_with_current_context`), then persist a local snapshot for
   * the copy and open it. The snapshot is only written after the backend's
   * terminal frame, so a failed fork leaves no ghost sidebar entry; failures
   * surface through the standard error banner.
   *
   * @param sourceId the thread to fork; defaults to the open thread.
   */
  async fork(sourceId?: string): Promise<void> {
    if (this.host.forking) return;
    const source = sourceId ?? this.host.threadId;
    if (source === '') return;
    this.host.forking = true;
    try {
      let stored: StoredThread;
      try {
        stored = await threads.load(source);
      } catch (err) {
        this.reportForkFailure(err);
        return;
      }
      const forkedId = newId();
      // The fork carries a human-readable name (the same title the local
      // snapshot gets): the backend registers it at clone time, so the
      // stored name never degrades to the numeric wire id placeholder.
      const forkTitle = `Fork of ${stored.title === '' ? 'New chat' : stored.title}`;
      // Subscribe before the invoke (the bridge arms its models wait the
      // same way, bridge.rs:1244): the destination id is minted here, so
      // the terminal frame is correlated by thread id and a frame emitted
      // while the invoke round trip is still in flight cannot be missed.
      const wait = this.awaitForkOutcome(forkedId);
      try {
        await this.client.invoke('fork_thread', {
          sourceThreadId: source,
          newThreadId: forkedId,
          name: forkTitle,
        });
      } catch (err) {
        wait.cancel();
        this.reportForkFailure(err);
        return;
      }
      const outcome = await wait.promise;
      if (!outcome.ok) {
        errors.push('fork_failed', outcome.message, 'fork_thread');
        return;
      }
      try {
        await threads.save({
          ...stored,
          id: forkedId,
          title: forkTitle,
          createdAt: Date.now(),
          updatedAt: Date.now(),
          // A fork must not inherit the source thread's dock rows (D3): the
          // copy starts with no dock, while the source keeps its own.
          dock: null,
        });
        // Forking the open thread opens the copy; forking a background row
        // just leaves it in the (already refreshed) sidebar list.
        if (source === this.host.threadId) await this.host.openThread(forkedId);
      } catch (err) {
        // The copy either exists by now or was never written; either way
        // the failure reaches the banner instead of escaping unhandled.
        this.reportForkFailure(err);
        return;
      }
    } finally {
      this.host.forking = false;
    }
  }

  /**
   * Wait for the fork request's terminal frame, subscribed before the
   * `fork_thread` invoke and correlated by the minted destination thread id
   * (the request id is only known after the ack, so a frame emitted during
   * the invoke round trip must not be missed). The destination thread is
   * not the open one, so the regular handlers ignore its events; the wait
   * resolves on `result` (success), `error` (the backend's failure message),
   * a disconnect, or the `FORK_OUTCOME_TIMEOUT_MS` bound. `cancel()`
   * releases the subscription when the invoke itself already failed.
   */
  awaitForkOutcome(forkedId: string): {
    promise: Promise<{ ok: boolean; message: string }>;
    cancel: () => void;
  } {
    let settled = false;
    let cleanup: () => void = () => {};
    let resolveOutcome: (outcome: { ok: boolean; message: string }) => void = () => {};
    const finish = (ok: boolean, message: string): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolveOutcome({ ok, message });
    };
    const offResult = this.client.on(
      EVENT_RESULT,
      (e: { requestId: string; threadId: string }) => {
        if (e.threadId === forkedId) finish(true, '');
      },
    );
    const offError = this.client.on(
      EVENT_ERROR,
      (e: { requestId: string; threadId: string; message: string }) => {
        if (e.threadId === forkedId) finish(false, e.message);
      },
    );
    const offConnection = this.client.on(EVENT_CONNECTION, (e: { state: string }) => {
      if (e.state === 'disconnected') {
        finish(false, 'Connection lost before the fork completed.');
      }
    });
    const timer = setTimeout(() => finish(false, FORK_TIMEOUT_MESSAGE), FORK_OUTCOME_TIMEOUT_MS);
    cleanup = () => {
      offResult();
      offError();
      offConnection();
      clearTimeout(timer);
    };
    const promise = new Promise<{ ok: boolean; message: string }>((resolve) => {
      resolveOutcome = resolve;
    });
    return { promise, cancel: cleanup };
  }

  /** Standard failure surface: machine-readable codes to the banner. */
  reportForkFailure(err: unknown): void {
    if (!errors.catchCommandFailure('fork_thread', err)) {
      errors.push('fork_failed', String(err), 'fork_thread');
    }
  }
}
