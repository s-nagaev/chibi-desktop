import { describe, expect, it } from 'vitest';

import {
  extensionOf,
  fileNameOf,
  languageForPath,
  parentDirectoryOf,
  viewerForPath,
} from './fileViewers';

describe('fileViewers path helpers', () => {
  it('extracts the file name from unix and windows paths', () => {
    expect(fileNameOf('/tmp/notes.md')).toBe('notes.md');
    expect(fileNameOf('C:\\Users\\sergio\\notes.md')).toBe('notes.md');
    expect(fileNameOf('README')).toBe('README');
  });

  it('extracts the parent directory, keeping a root', () => {
    expect(parentDirectoryOf('/tmp/work/notes.md')).toBe('/tmp/work');
    expect(parentDirectoryOf('/notes.md')).toBe('/');
    expect(parentDirectoryOf('C:\\work\\notes.md')).toBe('C:\\work');
    expect(parentDirectoryOf('notes.md')).toBe('');
  });

  it('lowercases the extension and treats dotfiles as extensionless', () => {
    expect(extensionOf('/tmp/notes.MD')).toBe('md');
    expect(extensionOf('/tmp/archive.tar.gz')).toBe('gz');
    expect(extensionOf('/tmp/.bashrc')).toBe('');
    expect(extensionOf('/tmp/no-extension')).toBe('');
  });
});

describe('viewerForPath', () => {
  it('maps plain text, logs and unknown extensions to the text viewer', () => {
    expect(viewerForPath('/tmp/notes.txt')).toBe('text');
    expect(viewerForPath('/tmp/server.log')).toBe('text');
    expect(viewerForPath('/tmp/LICENSE')).toBe('text');
    expect(viewerForPath('/tmp/archive.bin')).toBe('text');
  });

  it('maps markdown files to the markdown viewer', () => {
    expect(viewerForPath('/tmp/notes.md')).toBe('md');
    expect(viewerForPath('/tmp/notes.markdown')).toBe('md');
  });

  it('maps common source extensions to the code viewer', () => {
    expect(viewerForPath('/tmp/main.ts')).toBe('code');
    expect(viewerForPath('/tmp/App.svelte')).toBe('code');
    expect(viewerForPath('/tmp/script.py')).toBe('code');
    expect(viewerForPath('/tmp/lib.rs')).toBe('code');
    expect(viewerForPath('/tmp/data.json')).toBe('code');
    expect(viewerForPath('/tmp/style.css')).toBe('code');
  });

  it('is case-insensitive', () => {
    expect(viewerForPath('/tmp/NOTES.MD')).toBe('md');
    expect(viewerForPath('/tmp/MAIN.TS')).toBe('code');
    expect(viewerForPath('/tmp/README.TXT')).toBe('text');
  });
});

describe('languageForPath', () => {
  it('maps common extensions to hljs language ids', () => {
    expect(languageForPath('/tmp/main.ts')).toBe('typescript');
    expect(languageForPath('/tmp/main.tsx')).toBe('typescript');
    expect(languageForPath('/tmp/lib.rs')).toBe('rust');
    expect(languageForPath('/tmp/run.sh')).toBe('bash');
    expect(languageForPath('/tmp/config.yml')).toBe('yaml');
    expect(languageForPath('/tmp/App.svelte')).toBe('xml');
    expect(languageForPath('/tmp/readme.json')).toBe('json');
    expect(languageForPath('/tmp/style.scss')).toBe('scss');
    expect(languageForPath('/tmp/style.css')).toBe('less');
    expect(languageForPath('/tmp/style.less')).toBe('less');
  });

  it('is case-insensitive', () => {
    expect(languageForPath('/tmp/MAIN.TS')).toBe('typescript');
    expect(languageForPath('/tmp/Lib.RS')).toBe('rust');
    expect(languageForPath('/tmp/App.SVELTE')).toBe('xml');
  });

  it('returns null for unknown, missing and non-common-bundle extensions', () => {
    expect(languageForPath('/tmp/notes.txt')).toBeNull();
    expect(languageForPath('/tmp/LICENSE')).toBeNull();
    expect(languageForPath('/tmp/.bashrc')).toBeNull();
    expect(languageForPath('/tmp/archive.tar.gz')).toBeNull();
    expect(languageForPath('/tmp/main.dart')).toBeNull();
  });
});
