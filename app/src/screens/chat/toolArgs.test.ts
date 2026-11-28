import { describe, expect, it } from 'vitest';

import { ARGS_VALUE_MAX, formatToolArgs } from './toolArgs';

describe('formatToolArgs', () => {
  it('renders a short value whole', () => {
    expect(formatToolArgs({ file_path: '/tmp/notes.txt' })).toBe('file_path: /tmp/notes.txt');
  });

  it('renders several short keys separated by commas', () => {
    expect(formatToolArgs({ a: 1, b: true, c: 'x' })).toBe('a: 1, b: true, c: x');
  });

  it('truncates a long string with an ellipsis', () => {
    const long = 'a'.repeat(ARGS_VALUE_MAX + 40);
    expect(formatToolArgs({ query: long })).toBe(`query: ${'a'.repeat(ARGS_VALUE_MAX)}\u2026`);
  });

  it('keeps short strings at the limit untruncated', () => {
    const exact = 'b'.repeat(ARGS_VALUE_MAX);
    expect(formatToolArgs({ query: exact })).toBe(`query: ${exact}`);
  });

  it('shows the first two keys and a "+N more" tail past three keys', () => {
    expect(formatToolArgs({ a: 1, b: 2, c: 3, d: 4, e: 5 })).toBe('a: 1, b: 2, +3 more');
  });

  it('renders the oversize marker as "(truncated)"', () => {
    expect(formatToolArgs({ _truncated: true })).toBe('(truncated)');
  });

  it('appends a truncated suffix when the marker sits beside real keys', () => {
    expect(formatToolArgs({ a: 1, _truncated: true })).toBe('a: 1 (truncated)');
  });

  it('returns an empty string for absent or empty args', () => {
    expect(formatToolArgs(undefined)).toBe('');
    expect(formatToolArgs(null)).toBe('');
    expect(formatToolArgs({})).toBe('');
  });

  it('renders a bare scalar and an array as compact text', () => {
    expect(formatToolArgs('plain')).toBe('plain');
    expect(formatToolArgs(42)).toBe('42');
    expect(formatToolArgs(['a', 'b'])).toBe('["a","b"]');
  });

  it('bounds nested values through their serialized form', () => {
    const nested = { deep: { x: 'y'.repeat(ARGS_VALUE_MAX + 10) } };
    expect(formatToolArgs({ outer: nested })).toBe(`outer: ${truncateForTest(JSON.stringify(nested))}`);
  });
});

/** Mirror of the module's internal truncation, kept local to the assertion. */
function truncateForTest(text: string): string {
  return text.length > ARGS_VALUE_MAX ? `${text.slice(0, ARGS_VALUE_MAX)}\u2026` : text;
}
