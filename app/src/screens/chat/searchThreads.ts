/**
 * Pure client-local thread search helpers (roadmap item 2). The modal filters
 * the already-loaded `threads.list` (newest first per `thread_list`) by a
 * case-insensitive title substring; nothing goes over the wire, the backend
 * has no search endpoint. Relative-age formatting backs the result rows.
 */
import type { ThreadMeta } from '../../transport/types';

/**
 * Filter a newest-first thread list by a case-insensitive title substring.
 * An empty (or whitespace-only) query matches everything.
 */
export function filterThreadsByTitle(list: ThreadMeta[], query: string): ThreadMeta[] {
  const needle = query.trim().toLowerCase();
  if (needle === '') return list;
  return list.filter((thread) => thread.title.toLowerCase().includes(needle));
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
