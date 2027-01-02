import { beforeEach, describe, expect, it } from 'vitest';

import { transport } from '../transport';
import type { MockTransport } from '../transport/mock';
import type { StoredThread, ThreadMeta } from '../transport/types';
import { threads } from './threads.svelte';

const mock = () => transport as MockTransport;
beforeEach(() => {
  mock().reset();
  mock().respond('thread_list', []);
});

function meta(thread: StoredThread): ThreadMeta {
  return {
    id: thread.id,
    title: thread.title,
    createdAt: thread.createdAt ?? 0,
    updatedAt: thread.updatedAt ?? 0,
    messageCount: thread.messages.length,
  };
}

function stored(id: string, contents: string[]): StoredThread {
  return {
    id,
    title: id,
    createdAt: 1,
    messages: contents.map((content, i) => ({ id: `${id}-m${i}`, role: 'user', content })),
  };
}

describe('ThreadsStore serialization', () => {
  it('never persists an older snapshot after a newer one for the same thread', async () => {
    const writes: { content: string[] }[] = [];
    let releaseFirst: () => void = () => {};
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let saveCount = 0;
    mock().respondWith('thread_save', async (args) => {
      const thread = (args as { thread: StoredThread }).thread;
      saveCount++;
      if (saveCount === 1) await firstGate;
      writes.push({ content: thread.messages.map((m) => m.content) });
      return meta(thread);
    });

    const older = threads.save(stored('t-1', ['first']));
    const newer = threads.save(stored('t-1', ['first', 'second']));
    // Both saves were requested; the second is queued behind the first.
    releaseFirst();
    await Promise.all([older, newer]);

    expect(writes.map((w) => w.content)).toEqual([['first'], ['first', 'second']]);
    // The last persisted array is the newest one, never the older one.
    expect(writes[writes.length - 1].content).toEqual(['first', 'second']);
  });

  it('runs load-modify-save updates under the same lock as saves', async () => {
    const store = new Map<string, StoredThread>([
      ['t-1', stored('t-1', ['kept'])],
    ]);
    mock()
      .respondWith('thread_load', (args) => {
        const id = (args as { threadId: string }).threadId;
        const value = store.get(id);
        if (!value) throw new Error(`no snapshot for ${id}`);
        return JSON.parse(JSON.stringify(value)) as StoredThread;
      })
      .respondWith('thread_save', (args) => {
        const thread = (args as { thread: StoredThread }).thread;
        store.set(thread.id, JSON.parse(JSON.stringify(thread)) as StoredThread);
        return meta(thread);
      });

    // A rename and a group move of the same background thread started in the
    // same tick: both apply to the latest stored state, neither is lost.
    await Promise.all([
      threads.renameStored('t-1', 'Renamed'),
      threads.setGroup('t-1', 'Work'),
    ]);

    expect(store.get('t-1')?.title).toBe('Renamed');
    expect(store.get('t-1')?.group).toBe('Work');
    expect(store.get('t-1')?.messages.map((m) => m.content)).toEqual(['kept']);
  });

  it('keeps a thread dock across a rename, a group move and an appended message', async () => {
    const dock = {
      tools: [
        {
          id: 'c1',
          requestId: 'r1',
          name: 'bash',
          state: 'done' as const,
          ok: true,
          startedAt: 10,
          endedAt: 20,
          expiresAt: 300_020,
        },
      ],
      subs: [],
    };
    const store = new Map<string, StoredThread>([
      ['t-1', { ...stored('t-1', ['kept']), dock }],
    ]);
    mock()
      .respondWith('thread_load', (args) => {
        const id = (args as { threadId: string }).threadId;
        const value = store.get(id);
        if (!value) throw new Error(`no snapshot for ${id}`);
        return JSON.parse(JSON.stringify(value)) as StoredThread;
      })
      .respondWith('thread_save', (args) => {
        const thread = (args as { thread: StoredThread }).thread;
        store.set(thread.id, JSON.parse(JSON.stringify(thread)) as StoredThread);
        return meta(thread);
      });

    await threads.renameStored('t-1', 'Renamed');
    expect(store.get('t-1')?.dock).toMatchObject(dock);
    await threads.setGroup('t-1', 'Work');
    expect(store.get('t-1')?.dock).toMatchObject(dock);
    await threads.appendUserMessage('t-1', 'extra');
    expect(store.get('t-1')?.dock).toMatchObject(dock);
    expect(store.get('t-1')?.messages.map((m) => m.content)).toEqual(['kept', 'extra']);
  });

  it('keeps the queue moving after a failed operation', async () => {
    const writes: string[] = [];
    let saveCount = 0;
    mock().respondWith('thread_save', (args) => {
      const thread = (args as { thread: StoredThread }).thread;
      saveCount++;
      if (saveCount === 1) throw new Error('disk full');
      writes.push(thread.title);
      return meta(thread);
    });

    const failed = threads.save(stored('t-1', ['first']));
    const next = threads.save({ ...stored('t-1', ['first']), title: 'next' });
    await expect(failed).rejects.toThrow('disk full');
    await next;
    expect(writes).toEqual(['next']);
  });
});
