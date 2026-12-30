/**
 * Thread state store: the sidebar list plus load/save/delete access to the
 * thread snapshot store (task 4's `thread_store.rs`, via the command surface).
 * Message-by-message turn handling is lane 6's job; this store only owns the
 * persisted-thread CRUD.
 */
import { transport } from '../transport';
import type { StoredAttachment, StoredThread, ThreadMeta } from '../transport/types';

function newMessageId(): string {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `msg-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

/**
 * The load/save pair a serialized write uses inside the locked section. The
 * public `load`/`save` queue on the same lock, so a callback must use these
 * inline ones instead of calling back into the store.
 */
export interface ThreadIo {
  load(threadId: string): Promise<StoredThread>;
  save(thread: StoredThread): Promise<ThreadMeta>;
}

class ThreadsStore {
  list = $state<ThreadMeta[]>([]);
  loading = $state(false);

  /**
   * Tail of each thread's operation queue (see `serialize`). Plain
   * bookkeeping, not reactive; an entry is dropped once its queue drains.
   */
  private queues = new Map<string, Promise<void>>();

  /** Refresh the sidebar list (newest first, per `thread_list`). */
  async refresh(): Promise<void> {
    this.loading = true;
    try {
      this.list = await transport.invoke('thread_list');
    } finally {
      this.loading = false;
    }
  }

  /**
   * Run one operation on a thread exclusively, after every earlier queued
   * operation of the same thread has settled and before every later one:
   * saves, load-modify-save updates and loads of one thread never overlap,
   * so an older snapshot can never be persisted after a newer one and a load
   * never reads a state an already-queued write is about to replace.
   *
   * The callback receives the inline load/save of the locked section. A
   * failed operation does not wedge the queue: the next one still runs.
   */
  serialize<T>(threadId: string, work: (io: ThreadIo) => Promise<T>): Promise<T> {
    const previous = this.queues.get(threadId) ?? Promise.resolve();
    const result = previous.then(() =>
      work({
        load: (id) => this.loadNow(id),
        save: (thread) => this.saveNow(thread),
      }),
    );
    const tail = result.then(
      () => {},
      () => {},
    );
    this.queues.set(threadId, tail);
    void tail.then(() => {
      if (this.queues.get(threadId) === tail) this.queues.delete(threadId);
    });
    return result;
  }

  private loadNow(threadId: string): Promise<StoredThread> {
    return transport.invoke('thread_load', { threadId });
  }

  private async saveNow(thread: StoredThread): Promise<ThreadMeta> {
    const meta = await transport.invoke('thread_save', { thread });
    await this.refresh();
    return meta;
  }

  async load(threadId: string): Promise<StoredThread> {
    return this.serialize(threadId, ({ load }) => load(threadId));
  }

  async save(thread: StoredThread): Promise<ThreadMeta> {
    return this.serialize(thread.id, ({ save }) => save(thread));
  }

  async delete(threadId: string): Promise<boolean> {
    return this.serialize(threadId, async () => {
      const existed = await transport.invoke('thread_delete', { threadId });
      await this.refresh();
      return existed;
    });
  }

  /** Patch one sidebar entry's title in place (`backend://thread_renamed`). */
  applyRename(threadId: string, title: string): void {
    const entry = this.list.find((t) => t.id === threadId);
    if (entry) entry.title = title;
  }

  /**
   * Fire the backend's hidden `/rename_thread` command for a user-initiated
   * rename (best-effort): the backend stores its own name and the first
   * request of a new session echoes that stored name back, so a rename that
   * only lands locally would be reverted. Failures degrade silently: the
   * local rename already happened, and the next rename converges the name.
   */
  async persistBackendRename(threadId: string, title: string): Promise<void> {
    await transport.invoke('rename_thread', { threadId, name: title }).catch(() => {});
  }

  /**
   * Persist an agent-side rename of a background (not open) thread: patch the
   * sidebar entry for the instant update, then push the title into the stored
   * snapshot via a load-mutate-save round trip (like `setGroup`), so later
   * `thread_load`s return the new name instead of resurrecting the old one.
   * Only for background threads: the open thread's snapshot belongs to the
   * chat state, a stale load here would clobber its newer messages.
   */
  async renameStored(threadId: string, title: string): Promise<void> {
    this.applyRename(threadId, title);
    try {
      await this.serialize(threadId, async ({ load, save }) => {
        const stored = await load(threadId);
        // The snapshot is re-read inside the lock: an earlier queued save may
        // already carry the new title, in which case there is nothing to write.
        if (stored.title === title) return;
        await save({ ...stored, title });
      });
    } catch {
      // Best effort: the in-place patch already shows the new name; the next
      // successful refresh reconciles the list with the store.
    }
  }

  /**
   * Patch one sidebar entry's folder group in place (the open thread's move
   * is persisted by the regular snapshot, like `applyRename`).
   */
  applyGroup(threadId: string, group: string | null): void {
    const entry = this.list.find((t) => t.id === threadId);
    if (entry) entry.group = group;
  }

  /**
   * Move a background (non-open) thread into a folder group, or clear the
   * group with `null`, via a load-mutate-save round trip; `save` refreshes
   * the sidebar list.
   */
  async setGroup(threadId: string, group: string | null): Promise<void> {
    await this.serialize(threadId, async ({ load, save }) => {
      const stored = await load(threadId);
      await save({ ...stored, group });
    });
  }

  /**
   * Append one local user-role message to a stored thread's snapshot (the
   * collection forward target). No backend turn is started: the forwarded text
   * is inserted as a user message the user can then send or keep. Stored
   * attachments ride along when given (the forward-out path stages the files
   * into the target thread's uploads dir first). Only for background threads;
   * the open thread goes through `ChatState`.
   */
  async appendUserMessage(
    threadId: string,
    content: string,
    attachments?: StoredAttachment[],
  ): Promise<void> {
    await this.serialize(threadId, async ({ load, save }) => {
      const stored = await load(threadId);
      const now = Date.now();
      await save({
        ...stored,
        messages: [
          ...stored.messages,
          {
            id: newMessageId(),
            role: 'user',
            content,
            createdAt: now,
            attachments: attachments?.length ? attachments : null,
          },
        ],
        updatedAt: now,
      });
    });
  }
}

export const threads = new ThreadsStore();
