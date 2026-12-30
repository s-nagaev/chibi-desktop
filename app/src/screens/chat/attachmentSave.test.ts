import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { transport } from '../../transport';
import type { MockTransport } from '../../transport/mock';
import { saveAttachmentFile } from './attachmentSave';
import type { AttachmentView } from './media';

// Same conventions as the surrounding suites: the shared MockTransport
// singleton, every test scripts the commands it depends on.
const mock = () => transport as MockTransport;
beforeEach(() => {
  mock().reset();
});

function view(over: Partial<AttachmentView> = {}): AttachmentView {
  return {
    id: 'att-1',
    kind: 'file',
    mimeType: 'application/pdf',
    filename: 'report.pdf',
    size: 1_234,
    source: 'file',
    payload: '/storage/threads/t1/uploads/report.pdf',
    caption: null,
    ...over,
  };
}

const DESTINATION = '/Users/me/Downloads/report.pdf';

afterEach(() => {
  vi.restoreAllMocks();
});

/** The shared singleton records every invocation; each test asserts its own. */
function freshInvocations(): void {
  mock().invocations.length = 0;
}

describe('saveAttachmentFile', () => {
  it('asks for a destination with the file name and copies it through download_attachment', async () => {
    mock()
      .respond('pick_save_path', DESTINATION)
      .respond('download_attachment', { savedPath: DESTINATION });
    freshInvocations();

    const outcome = await saveAttachmentFile(view());

    expect(outcome).toEqual({ status: 'saved', destination: DESTINATION });
    expect(mock().invocations.map((i) => ({ cmd: i.cmd, args: i.args }))).toEqual([
      { cmd: 'pick_save_path', args: { title: 'Save attachment', defaultName: 'report.pdf' } },
      {
        cmd: 'download_attachment',
        args: { sourcePath: view().payload, destinationPath: DESTINATION },
      },
    ]);
  });

  it('returns cancelled and copies nothing when the dialog is dismissed', async () => {
    mock().respond('pick_save_path', null);
    freshInvocations();

    const outcome = await saveAttachmentFile(view());

    expect(outcome).toEqual({ status: 'cancelled' });
    expect(mock().invocations.map((i) => i.cmd)).toEqual(['pick_save_path']);
  });

  it('returns the backend failure message when the copy fails', async () => {
    mock()
      .respond('pick_save_path', DESTINATION)
      .respondWith('download_attachment', () => {
        throw { code: 'invalid_value', message: 'attachment source is outside storage' };
      });
    freshInvocations();

    const outcome = await saveAttachmentFile(view());

    expect(outcome).toEqual({ status: 'failed', reason: 'attachment source is outside storage' });
    expect(mock().invocations.map((i) => i.cmd)).toEqual(['pick_save_path', 'download_attachment']);
  });

  it('returns the picker failure message when the dialog command fails', async () => {
    mock().respond('pick_save_path', new Error('save picker was dropped'));
    freshInvocations();

    const outcome = await saveAttachmentFile(view());

    expect(outcome).toEqual({ status: 'failed', reason: 'save picker was dropped' });
    expect(mock().invocations.map((i) => i.cmd)).toEqual(['pick_save_path']);
  });

  it('resolves an extension-less filename from the file bytes before the save dialog', async () => {
    const hash = 'c5a4a49145b54c9a94942b103345ffa3';
    const payload = `/storage/media/-100/9003/${hash}`;
    mock()
      .respond('resolve_attachment_filename', `${hash}.jpg`)
      .respond('pick_save_path', `/Users/me/Downloads/${hash}.jpg`)
      .respond('download_attachment', { savedPath: `/Users/me/Downloads/${hash}.jpg` });
    freshInvocations();

    const outcome = await saveAttachmentFile(
      view({ kind: 'image', mimeType: 'image/png', filename: hash, payload }),
    );

    expect(outcome).toEqual({
      status: 'saved',
      destination: `/Users/me/Downloads/${hash}.jpg`,
    });
    expect(mock().invocations.map((i) => ({ cmd: i.cmd, args: i.args }))).toEqual([
      {
        cmd: 'resolve_attachment_filename',
        args: { sourcePath: payload, filename: hash },
      },
      {
        cmd: 'pick_save_path',
        args: { title: 'Save attachment', defaultName: `${hash}.jpg` },
      },
      {
        cmd: 'download_attachment',
        args: { sourcePath: payload, destinationPath: `/Users/me/Downloads/${hash}.jpg` },
      },
    ]);
  });

  it('does not invoke resolve_attachment_filename for a name that has an extension', async () => {
    mock()
      .respond('pick_save_path', DESTINATION)
      .respond('download_attachment', { savedPath: DESTINATION });
    freshInvocations();

    await saveAttachmentFile(view());

    expect(mock().invocations.map((i) => i.cmd)).not.toContain('resolve_attachment_filename');
  });
});
