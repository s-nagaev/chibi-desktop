/**
 * Unit coverage for the Settings update-state resolution: strict semver
 * parsing (the `0.0.0+unknown` editable-checkout marker must never offer an
 * update) and the three-way comparison against the PyPI latest.
 */
import { describe, expect, it } from 'vitest';

import { parseVersion, resolveBackendUpdateState } from './version';

describe('parseVersion', () => {
  it('accepts an exact major.minor.patch triple', () => {
    expect(parseVersion('1.23.3')).toEqual([1, 23, 3]);
    expect(parseVersion(' 0.1.0 ')).toEqual([0, 1, 0]);
  });

  it('rejects build tags, rc suffixes and non-semver strings', () => {
    expect(parseVersion('0.0.0+unknown')).toBeNull();
    expect(parseVersion('1.2.3rc1')).toBeNull();
    expect(parseVersion('1.2')).toBeNull();
    expect(parseVersion('dev')).toBeNull();
    expect(parseVersion('')).toBeNull();
    expect(parseVersion(null)).toBeNull();
    expect(parseVersion(undefined)).toBeNull();
  });
});

describe('resolveBackendUpdateState', () => {
  it('is unknown while either side is missing or unparseable', () => {
    expect(resolveBackendUpdateState(null, '1.0.0')).toBe('unknown');
    expect(resolveBackendUpdateState('1.0.0', null)).toBe('unknown');
    expect(resolveBackendUpdateState('0.0.0+unknown', '1.0.0')).toBe('unknown');
    expect(resolveBackendUpdateState('1.0.0', '1.0.0rc1')).toBe('unknown');
  });

  it('sees a newer PyPI release', () => {
    expect(resolveBackendUpdateState('1.23.3', '1.24.0')).toBe('update-available');
    expect(resolveBackendUpdateState('0.9.9', '1.0.0')).toBe('update-available');
  });

  it('treats equality as up to date', () => {
    expect(resolveBackendUpdateState('1.23.3', '1.23.3')).toBe('up-to-date');
  });

  it('never offers an update when the local build is newer', () => {
    expect(resolveBackendUpdateState('1.24.0', '1.23.3')).toBe('local-newer');
  });

  it('compares numerically, not lexicographically', () => {
    expect(resolveBackendUpdateState('1.2.10', '1.2.9')).toBe('local-newer');
    expect(resolveBackendUpdateState('1.2.9', '1.2.10')).toBe('update-available');
  });
});
