import { describe, expect, it } from 'vitest';

import type { ThreadMeta } from '../transport/types';
import { GROUP_LABELS, groupThreadsByAge } from './groupThreads';

// TZ-independent test strategy: every timestamp (both "now" and thread update
// times) is built with the LOCAL-TIME Date constructor
// (new Date(y, m, d, h, ...)), and expected boundaries use the same calendar
// arithmetic the implementation uses (setDate + setHours(0, 0, 0, 0)). The
// grouping is purely calendar-local, so the assertions hold in any host TZ
// without setting process.env.TZ (which Node does not reliably honour at
// runtime). The DST tests below use dates around the Europe/Warsaw
// transitions; under TZ=Europe/Warsaw a fixed-millisecond implementation
// would fail them, while in a DST-free host TZ they still pass as plain
// calendar checks.

/** Fixed "now": a local noon, so hour offsets never straddle a DST edge case. */
const NOW = new Date(2026, 10, 19, 12, 0, 0).getTime();
const TODAY_START = new Date(2026, 10, 19, 0, 0, 0).getTime();
const YESTERDAY_START = new Date(2026, 10, 18, 0, 0, 0).getTime();
// The implementation's week boundary: today midnight minus 8 calendar days.
const WEEK_START = new Date(2026, 10, 11, 0, 0, 0).getTime();

function meta(id: string, updatedAt: number): ThreadMeta {
  return { id, title: `t-${id}`, createdAt: updatedAt - 1000, updatedAt, messageCount: 1 };
}

describe('groupThreadsByAge', () => {
  it('puts a thread updated this morning into today', () => {
    const updatedAt = new Date(2026, 10, 19, 1, 0, 0).getTime();
    expect(groupThreadsByAge([meta('a', updatedAt)], NOW)).toEqual([
      { key: 'today', label: 'Today', threads: [meta('a', updatedAt)] },
    ]);
  });

  it('splits at local midnight: today start vs one ms before', () => {
    const groups = groupThreadsByAge([meta('before', TODAY_START - 1), meta('after', TODAY_START)], NOW);
    expect(groups.map((g) => g.key)).toEqual(['today', 'yesterday']);
    expect(groups[0].threads.map((t) => t.id)).toEqual(['after']);
    expect(groups[1].threads.map((t) => t.id)).toEqual(['before']);
  });

  it('covers the whole previous calendar day as yesterday', () => {
    const lateYesterday = new Date(2026, 10, 18, 11, 0, 0).getTime();
    const groups = groupThreadsByAge([meta('a', YESTERDAY_START), meta('b', lateYesterday)], NOW);
    expect(groups).toHaveLength(1);
    expect(groups[0].key).toBe('yesterday');
    expect(groups[0].threads.map((t) => t.id)).toEqual(['a', 'b']);
  });

  it('splits yesterday from the week: yesterday morning vs the day before yesterday', () => {
    // From local noon on Nov 19: 25h back is Nov 18 morning, 47h back is
    // Nov 17 afternoon.
    const ydaySide = new Date(2026, 10, 18, 11, 0, 0).getTime();
    const weekSide = new Date(2026, 10, 17, 13, 0, 0).getTime();
    const groups = groupThreadsByAge([meta('week-side', weekSide), meta('yday-side', ydaySide)], NOW);
    expect(groups.map((g) => g.key)).toEqual(['yesterday', 'week']);
    expect(groups[0].threads.map((t) => t.id)).toEqual(['yday-side']);
    expect(groups[1].threads.map((t) => t.id)).toEqual(['week-side']);
  });

  it('covers six days back as the week and splits at the week boundary', () => {
    const sixDays = new Date(2026, 10, 13, 0, 0, 0).getTime();
    const groups = groupThreadsByAge(
      [meta('six-days', sixDays), meta('edge', WEEK_START), meta('past-edge', WEEK_START - 1)],
      NOW,
    );
    expect(groups.map((g) => g.key)).toEqual(['week', 'older']);
    expect(groups[0].threads.map((t) => t.id)).toEqual(['six-days', 'edge']);
    expect(groups[1].threads.map((t) => t.id)).toEqual(['past-edge']);
  });

  it('returns an empty list for an empty input', () => {
    expect(groupThreadsByAge([], NOW)).toEqual([]);
  });

  it('omits empty groups instead of emitting them with no threads', () => {
    const ancient = new Date(2026, 9, 12, 0, 0, 0).getTime();
    const groups = groupThreadsByAge([meta('ancient', ancient)], NOW);
    expect(groups).toEqual([{ key: 'older', label: 'Older', threads: [meta('ancient', ancient)] }]);
  });

  it('preserves the newest-first input order inside each group', () => {
    const list = [
      meta('new', NOW),
      meta('mid', TODAY_START + 1),
      meta('yday', new Date(2026, 10, 18, 23, 59, 59, 999).getTime()),
      meta('week1', new Date(2026, 10, 15, 0, 0, 0).getTime()),
      meta('week2', new Date(2026, 10, 14, 0, 0, 0).getTime()),
      meta('old', new Date(2026, 10, 10, 0, 0, 0).getTime()),
    ];
    const groups = groupThreadsByAge(list, NOW);
    expect(groups.map((g) => g.key)).toEqual(['today', 'yesterday', 'week', 'older']);
    expect(groups.map((g) => g.threads.map((t) => t.id))).toEqual([
      ['new', 'mid'],
      ['yday'],
      ['week1', 'week2'],
      ['old'],
    ]);
  });

  it('does not mutate the input list', () => {
    const list = [meta('b', new Date(2026, 10, 17, 12, 0, 0).getTime()), meta('a', NOW)];
    const snapshot = list.map((t) => ({ ...t }));
    groupThreadsByAge(list, NOW);
    expect(list).toEqual(snapshot);
  });

  it('labels every group key exactly as the sidebar spells them', () => {
    expect(GROUP_LABELS).toEqual({
      today: 'Today',
      yesterday: 'Yesterday',
      week: 'Previous 7 days',
      older: 'Older',
    });
  });
});

describe('groupThreadsByAge around DST transitions (Europe/Warsaw dates)', () => {
  // Dates chosen around the Europe/Warsaw fall-back (2026-10-25, a 25-hour
  // day) and spring-forward (2026-03-29, a 23-hour day). Timestamps use local
  // calendar constructors, so the assertions hold in any host TZ; under
  // Europe/Warsaw they specifically catch fixed-millisecond boundary drift.

  it('classifies the first hour after the fall-back day as yesterday', () => {
    // Monday after fall-back; 2026-10-25 00:30 local is only 25 real hours
    // back but sits on the previous calendar day.
    const now = new Date(2026, 9, 26, 12, 0, 0).getTime();
    const updatedAt = new Date(2026, 9, 25, 0, 30, 0).getTime();
    const groups = groupThreadsByAge([meta('post-fallback', updatedAt)], now);
    expect(groups.map((g) => g.key)).toEqual(['yesterday']);
    expect(groups[0].threads.map((t) => t.id)).toEqual(['post-fallback']);
  });

  it('places fall-back midnight and 23:59 of the fall-back day in yesterday', () => {
    // The whole calendar day 2026-10-25 must be yesterday: its local midnight
    // and its last ms both belong to it, even though the day is 25h long.
    const now = new Date(2026, 9, 26, 12, 0, 0).getTime();
    const groups = groupThreadsByAge(
      [
        meta('edge-start', new Date(2026, 9, 25, 0, 0, 0).getTime()),
        meta('edge-end', new Date(2026, 9, 25, 23, 59, 59, 999).getTime()),
      ],
      now,
    );
    expect(groups.map((g) => g.key)).toEqual(['yesterday']);
  });

  it('classifies a thread from before the fall-back day as week, not yesterday', () => {
    const now = new Date(2026, 9, 26, 12, 0, 0).getTime();
    const before = new Date(2026, 9, 24, 23, 30, 0).getTime();
    const groups = groupThreadsByAge([meta('pre-fallback', before)], now);
    expect(groups.map((g) => g.key)).toEqual(['week']);
  });

  it('classifies a thread from two days after spring-forward as week, not yesterday', () => {
    // Monday after spring-forward; 2026-03-28 23:30 local is under 37 real
    // hours back but two calendar days back, so it must be "week".
    const now = new Date(2026, 2, 30, 12, 0, 0).getTime();
    const updatedAt = new Date(2026, 2, 28, 23, 30, 0).getTime();
    const groups = groupThreadsByAge([meta('pre-spring', updatedAt)], now);
    expect(groups.map((g) => g.key)).toEqual(['week']);
  });

  it('keeps the calendar boundaries around spring-forward: local midnights of Mar 29 and Mar 22', () => {
    // Explicit local date components pin the boundaries: yesterday starts at
    // Mar 29 00:00 (the 23-hour day) and the week at Mar 22 00:00.
    const now = new Date(2026, 2, 30, 12, 0, 0).getTime();
    const yesterdayStart = new Date(2026, 2, 29, 0, 0, 0).getTime();
    const weekStart = new Date(2026, 2, 22, 0, 0, 0).getTime();
    const groups = groupThreadsByAge(
      [
        meta('at-yday-start', yesterdayStart),
        meta('at-week-start', weekStart),
        meta('before-week-start', weekStart - 1),
      ],
      now,
    );
    expect(groups.map((g) => g.key)).toEqual(['yesterday', 'week', 'older']);
  });
});
