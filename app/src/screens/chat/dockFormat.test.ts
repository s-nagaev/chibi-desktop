import { describe, expect, it } from 'vitest';

import { clockTime, fmtDur } from './dockFormat';

describe('dock formatters', () => {
  it('formats a duration as unpadded minutes and two-digit seconds', () => {
    expect(fmtDur(0)).toBe('0:00');
    expect(fmtDur(7_000)).toBe('0:07');
    expect(fmtDur(299_000)).toBe('4:59');
    expect(fmtDur(723_000)).toBe('12:03');
    // Sub-second remainders and negative clocks never render a partial second.
    expect(fmtDur(999)).toBe('0:00');
    expect(fmtDur(12_345)).toBe('0:12');
    expect(fmtDur(-5_000)).toBe('0:00');
  });

  it('formats a timestamp as the local wall clock time', () => {
    expect(clockTime(new Date(2026, 11, 31, 9, 5, 7).getTime())).toBe('09:05:07');
    expect(clockTime(new Date(2026, 0, 1, 23, 59, 59).getTime())).toBe('23:59:59');
    expect(clockTime(new Date(2026, 5, 15, 12, 0, 0).getTime())).toBe('12:00:00');
  });
});
