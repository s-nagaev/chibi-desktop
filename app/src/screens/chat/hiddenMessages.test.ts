import { describe, expect, it } from 'vitest';

import {
  clearHiddenMessageIds,
  hideMessageId,
  loadHiddenMessageIds,
  setHiddenIds,
  unhideMessageId,
} from './hiddenMessages';

const KEY = 'chibi-hidden-messages';

describe('hiddenMessages (per-thread UI-only hide markers)', () => {
  it('starts empty for a thread without hidden ids', () => {
    localStorage.removeItem(KEY);
    expect(loadHiddenMessageIds('t1')).toEqual([]);
  });

  it('persists a hide write-through and survives a fresh read (restart)', () => {
    localStorage.removeItem(KEY);
    expect(hideMessageId('t1', 'm1')).toEqual(['m1']);
    // Read straight from the mirror: a new session reads the same key.
    expect(JSON.parse(localStorage.getItem(KEY) ?? '{}').threads.t1).toEqual(['m1']);
    expect(loadHiddenMessageIds('t1')).toEqual(['m1']);
    // A second thread keeps its own list.
    hideMessageId('t2', 'm9');
    expect(loadHiddenMessageIds('t1')).toEqual(['m1']);
    expect(loadHiddenMessageIds('t2')).toEqual(['m9']);
  });

  it('is idempotent on a repeated hide', () => {
    localStorage.removeItem(KEY);
    hideMessageId('t1', 'm1');
    expect(hideMessageId('t1', 'm1')).toEqual(['m1']);
  });

  it('removes one id on unhide and clears the whole list', () => {
    localStorage.removeItem(KEY);
    hideMessageId('t1', 'm1');
    hideMessageId('t1', 'm2');
    expect(unhideMessageId('t1', 'm1')).toEqual(['m2']);
    expect(loadHiddenMessageIds('t1')).toEqual(['m2']);
    clearHiddenMessageIds('t1');
    expect(loadHiddenMessageIds('t1')).toEqual([]);
    expect(JSON.parse(localStorage.getItem(KEY) ?? '{}').threads.t1).toBeUndefined();
  });

  it('degrades a corrupt payload to "nothing hidden" instead of crashing', () => {
    localStorage.setItem(KEY, '{not json');
    expect(loadHiddenMessageIds('t1')).toEqual([]);
    localStorage.setItem(KEY, JSON.stringify({ schemaVersion: 1, threads: { t1: 'nope', t2: [1, 'm2', null] } }));
    expect(loadHiddenMessageIds('t1')).toEqual([]);
    expect(loadHiddenMessageIds('t2')).toEqual(['m2']);
  });

  it('rejects calls without a thread id', () => {
    localStorage.removeItem(KEY);
    expect(hideMessageId('', 'm1')).toEqual([]);
    expect(loadHiddenMessageIds('')).toEqual([]);
    expect(setHiddenIds('', ['m1'])).toEqual([]);
  });
});
