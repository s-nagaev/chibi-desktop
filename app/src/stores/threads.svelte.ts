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

class ThreadsStore {
  list = $state<ThreadMeta[]>([]);
  loading = $state(false);

  /** Refresh the sidebar list (newest first, per `thread_list`). */
  async refresh(): Promise<void> {
    this.loading = true;
    try {
      this.list = await transport.invoke('thread_list');
    } finally {
      this.loading = false;
    }
  }

  async load(threadId: string): Promise<StoredThread> {
    return transport.invoke('thread_load', { threadId });
  }

  async save(thread: StoredThread): Promise<ThreadMeta> {
    const meta = await transport.invoke('thread_save', { thread });
    await this.refresh();
    return meta;
  }

  async delete(threadId: string): Promise<boolean> {
    const existed = await transport.invoke('thread_delete', { threadId });
    await this.refresh();
    return existed;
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
      const stored = await this.load(threadId);
      if (stored.title === title) return;
      await this.save({ ...stored, title });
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
    const stored = await this.load(threadId);
    await this.save({ ...stored, group });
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
    const stored = await this.load(threadId);
    const now = Date.now();
    await this.save({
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
  }
}

export const threads = new ThreadsStore();
