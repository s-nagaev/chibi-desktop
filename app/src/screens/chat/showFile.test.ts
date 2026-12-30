import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { transport } from '../../transport';
import type { MockTransport } from '../../transport/mock';
import type { StoredThread } from '../../transport/types';
import { handleShowFileEvent, attachShowFileEvents } from './showFile';
import { splitView } from './splitView.svelte';
import { resetPaneOwnership } from './paneOwnership';

const mock = () => transport as MockTransport;

function storedThread(id: string, title: string): StoredThread {
  return {
    id,
    title,
    createdAt: 1_000,
    messages: [{ id: `${id}-m1`, role: 'user', content: 'question' }],
    lastModel: null,
  };
}

function seedThreads(threads: Record<string, StoredThread>): void {
  mock()
    .respond('get_ready_info', {
      protocolVersion: 1,
      commands: [],
      models: false,
      subagents: false,
      toolEvents: false,
    })
    .respond('get_cwd', undefined)
    .respond('thread_list', [])
    .respondWith('thread_load', (raw) => {
      const { threadId } = raw as { threadId: string };
      const stored = threads[threadId];
      if (stored === undefined) throw new Error(`no snapshot for ${threadId}`);
      return stored;
    })
    .respondWith('thread_save', (raw) => {
      const { thread } = raw as { thread: StoredThread };
      return {
        id: thread.id,
        title: thread.title,
        createdAt: thread.createdAt ?? 0,
        updatedAt: Date.now(),
        messageCount: thread.messages.length,
      };
    });
}

/** Canonical paths of the store's file panes, in pane order. */
function filePaths(): string[] {
  return splitView.panes.flatMap((pane) => (pane.kind === 'file' ? [pane.path] : []));
}

function approvedPaths(): string[] {
  return mock()
    .invocations.filter((i) => i.cmd === 'approve_view_file')
    .map((i) => (i.args as { path: string }).path);
}

/** A store showing `threadId` in its chat pane, ready for show_file events. */
async function storeWithThreadOnScreen(threadId = 'thread-1'): Promise<void> {
  seedThreads({ [threadId]: storedThread(threadId, 'One') });
  mock().respondWith('approve_view_file', (raw) => (raw as { path: string }).path);
  await splitView.restore();
  await splitView.openInSplit(threadId);
  mock().invocations.length = 0;
}

beforeEach(() => {
  mock().reset();
  localStorage.clear();
  splitView.teardown();
  resetPaneOwnership();
  mock().invocations.length = 0;
});

afterEach(() => {
  splitView.teardown();
  resetPaneOwnership();
});

describe('handleShowFileEvent', () => {
  it('approves the event path and opens a file pane with the canonical path', async () => {
    await storeWithThreadOnScreen('thread-1');
    mock().respondWith('approve_view_file', (raw) => `/real${(raw as { path: string }).path}`);
    const notify = vi.fn();

    await handleShowFileEvent({ threadId: 'thread-1', path: '/tmp/notes.md' }, notify);

    expect(approvedPaths()).toEqual(['/tmp/notes.md']);
    expect(filePaths()).toEqual(['/real/tmp/notes.md']);
    expect(notify).not.toHaveBeenCalled();
  });

  it('swallows an event for a thread that is not on screen', async () => {
    await storeWithThreadOnScreen('thread-1');
    const notify = vi.fn();

    await handleShowFileEvent({ threadId: 'thread-other', path: '/tmp/notes.md' }, notify);

    expect(mock().invocations).toEqual([]);
    expect(filePaths()).toEqual([]);
    expect(notify).not.toHaveBeenCalled();
  });

  it('swallows an event without a thread id', async () => {
    await storeWithThreadOnScreen('thread-1');
    const notify = vi.fn();

    await handleShowFileEvent({ threadId: '', path: '/tmp/notes.md' }, notify);
    await handleShowFileEvent({ path: '/tmp/notes.md' } as never, notify);

    expect(mock().invocations).toEqual([]);
    expect(filePaths()).toEqual([]);
    expect(notify).not.toHaveBeenCalled();
  });

  it('swallows a failed approval without an unhandled rejection', async () => {
    await storeWithThreadOnScreen('thread-1');
    mock().respondWith('approve_view_file', () => {
      throw new Error('not found');
    });
    const notify = vi.fn();

    await expect(
      handleShowFileEvent({ threadId: 'thread-1', path: '/tmp/missing.md' }, notify),
    ).resolves.toBeUndefined();

    expect(approvedPaths()).toEqual(['/tmp/missing.md']);
    expect(filePaths()).toEqual([]);
    expect(notify).not.toHaveBeenCalled();
  });

  it('shows the pane-cap toast when the split view is full and adds no pane', async () => {
    await storeWithThreadOnScreen('thread-1');
    mock().respondWith('approve_view_file', (raw) => (raw as { path: string }).path);
    // Fill the split view to the cap: the show_file pane is refused.
    splitView.openFile('/tmp/first.md');
    const notify = vi.fn();
    expect(splitView.panes).toHaveLength(3);
    expect(splitView.paneOfThread('thread-1')).not.toBeNull();

    await handleShowFileEvent({ threadId: 'thread-1', path: '/tmp/third.md' }, notify);

    expect(splitView.panes).toHaveLength(3);
    expect(filePaths()).toEqual(['/tmp/first.md']);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith('Split view holds at most 3 panes. Close a pane first.');
  });

  it('activates the existing pane for a duplicate path instead of adding one', async () => {
    await storeWithThreadOnScreen('thread-1');
    mock().respondWith('approve_view_file', (raw) => (raw as { path: string }).path);
    const notify = vi.fn();

    await handleShowFileEvent({ threadId: 'thread-1', path: '/tmp/notes.md' }, notify);
    const pane = splitView.paneOfFile('/tmp/notes.md');
    expect(pane).not.toBeNull();
    expect(splitView.activePaneId).toBe(pane?.id);
    if (pane) splitView.setActivePane(splitView.panes[0].id);

    await handleShowFileEvent({ threadId: 'thread-1', path: '/tmp/notes.md' }, notify);

    expect(filePaths()).toEqual(['/tmp/notes.md']);
    expect(splitView.panes.filter((p) => p.kind === 'file')).toHaveLength(1);
    expect(splitView.activePaneId).toBe(pane?.id);
    expect(notify).not.toHaveBeenCalled();
  });
});

describe('attachShowFileEvents', () => {
  it('subscribes to show_file, routes a visible-thread event and unlistens', async () => {
    await storeWithThreadOnScreen('thread-1');
    mock().respondWith('approve_view_file', (raw) => (raw as { path: string }).path);
    const notify = vi.fn();

    const off = attachShowFileEvents(notify);
    mock().emit('backend://show_file', { threadId: 'thread-1', path: '/tmp/notes.md' });
    await vi.waitFor(() => expect(filePaths()).toEqual(['/tmp/notes.md']));

    off();
    mock().emit('backend://show_file', { threadId: 'thread-1', path: '/tmp/other.md' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(filePaths()).toEqual(['/tmp/notes.md']);
    expect(notify).not.toHaveBeenCalled();
  });
});
