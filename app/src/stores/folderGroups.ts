/**
 * Pure folder grouping for the sidebar (roadmap item 9): partitions the
 * newest-first thread list into named folder groups and the ungrouped rest.
 * The sidebar renders the folder groups first, then feeds `ungrouped` into
 * the existing age grouping, so every thread appears exactly once.
 */
import type { ThreadMeta } from '../transport/types';

export interface FolderGroup {
  /** Trimmed, user-facing group name (unique within the sidebar). */
  name: string;
  /** Threads in this group, in the input order (newest first). */
  threads: ThreadMeta[];
}

export interface FolderPartition {
  /** Named groups, case-insensitively alphabetical; each is non-empty. */
  folders: FolderGroup[];
  /** Threads with no group, in input order; feeds the age grouping. */
  ungrouped: ThreadMeta[];
}

/**
 * The canonical form of a group name: trimmed. A name that is empty after
 * trimming means ungrouped, so a blank assignment can never create a phantom
 * header.
 */
export function normalizeGroupName(name: string): string {
  return name.trim();
}

/** Partition a newest-first thread list by its `group` field. */
export function partitionByFolder(list: ThreadMeta[]): FolderPartition {
  const byName = new Map<string, ThreadMeta[]>();
  const ungrouped: ThreadMeta[] = [];
  for (const thread of list) {
    const name = normalizeGroupName(thread.group ?? '');
    if (name === '') {
      ungrouped.push(thread);
      continue;
    }
    const bucket = byName.get(name);
    if (bucket) {
      bucket.push(thread);
    } else {
      byName.set(name, [thread]);
    }
  }
  const folders = [...byName.entries()]
    .sort(([a], [b]) => a.localeCompare(b, undefined, { sensitivity: 'base' }))
    .map(([name, threads]) => ({ name, threads }));
  return { folders, ungrouped };
}
