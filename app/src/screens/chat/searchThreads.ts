/**
 * Pure client-local thread search helpers (roadmap item 2). The modal filters
 * the already-loaded `threads.list` (newest first per `thread_list`) by a
 * case-insensitive title substring, and merges in the content hits the local
 * `thread_search` command answers: nothing goes over the wire, the backend has
 * no search endpoint. Relative-age formatting backs the result rows.
 */
import type { ThreadHit, ThreadMeta } from '../../transport/types';

/**
 * One merged search row: the sidebar metadata plus the content-search facts.
 * `matchCount` is 0 and `snippet` absent for a title-only row.
 */
export interface ThreadSearchResult extends ThreadMeta {
  matchCount: number;
  snippet?: string | null;
}

/**
 * Filter a newest-first thread list by a case-insensitive title substring.
 * An empty (or whitespace-only) query matches everything.
 */
export function filterThreadsByTitle(list: ThreadMeta[], query: string): ThreadMeta[] {
  const needle = query.trim().toLowerCase();
  if (needle === '') return list;
  return list.filter((thread) => thread.title.toLowerCase().includes(needle));
}

/**
 * Merge the instant title matches with the content hits the local search
 * answers later: both under one list, newest first with the same id tiebreak
 * as `thread_list`, and no thread twice. A thread matching in both keeps its
 * title-match entry and gains the content facts, so a rename that only the
 * store has seen is never clobbered by the snapshot the shell read. Neither
 * input is mutated.
 */
export function mergeSearchResults(
  titleMatches: ThreadMeta[],
  contentHits: ThreadHit[],
): ThreadSearchResult[] {
  const merged = new Map<string, ThreadSearchResult>();
  for (const thread of titleMatches) {
    merged.set(thread.id, { ...thread, matchCount: 0 });
  }
  for (const hit of contentHits) {
    const existing = merged.get(hit.id);
    merged.set(hit.id, {
      ...(existing ?? hit),
      matchCount: hit.matchCount,
      snippet: hit.snippet ?? null,
    });
  }
  return [...merged.values()].sort(
    (a, b) => b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
}

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

/**
 * Human relative age for a result row: "just now", "5m ago", "3h ago",
 * "2d ago", falling back to a short calendar date for anything older.
 */
export function formatRelativeAge(ts: number, now: number = Date.now()): string {
  const diff = now - ts;
  if (diff < MINUTE_MS) return 'just now';
  if (diff < HOUR_MS) return `${Math.floor(diff / MINUTE_MS)}m ago`;
  if (diff < DAY_MS) return `${Math.floor(diff / HOUR_MS)}h ago`;
  if (diff < 7 * DAY_MS) return `${Math.floor(diff / DAY_MS)}d ago`;
  return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}
