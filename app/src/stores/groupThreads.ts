/**
 * Pure age grouping for the sidebar thread list. Will be consumed by
 * `ThreadSidebar` in the sidebar grouping task; the threads store only owns
 * the CRUD. Timestamps are milliseconds
 * since the epoch, comparable to `Date.now()` — the unit the desktop writes
 * in `state.svelte.ts` snapshots and the sidebar grouping already assumed.
 *
 * Buckets are calendar-day based in LOCAL time: today, the previous calendar
 * day, the 7 days before that, everything older. Order inside a group
 * follows the input list (newest first per `thread_list`); empty groups are
 * omitted.
 */
import type { ThreadMeta } from '../transport/types';

export type ThreadGroupKey = 'today' | 'yesterday' | 'week' | 'older';

/**
 * One age bucket. Generic over the row type so a caller that carries extra
 * fields (the search modal's merged rows) keeps them through the grouping;
 * the default is the plain sidebar projection.
 */
export interface ThreadGroup<T extends ThreadMeta = ThreadMeta> {
  key: ThreadGroupKey;
  label: string;
  threads: T[];
}

export const GROUP_LABELS: Record<ThreadGroupKey, string> = {
  today: 'Today',
  yesterday: 'Yesterday',
  week: 'Previous 7 days',
  older: 'Older',
};

/**
 * Local-midnight start of the day containing `ts`.
 */
function startOfDay(ts: number): number {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/**
 * Local midnight `daysBack` calendar days before the day of `ts`, computed
 * with calendar arithmetic (setDate) so DST transitions shift boundaries by
 * an hour instead of drifting off the calendar day.
 */
function startOfDayDaysBack(ts: number, daysBack: number): number {
  const d = new Date(ts);
  d.setDate(d.getDate() - daysBack);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** Group a newest-first thread list by how long ago each was updated. */
export function groupThreadsByAge<T extends ThreadMeta>(
  list: T[],
  now: number = Date.now(),
): ThreadGroup<T>[] {
  const todayStart = startOfDay(now);
  const yesterdayStart = startOfDayDaysBack(now, 1);
  const weekStart = startOfDayDaysBack(now, 8);
  const buckets: Record<ThreadGroupKey, T[]> = {
    today: [],
    yesterday: [],
    week: [],
    older: [],
  };
  for (const thread of list) {
    const key: ThreadGroupKey =
      thread.updatedAt >= todayStart
        ? 'today'
        : thread.updatedAt >= yesterdayStart
          ? 'yesterday'
          : thread.updatedAt >= weekStart
            ? 'week'
            : 'older';
    buckets[key].push(thread);
  }
  return (['today', 'yesterday', 'week', 'older'] as const)
    .map((key) => ({ key, label: GROUP_LABELS[key], threads: buckets[key] }))
    .filter((group) => group.threads.length > 0);
}
