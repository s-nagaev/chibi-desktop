import { describe, expect, it } from 'vitest';

import type { ThreadMeta } from '../transport/types';
import { normalizeGroupName, partitionByFolder } from './folderGroups';

function meta(id: string, updatedAt: number, group?: string | null): ThreadMeta {
  return {
    id,
    title: `Thread ${id}`,
    createdAt: 0,
    updatedAt,
    messageCount: 1,
    group,
  };
}

describe('partitionByFolder', () => {
  it('splits grouped threads from the ungrouped rest, preserving order', () => {
    const list = [
      meta('t1', 300, 'Work'),
      meta('t2', 200),
      meta('t3', 100, 'Personal'),
      meta('t4', 50),
    ];
    const { folders, ungrouped } = partitionByFolder(list);
    expect(folders.map((f) => f.name)).toEqual(['Personal', 'Work']);
    expect(ungrouped.map((t) => t.id)).toEqual(['t2', 't4']);
  });

  it('sorts folder names case-insensitively and keeps input order inside', () => {
    const list = [
      meta('b', 200, 'beta'),
      meta('a', 300, 'Alpha'),
      meta('c', 100, 'Gamma'),
    ];
    const { folders } = partitionByFolder(list);
    expect(folders.map((f) => f.name)).toEqual(['Alpha', 'beta', 'Gamma']);
    expect(folders[0].threads.map((t) => t.id)).toEqual(['a']);
    expect(folders[1].threads.map((t) => t.id)).toEqual(['b']);
    expect(folders[2].threads.map((t) => t.id)).toEqual(['c']);
  });

  it('places every thread exactly once: no age-group duplication', () => {
    const list = [
      meta('t1', 400, 'Work'),
      meta('t2', 300, 'Work'),
      meta('t3', 200),
      meta('t4', 100, 'Personal'),
    ];
    const { folders, ungrouped } = partitionByFolder(list);
    const seen = [
      ...folders.flatMap((f) => f.threads.map((t) => t.id)),
      ...ungrouped.map((t) => t.id),
    ];
    expect(seen.sort()).toEqual(['t1', 't2', 't3', 't4']);
    expect(new Set(seen).size).toBe(seen.length);
    expect(ungrouped.find((t) => t.group)).toBeUndefined();
  });

  it('drops groups whose last thread disappeared (empty group vanishes)', () => {
    const withGroup = partitionByFolder([meta('t1', 10, 'Work')]);
    expect(withGroup.folders).toHaveLength(1);
    const afterDelete = partitionByFolder([meta('t2', 10)]);
    expect(afterDelete.folders).toEqual([]);
    expect(afterDelete.ungrouped.map((t) => t.id)).toEqual(['t2']);
  });

  it('treats blank and whitespace group names as ungrouped', () => {
    const { folders, ungrouped } = partitionByFolder([
      meta('t1', 10, '   '),
      meta('t2', 20, ''),
      meta('t3', 30, null),
    ]);
    expect(folders).toEqual([]);
    expect(ungrouped.map((t) => t.id)).toEqual(['t1', 't2', 't3']);
  });

  it('normalizes a group name by trimming', () => {
    expect(normalizeGroupName('  Work  ')).toBe('Work');
    expect(normalizeGroupName('   ')).toBe('');
  });

  it('unions persisted group names with the groups found on threads', () => {
    const { folders, ungrouped } = partitionByFolder([meta('t1', 10, 'Work')], [
      'Archive',
      'Work',
    ]);
    expect(folders.map((f) => f.name)).toEqual(['Archive', 'Work']);
    // A persisted group no thread references still renders, empty.
    expect(folders[0].threads).toEqual([]);
    expect(folders[1].threads.map((t) => t.id)).toEqual(['t1']);
    expect(ungrouped).toEqual([]);
  });

  it('renders a persisted empty group on an empty thread list', () => {
    const { folders, ungrouped } = partitionByFolder([], ['Solo']);
    expect(folders).toEqual([{ name: 'Solo', threads: [] }]);
    expect(ungrouped).toEqual([]);
  });

  it('resolves a persisted name and a thread group differing only by case and spaces', () => {
    const { folders } = partitionByFolder([meta('t1', 10, '  work '), meta('t2', 5, 'WORK')], [
      'Work',
    ]);
    expect(folders).toHaveLength(1);
    // The persisted spelling wins.
    expect(folders[0].name).toBe('Work');
    expect(folders[0].threads.map((t) => t.id)).toEqual(['t1', 't2']);
  });

  it('drops blank persisted names instead of rendering a phantom header', () => {
    const { folders } = partitionByFolder([], ['   ', '']);
    expect(folders).toEqual([]);
  });

  it('keeps the union case-insensitively alphabetical with no duplicates', () => {
    const { folders } = partitionByFolder([meta('t1', 10, 'beta')], ['Gamma', 'alpha', 'BETA']);
    expect(folders.map((f) => f.name)).toEqual(['alpha', 'BETA', 'Gamma']);
    expect(new Set(folders.map((f) => f.name.toLowerCase())).size).toBe(folders.length);
  });
});
