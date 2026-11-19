import { describe, expect, it } from 'vitest';

import type { ThreadMeta } from '../../transport/types';
import { filterThreadsByTitle, formatRelativeAge } from './searchThreads';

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
