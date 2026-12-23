/**
 * Collection store: the sidebar list, the open (read-only) collection and the
 * CRUD access to the collection snapshot store (`collection_store.rs`, via the
 * command surface). A collection is a desktop-client-only canvas of forwarded
 * messages; it is not a chat thread and never reaches the backend, so this
 * store talks to the collection commands only.
 *
 * Timestamps are milliseconds since the epoch (`Date.now()`), the unit the
 * sidebar's age grouping already assumes and the Rust store persists verbatim.
 */
import { transport } from '../transport';
import type {
  CollectionEntry,
  CollectionMeta,
  StoredCollection,
} from '../transport/types';

function newId(): string {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `collection-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

/** Human-facing fallback title for an unnamed collection. */
export const UNTITLED_COLLECTION = 'New collection';

class CollectionsStore {
  /** Sidebar projection, newest first (`collection_list`). */
  list = $state<CollectionMeta[]>([]);
  /** The open read-only collection, or null when the chat view is active. */
  selected = $state<StoredCollection | null>(null);
  loading = $state(false);
  /**
   * Mutation revision per collection id, bumped by every successful save.
   * Panes showing a collection read their revision through `revisionOf` so a
   * forward, an entry delete or a rename anywhere reloads their snapshot.
   */
  private revisions = $state<Record<string, number>>({});
  /**
   * Deletion revision per collection id, bumped by a successful `remove`.
   * A pane whose collection is deleted from the sidebar watches this to
   * close itself instead of showing a ghost of the deleted collection.
   */
  removedRevisions = $state<Record<string, number>>({});

  /** Current mutation revision of a collection (0 before the first mutation). */
  revisionOf(collectionId: string): number {
    return this.revisions[collectionId] ?? 0;
  }

  /**
   * Clear the mutation and deletion revisions. A fresh session starts with
   * none; the test suite calls this between mounts so the singleton does not
   * leak a deletion revision into the next test's pane.
   */
  resetRevisions(): void {
    this.revisions = {};
    this.removedRevisions = {};
  }

  async refresh(): Promise<void> {
    this.loading = true;
    try {
      this.list = await transport.invoke('collection_list');
    } finally {
      this.loading = false;
    }
  }

  async load(collectionId: string): Promise<StoredCollection> {
    return transport.invoke('collection_load', { collectionId });
  }

  async save(collection: StoredCollection): Promise<CollectionMeta> {
    const meta = await transport.invoke('collection_save', { collection });
    this.revisions = { ...this.revisions, [collection.id]: (this.revisions[collection.id] ?? 0) + 1 };
    await this.refresh();
    return meta;
  }

  /** Create an empty collection and answer its sidebar row. */
  async create(title: string): Promise<CollectionMeta> {
    const now = Date.now();
    const trimmed = title.trim();
    const collection: StoredCollection = {
      id: newId(),
      title: trimmed === '' ? UNTITLED_COLLECTION : trimmed,
      createdAt: now,
      updatedAt: now,
      messages: [],
    };
    return this.save(collection);
  }

  /** Open a collection in the read-only view (loads its full snapshot). */
  async open(collectionId: string): Promise<void> {
    const stored = await this.load(collectionId);
    // A rename or delete landing after the open resolves must not resurrect a
    // stale snapshot: only adopt when the collection still exists in the list.
    this.selected = stored;
  }

  /** Leave the read-only collection view. */
  close(): void {
    this.selected = null;
  }

  /** Rename a collection (rewrites the same snapshot). */
  async rename(collectionId: string, title: string): Promise<void> {
    const trimmed = title.trim();
    if (trimmed === '') return;
    const stored = await this.load(collectionId);
    if (stored.title === trimmed) return;
    await this.save({ ...stored, title: trimmed });
    if (this.selected?.id === collectionId) {
      this.selected = { ...this.selected, title: trimmed };
    }
  }

  /** Delete a collection (strict confirmation is the caller's job). */
  async remove(collectionId: string): Promise<void> {
    await transport.invoke('collection_delete', { collectionId });
    this.removedRevisions = {
      ...this.removedRevisions,
      [collectionId]: (this.removedRevisions[collectionId] ?? 0) + 1,
    };
    if (this.selected?.id === collectionId) this.selected = null;
    await this.refresh();
  }

  /**
   * Move a collection into a folder group, or clear the group with `null`. The
   * group name shares the thread folder-group namespace. The snapshot's
   * `updatedAt` is left untouched (a group move is not activity).
   */
  async setGroup(collectionId: string, group: string | null): Promise<void> {
    const stored = await this.load(collectionId);
    const name = group?.trim() ?? '';
    await this.save({ ...stored, group: name === '' ? null : name });
  }

  /** Append one forwarded entry to a collection and answer the stored snapshot. */
  async addEntry(collectionId: string, entry: CollectionEntry): Promise<void> {
    const stored = await this.load(collectionId);
    const next: StoredCollection = {
      ...stored,
      messages: [...stored.messages, entry],
      updatedAt: Date.now(),
    };
    await this.save(next);
    if (this.selected?.id === collectionId) this.selected = next;
  }

  /**
   * Remove one forwarded entry from a collection by id (delete confirmation is
   * the caller's job). The other entries and their serialization markers are
   * untouched. A no-op when the entry is already gone.
   */
  async removeEntry(collectionId: string, entryId: string): Promise<void> {
    const stored = await this.load(collectionId);
    if (!stored.messages.some((e) => e.id === entryId)) return;
    const next: StoredCollection = {
      ...stored,
      messages: stored.messages.filter((e) => e.id !== entryId),
      updatedAt: Date.now(),
    };
    await this.save(next);
    if (this.selected?.id === collectionId) this.selected = next;
  }

  /**
   * Re-file every collection that sat in a renamed folder group, so a group
   * rename never strands a collection under a name that no longer exists in
   * the persisted group list (which would resurrect the deleted header).
   */
  async renameGroup(from: string, to: string): Promise<void> {
    const key = from.trim().toLowerCase();
    const target = to.trim();
    const affected = this.list.filter((c) => (c.group ?? '').trim().toLowerCase() === key);
    for (const meta of affected) {
      const stored = await this.load(meta.id);
      await this.save({ ...stored, group: target === '' ? null : target });
    }
  }

  /** Ungroup every collection that sat in a deleted folder group. */
  async clearGroup(name: string): Promise<void> {
    const key = name.trim().toLowerCase();
    const affected = this.list.filter((c) => (c.group ?? '').trim().toLowerCase() === key);
    for (const meta of affected) {
      const stored = await this.load(meta.id);
      await this.save({ ...stored, group: null });
    }
  }
}

export const collections = new CollectionsStore();
