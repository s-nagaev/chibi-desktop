import { describe, expect, it } from 'vitest';

import {
  IMAGE_EXTENSIONS,
  PDF_EXTENSIONS,
  VIDEO_EXTENSIONS,
  extensionOf,
  fileNameOf,
  languageForPath,
  parentDirectoryOf,
  uriComponent,
  viewerForPath,
  viewfileUrl,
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

  it('maps image extensions to the image viewer', () => {
    for (const ext of ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'ico', 'avif']) {
      expect(viewerForPath(`/tmp/picture.${ext}`)).toBe('image');
      expect(IMAGE_EXTENSIONS.has(ext)).toBe(true);
    }
  });

  it('maps video extensions to the video viewer', () => {
    for (const ext of ['mp4', 'webm', 'mov', 'm4v', 'ogv']) {
      expect(viewerForPath(`/tmp/clip.${ext}`)).toBe('video');
      expect(VIDEO_EXTENSIONS.has(ext)).toBe(true);
    }
  });

  it('maps pdf files to the pdf viewer', () => {
    expect(viewerForPath('/some/report.pdf')).toBe('pdf');
    expect(viewerForPath('/tmp/REPORT.PDF')).toBe('pdf');
    expect(PDF_EXTENSIONS.has('pdf')).toBe(true);
  });

  it('is case-insensitive', () => {
    expect(viewerForPath('/tmp/NOTES.MD')).toBe('md');
    expect(viewerForPath('/tmp/MAIN.TS')).toBe('code');
    expect(viewerForPath('/tmp/README.TXT')).toBe('text');
    expect(viewerForPath('/tmp/PHOTO.PNG')).toBe('image');
    expect(viewerForPath('/tmp/CLIP.MP4')).toBe('video');
    expect(viewerForPath('/tmp/PHOTO.JPEG')).toBe('image');
    expect(viewerForPath('/tmp/CLIP.MOV')).toBe('video');
    expect(viewerForPath('/tmp/REPORT.PDF')).toBe('pdf');
  });

  it('keeps image-only and video-only extensions on one side each', () => {
    expect(IMAGE_EXTENSIONS.has('mp4')).toBe(false);
    expect(VIDEO_EXTENSIONS.has('png')).toBe(false);
    expect(PDF_EXTENSIONS.has('png')).toBe(false);
  });
});

describe('viewfileUrl', () => {
  it('builds viewfile://localhost/ with the whole path percent-encoded', () => {
    expect(viewfileUrl('/Users/dev/chibi-bot/data/media/1/42/u.png')).toBe(
      'viewfile://localhost/%2FUsers%2Fdev%2Fchibi-bot%2Fdata%2Fmedia%2F1%2F42%2Fu.png',
    );
  });

  it('encodes spaces', () => {
    expect(viewfileUrl('/data/my folder/my photo.png')).toBe(
      'viewfile://localhost/%2Fdata%2Fmy%20folder%2Fmy%20photo.png',
    );
  });

  it('encodes non-ASCII characters as UTF-8 percent escapes', () => {
    // Mirrors the Rust test viewfile_uri_matches_the_asset_uri_shape_and_round_trips.
    expect(viewfileUrl('/data/a b/世界 (1).mp4')).toBe(
      'viewfile://localhost/%2Fdata%2Fa%20b%2F%E4%B8%96%E7%95%8C%20(1).mp4',
    );
    expect(viewfileUrl('/tmp/фото.png')).toBe(
      'viewfile://localhost/%2Ftmp%2F%D1%84%D0%BE%D1%82%D0%BE.png',
    );
  });

  it('keeps the unreserved characters the Rust uri_component keeps', () => {
    expect(viewfileUrl('/data/file-name_v2.0(1)!.png')).toBe(
      'viewfile://localhost/%2Fdata%2Ffile-name_v2.0(1)!.png',
    );
    expect(uriComponent("-_.!~*'()")).toBe("-_.!~*'()");
  });

  it('encodes every reserved character with uppercase hex', () => {
    expect(uriComponent('/?#&=+%,:;@[]')).toBe('%2F%3F%23%26%3D%2B%25%2C%3A%3B%40%5B%5D');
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
