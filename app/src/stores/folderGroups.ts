/**
 * Pure folder grouping for the sidebar (roadmap item 9): partitions the
 * newest-first thread list into named folder groups and the ungrouped rest.
 * The sidebar renders the folder groups first, then feeds `ungrouped` into
 * the existing age grouping, so every thread appears exactly once.
 *
 * The persisted group list (roadmap item 9 follow-up) is unioned in: a group
 * the user created but no thread references yet still renders, as an empty
 * section with count 0, and a persisted name that differs from a thread's
 * group only by case or surrounding spaces resolves to a single group.
 */
import type { ThreadMeta } from '../transport/types';

/**
 * One named folder. Generic over the row type so a caller that merges extra
 * rows (the sidebar's collection rows) keeps them through the grouping; the
 * default is the plain sidebar projection.
 */
export interface FolderGroup<T extends ThreadMeta = ThreadMeta> {
  /** Trimmed, user-facing group name (unique within the sidebar). */
  name: string;
  /** Rows in this group, in the input order (newest first). */
  threads: T[];
}

export interface FolderPartition<T extends ThreadMeta = ThreadMeta> {
  /** Named groups, case-insensitively alphabetical; may be empty. */
  folders: FolderGroup<T>[];
  /** Rows with no group, in input order; feeds the age grouping. */
  ungrouped: T[];
}

/**
 * The canonical form of a group name: trimmed. A name that is empty after
 * trimming means ungrouped, so a blank assignment can never create a phantom
 * header.
 */
export function normalizeGroupName(name: string): string {
  return name.trim();
}

/**
 * The case-insensitive identity of a group name: a persisted name and a
 * thread's group that differ only by case or surrounding spaces must resolve
 * to the same group.
 */
function groupKey(name: string): string {
  return normalizeGroupName(name).toLowerCase();
}

/**
 * Partition a newest-first thread list by its `group` field, unioned with the
 * persisted group names (which may be empty). Persisted names are seeded
 * first, so their spelling wins when a thread's group differs only by case,
 * and a persisted name that no thread references still produces a folder.
 */
export function partitionByFolder<T extends ThreadMeta>(
  list: T[],
  persisted: string[] = [],
): FolderPartition<T> {
  const buckets = new Map<string, FolderGroup<T>>();
  for (const raw of persisted) {
    const name = normalizeGroupName(raw);
    if (name === '') continue;
    const key = groupKey(name);
    if (!buckets.has(key)) buckets.set(key, { name, threads: [] });
  }
  const ungrouped: T[] = [];
  for (const thread of list) {
    const name = normalizeGroupName(thread.group ?? '');
    if (name === '') {
      ungrouped.push(thread);
      continue;
    }
    const key = groupKey(name);
    const bucket = buckets.get(key);
    if (bucket) {
      bucket.threads.push(thread);
    } else {
      buckets.set(key, { name, threads: [thread] });
    }
  }
  const folders = [...buckets.values()].sort((a, b) =>
    a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }),
  );
  return { folders, ungrouped };
}
