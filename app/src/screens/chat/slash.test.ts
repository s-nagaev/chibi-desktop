import { describe, expect, it } from 'vitest';

import { isLocalCommand, matchSlashCommands, parseSlash, SLASH_COMMANDS } from './slash';

describe('parseSlash', () => {
  it('splits command and rest', () => {
    expect(parseSlash('/model opus extra')).toEqual({ name: '/model', rest: 'opus extra' });
    expect(parseSlash('/clear')).toEqual({ name: '/clear', rest: '' });
  });

  it('rejects non-commands and bare slashes', () => {
    expect(parseSlash('hello /model')).toBeNull();
    expect(parseSlash('/')).toBeNull();
  });
});

describe('matchSlashCommands', () => {
  it('offers the full catalog when nothing is advertised', () => {
    expect(matchSlashCommands('/', [])).toEqual(SLASH_COMMANDS);
  });

  it('filters by prefix', () => {
    const names = matchSlashCommands('/c', []).map((c) => c.name);
    expect(names).toEqual(['/cwd', '/clear']);
  });

  it('gates by the advertised commands list', () => {
    const advertised = ['/model', 'status'];
    const names = matchSlashCommands('/', advertised).map((c) => c.name);
    expect(names).toEqual(['/model', '/status']);
  });

  it('returns nothing for plain text input', () => {
    expect(matchSlashCommands('hello', [])).toEqual([]);
  });
});

describe('isLocalCommand', () => {
  it('marks /clear as local and others as prompts', () => {
    expect(isLocalCommand('/clear')).toBe(true);
    expect(isLocalCommand('/model gpt')).toBe(false);
    expect(isLocalCommand('hello')).toBe(false);
  });
});
