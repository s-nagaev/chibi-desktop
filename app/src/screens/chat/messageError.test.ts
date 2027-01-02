import { describe, expect, it } from 'vitest';

import type { StoredMessageError } from '../../transport/types';
import { fromStoredError, toStoredError } from './messageError';

describe('messageError codec', () => {
  it('snapshots an absent marker as null', () => {
    expect(toStoredError(undefined)).toBeNull();
  });

  it('snapshots a marker as an equal plain copy that shares nothing with the source', () => {
    const live = { code: 'cancelled', message: 'interrupted by user' };
    const stored = toStoredError(live);
    expect(stored).toEqual({ code: 'cancelled', message: 'interrupted by user' });
    expect(stored).not.toBe(live);
    live.code = 'mutated';
    live.message = 'mutated too';
    expect(stored).toEqual({ code: 'cancelled', message: 'interrupted by user' });
  });

  it('reads a missing stored value as no marker', () => {
    expect(fromStoredError(null)).toBeUndefined();
    expect(fromStoredError(undefined)).toBeUndefined();
  });

  it('reads a well-formed stored value as a fresh copy', () => {
    const raw: StoredMessageError = { code: 'upstream_timeout', message: 'upstream 500' };
    const live = fromStoredError(raw);
    expect(live).toEqual({ code: 'upstream_timeout', message: 'upstream 500' });
    expect(live).not.toBe(raw);
    raw.code = 'mutated';
    expect(live).toEqual({ code: 'upstream_timeout', message: 'upstream 500' });
  });

  it('drops every malformed stored value instead of rendering it', () => {
    const malformed: unknown[] = [
      'boom',
      5,
      [],
      {},
      { code: 'x' },
      { message: 'y' },
      { code: 5, message: 'm' },
      { code: 'c', message: null },
    ];
    for (const raw of malformed) {
      expect(fromStoredError(raw as StoredMessageError)).toBeUndefined();
    }
  });

  it('accepts empty strings: an empty detail is not a reason to drop the marker', () => {
    expect(fromStoredError({ code: '', message: '' })).toEqual({ code: '', message: '' });
  });

  it('round-trips a well-formed marker', () => {
    const marker = { code: 'send_failed', message: 'bridge closed' };
    expect(fromStoredError(toStoredError(marker))).toEqual(marker);
  });
});
