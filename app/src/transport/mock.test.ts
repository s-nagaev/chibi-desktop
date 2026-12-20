import { describe, expect, it, vi } from 'vitest';

import type { MockTransport } from './mock';

/** Fresh MockTransport per test (module singletons must not leak scripts). */
async function freshTransport(): Promise<MockTransport> {
  vi.resetModules();
  const mod = await import('./mock');
  return new mod.MockTransport();
}

// Store modules are imported fresh alongside their transport in each test
// file; see the per-file dynamic imports in the store tests.

describe('MockTransport', () => {
  it('delivers scripted events to subscribers and honors unlisten', async () => {
    const transport = await freshTransport();
    const handler = vi.fn();
    const payload = { state: 'connected', mock: true };

    const unlisten = transport.on('backend://connection', handler);
    transport.emit('backend://connection', payload);
    expect(handler).toHaveBeenCalledWith(payload);

    unlisten();
    transport.emit('backend://connection', payload);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('supports multiple subscribers per event', async () => {
    const transport = await freshTransport();
    const a = vi.fn();
    const b = vi.fn();
    transport.on('backend://connection', a);
    transport.on('backend://connection', b);
    transport.emit('backend://connection', { state: 'connected' });
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);
  });

  it('resolves invoke with the scripted value', async () => {
    const transport = await freshTransport();
    const ready = { protocolVersion: 1, commands: ['/model'], models: true };
    transport.respond('get_ready_info', ready);

    await expect(transport.invoke('get_ready_info')).resolves.toEqual(ready);
    expect(transport.invocations).toEqual([{ cmd: 'get_ready_info', args: undefined }]);
  });

  it('rejects invoke with a scripted error and records the call', async () => {
    const transport = await freshTransport();
    transport.respond('thread_load', Object.assign(new Error('boom'), { code: 'not_found' }));

    await expect(transport.invoke('thread_load', { threadId: 'x' })).rejects.toThrow('boom');
    expect(transport.invocations).toEqual([{ cmd: 'thread_load', args: { threadId: 'x' } }]);
  });

  it('throws when a command has no script', async () => {
    const transport = await freshTransport();
    await expect(transport.invoke('app_version')).rejects.toThrow('no script for command');
  });

  it('computes scripted results from the args', async () => {
    const transport = await freshTransport();
    transport.respondWith('thread_load', (args) => ({
      id: (args as { threadId: string }).threadId,
      title: 'by args',
      messages: [],
    }));

    const thread = await transport.invoke('thread_load', { threadId: 't1' });
    expect(thread).toEqual({ id: 't1', title: 'by args', messages: [] });
  });

  it('pumps the queued events in delay order, auto-pumping by default', async () => {
    const transport = await freshTransport();
    const seen: string[] = [];
    transport.on('backend://connection', (event) => seen.push(event.state));
    transport.on('backend://ready', () => seen.push('ready'));

    transport
      .queueEvent('backend://connection', { state: 'connecting' })
      .queueEvent('backend://ready', { protocolVersion: 1, commands: [], models: false })
      .queueEvent('backend://connection', { state: 'connected' }, 5);

    await vi.waitFor(() => expect(seen).toEqual(['connecting', 'ready', 'connected']));
  });

  it('defers auto-pumped events with a delay without blocking the queue call', async () => {
    const transport = await freshTransport();
    const handler = vi.fn();
    transport.on('backend://connection', handler);

    transport.queueEvent('backend://connection', { state: 'connected' }, 20);
    expect(handler).not.toHaveBeenCalled();

    await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(1));
  });
});

describe('MockTransport file-pane defaults', () => {
  it('answers pick_view_files with an empty list when unscripted', async () => {
    const transport = await freshTransport();
    await expect(transport.invoke('pick_view_files', { title: 'Open file' })).resolves.toEqual(
      [],
    );
  });

  it('echoes the path for approve_view_file and answers empty text for read_text_file', async () => {
    const transport = await freshTransport();
    await expect(transport.invoke('approve_view_file', { path: '/tmp/notes.md' })).resolves.toBe(
      '/tmp/notes.md',
    );
    await expect(
      transport.invoke('read_text_file', { path: '/tmp/notes.md' }),
    ).resolves.toEqual({ kind: 'text', content: '', truncated: false, size: 0, mtime: null });
  });

  it('lets a scripted responder override the defaults', async () => {
    const transport = await freshTransport();
    transport.respond('pick_view_files', ['/tmp/picked.md']);
    transport.respond('read_text_file', {
      kind: 'text',
      content: 'hi',
      truncated: false,
      size: 2,
      mtime: null,
    });
    await expect(transport.invoke('pick_view_files', {})).resolves.toEqual(['/tmp/picked.md']);
    await expect(transport.invoke('read_text_file', { path: '/tmp/picked.md' })).resolves.toEqual({
      kind: 'text',
      content: 'hi',
      truncated: false,
      size: 2,
      mtime: null,
    });
  });
});
