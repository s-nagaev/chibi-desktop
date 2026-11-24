import { describe, expect, it } from 'vitest';

import type { ThreadHit, ThreadMeta } from '../../transport/types';
import { filterThreadsByTitle, formatRelativeAge, mergeSearchResults } from './searchThreads';

const NOW = Date.now();

function meta(id: string, title: string): ThreadMeta {
  return { id, title, createdAt: NOW, updatedAt: NOW, messageCount: 1 };
}

const LIST = [meta('a', 'Refactor the bridge'), meta('b', 'Fix settings screen'), meta('c', 'bridge design notes')];

describe('filterThreadsByTitle', () => {
  it('matches a case-insensitive substring of the title', () => {
    expect(filterThreadsByTitle(LIST, 'BRIDGE').map((t) => t.id)).toEqual(['a', 'c']);
    expect(filterThreadsByTitle(LIST, 'settings').map((t) => t.id)).toEqual(['b']);
  });

  it('returns the whole list for an empty or whitespace-only query', () => {
    expect(filterThreadsByTitle(LIST, '')).toBe(LIST);
    expect(filterThreadsByTitle(LIST, '   ')).toBe(LIST);
  });

  it('returns nothing when no title contains the needle', () => {
    expect(filterThreadsByTitle(LIST, 'kubernetes')).toEqual([]);
  });

  it('trims the query before matching', () => {
    expect(filterThreadsByTitle(LIST, '  fix  ').map((t) => t.id)).toEqual(['b']);
  });
});

describe('formatRelativeAge', () => {
  it('buckets sub-minute, minutes, hours and days', () => {
    expect(formatRelativeAge(NOW - 10_000, NOW)).toBe('just now');
    expect(formatRelativeAge(NOW - 5 * 60_000, NOW)).toBe('5m ago');
    expect(formatRelativeAge(NOW - 3 * 3_600_000, NOW)).toBe('3h ago');
    expect(formatRelativeAge(NOW - 2 * 86_400_000, NOW)).toBe('2d ago');
  });

  it('falls back to a calendar date for anything older than a week', () => {
    const old = new Date(2026, 9, 5, 10, 0, 0).getTime();
    expect(formatRelativeAge(old, NOW)).toBe(new Date(old).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }));
  });
});

describe('mergeSearchResults', () => {
  const DAY = 86_400_000;

  function hit(id: string, title: string, ageDays: number, snippet?: string): ThreadHit {
    return {
      id,
      title,
      createdAt: NOW - ageDays * DAY,
      updatedAt: NOW - ageDays * DAY,
      messageCount: 3,
      matchCount: 2,
      snippet: snippet ?? null,
    };
  }

  it('returns the title matches untouched when the content search has nothing', () => {
    const titles = [meta('a', 'Bridge plan'), meta('b', 'Cycling notes')];
    expect(mergeSearchResults(titles, [])).toEqual([
      { ...titles[0], matchCount: 0 },
      { ...titles[1], matchCount: 0 },
    ]);
  });

  it('adds content hits the title filter never saw, newest first', () => {
    const titles = [{ ...meta('t-new', 'Bridge plan'), updatedAt: NOW - DAY }];
    const hits = [hit('c-old', 'Old journal', 5), hit('c-new', 'Weekly journal', 2, '…cache…')];

    const merged = mergeSearchResults(titles, hits);
    expect(merged.map((r) => r.id)).toEqual(['t-new', 'c-new', 'c-old']);
    expect(merged[1].snippet).toBe('…cache…');
    expect(merged[1].matchCount).toBe(2);
  });

  it('keeps a thread that matches both lists exactly once, with its snippet', () => {
    const titles = [meta('both', 'Bridge plan')];
    const merged = mergeSearchResults(titles, [hit('both', 'Bridge plan', 0, '…bridge…')]);

    expect(merged).toHaveLength(1);
    expect(merged[0].id).toBe('both');
    expect(merged[0].snippet).toBe('…bridge…');
    expect(merged[0].matchCount).toBe(2);
  });

  it('prefers the store entry for a thread in both lists (a rename wins)', () => {
    const titles = [{ ...meta('both', 'Renamed locally'), updatedAt: NOW }];
    const merged = mergeSearchResults(titles, [hit('both', 'Stale snapshot title', 9, '…x…')]);

    expect(merged[0].title).toBe('Renamed locally');
    expect(merged[0].updatedAt).toBe(NOW);
    expect(merged[0].snippet).toBe('…x…');
  });

  it('breaks an equal-timestamp tie by id, like thread_list', () => {
    const titles = [meta('bb', 'needle b')];
    const merged = mergeSearchResults(titles, [hit('aa', 'needle a', 0)]);

    expect(merged.map((r) => r.id)).toEqual(['aa', 'bb']);
  });

  it('does not mutate its inputs', () => {
    const titles = [meta('a', 'Bridge plan')];
    const hits = [hit('a', 'Bridge plan', 0, '…bridge…')];
    const titlesCopy = structuredClone(titles);
    mergeSearchResults(titles, hits);

    expect(titles).toEqual(titlesCopy);
  });
});
