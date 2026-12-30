import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { transport } from '../../transport';
import type { MockTransport } from '../../transport/mock';
import { hasExtension, resolveAttachmentFilename } from './attachmentNames';

const mock = () => transport as MockTransport;
beforeEach(() => {
  mock().reset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

function view(over: Partial<{ filename: string; payload: string; source: 'file' | 'url' }> = {}) {
  return {
    filename: 'c5a4a49145b54c9a94942b103345ffa3',
    payload: '/Users/dev/chibi-bot/data/media/-100/9003/c5a4a49145b54c9a94942b103345ffa3',
    source: 'file' as const,
    ...over,
  };
}

describe('hasExtension', () => {
  it('accepts dotted names with a non-empty suffix', () => {
    expect(hasExtension('photo.png')).toBe(true);
    expect(hasExtension('archive.tar.gz')).toBe(true);
    expect(hasExtension('dir/sub/cover.jpg')).toBe(true);
    expect(hasExtension('C:\\Users\\me\\report.pdf')).toBe(true);
  });

  it('rejects bare hashes, hidden dotfiles and trailing dots', () => {
    expect(hasExtension('c5a4a49145b54c9a94942b103345ffa3')).toBe(false);
    expect(hasExtension('')).toBe(false);
    expect(hasExtension('.bashrc')).toBe(false);
    expect(hasExtension('name.')).toBe(false);
    expect(hasExtension('dir.with.dots/name')).toBe(false);
  });
});

describe('resolveAttachmentFilename', () => {
  it('returns a name that already has an extension without invoking the command', async () => {
    mock().invocations.length = 0;
    const result = await resolveAttachmentFilename(view({ filename: 'photo.png' }));

    expect(result).toBe('photo.png');
    expect(mock().invocations).toEqual([]);
  });

  it('invokes the command once for an extension-less name and caches the result', async () => {
    mock().invocations.length = 0;
    mock().respondWith('resolve_attachment_filename', (args) => {
      const { filename } = args as { filename: string };
      return `${filename}.jpg`;
    });

    const first = await resolveAttachmentFilename(view());
    const second = await resolveAttachmentFilename(view());

    expect(first).toBe('c5a4a49145b54c9a94942b103345ffa3.jpg');
    expect(second).toBe('c5a4a49145b54c9a94942b103345ffa3.jpg');
    expect(
      mock().invocations.filter((i) => i.cmd === 'resolve_attachment_filename'),
    ).toHaveLength(1);
  });

  it('passes the payload and filename to the command', async () => {
    mock().invocations.length = 0;
    mock().respond('resolve_attachment_filename', 'other-hash.webp');

    await resolveAttachmentFilename(
      view({
        filename: 'other-hash',
        payload: '/Users/dev/chibi-bot/data/media/-100/9003/other-hash',
      }),
    );

    expect(mock().invocations).toEqual([
      {
        cmd: 'resolve_attachment_filename',
        args: {
          sourcePath: '/Users/dev/chibi-bot/data/media/-100/9003/other-hash',
          filename: 'other-hash',
        },
      },
    ]);
  });

  it('returns the original filename when the command fails', async () => {
    mock().respondWith('resolve_attachment_filename', () => {
      throw { code: 'not_found', message: 'attachment not found' };
    });

    const result = await resolveAttachmentFilename(
      view({ filename: 'failing-hash', payload: '/storage/failing-hash' }),
    );

    expect(result).toBe('failing-hash');
  });

  it('does not invoke the command for remote url attachments', async () => {
    mock().invocations.length = 0;
    const result = await resolveAttachmentFilename(
      view({ filename: 'remote-hash', payload: 'https://example.com/asset', source: 'url' }),
    );

    expect(result).toBe('remote-hash');
    expect(mock().invocations).toEqual([]);
  });
});
