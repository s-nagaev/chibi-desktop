import {
  PANE_MIN_WIDTH,
  SPLIT_VIEW_STORAGE_KEY,
  type NormalizedSplitView,
  type PersistedPane,
} from './splitView.types';

export function clampPaneWidth(width: number): number {
  if (!Number.isFinite(width)) return PANE_MIN_WIDTH;
  return Math.max(PANE_MIN_WIDTH, Math.floor(width));
}

/**
 * Keep the persisted pane entries of the known shapes: a chat entry with a
 * non-string thread id becomes a blank chat pane, a file entry without a
 * usable path is dropped, a collection entry without a usable id is dropped.
 *
 * This is also the v2 -> v3 migration seam: a v2 pane list carries only chat
 * and file entries, so normalizing it yields the same entries and the next
 * `persist()` writes the v3 shape.
 */
function normalizePersistedPanes(entries: unknown[]): PersistedPane[] {
  const panes: PersistedPane[] = [];
  for (const entry of entries) {
    if (entry === null || typeof entry !== 'object') continue;
    const record = entry as Record<string, unknown>;
    if (record.kind === 'chat') {
      panes.push({
        kind: 'chat',
        threadId: typeof record.threadId === 'string' ? record.threadId : '',
      });
      continue;
    }
    if (record.kind === 'file') {
      if (typeof record.path !== 'string' || record.path === '') continue;
      panes.push({ kind: 'file', path: record.path });
    }
    if (record.kind === 'collection') {
      if (typeof record.collectionId !== 'string' || record.collectionId === '') continue;
      panes.push({ kind: 'collection', collectionId: record.collectionId });
    }
  }
  return panes;
}

/** Read the persisted layout; null when absent, corrupt or of the wrong shape. */
export function loadPersistedSplitView(): NormalizedSplitView | null {
  try {
    const raw = localStorage.getItem(SPLIT_VIEW_STORAGE_KEY);
    if (raw === null) return null;
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    const activeIndex = typeof record.activeIndex === 'number' ? record.activeIndex : 0;
    const widths = Array.isArray(record.widths)
      ? record.widths.filter((w): w is number => typeof w === 'number')
      : [];
    const sidebarCollapsed = record.sidebarCollapsed === true;
    if (record.version === 3 || record.version === 2) {
      // Version 3: chat/file/collection pane kinds. Version 2: the same pane
      // list without collections (the migration is the normalizer, which
      // keeps every v2 entry and gains the collection branch).
      if (!Array.isArray(record.panes)) return null;
      return {
        panes: normalizePersistedPanes(record.panes),
        activeIndex,
        widths,
        sidebarCollapsed,
      };
    }
    if (record.version === undefined || record.version === null) {
      // Legacy version 1: a flat list of thread ids, every entry a chat pane.
      if (!Array.isArray(record.threadIds)) return null;
      const threadIds = record.threadIds.filter((t): t is string => typeof t === 'string');
      return {
        panes: threadIds.map((threadId) => ({ kind: 'chat', threadId })),
        activeIndex,
        widths,
        sidebarCollapsed,
      };
    }
    // An unknown version is a wrong shape: the layout is not restored.
    return null;
  } catch {
    return null;
  }
}
