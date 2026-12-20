import { beforeEach, describe, expect, it } from 'vitest';

import { transport } from '../../transport';
import type { MockTransport } from '../../transport/mock';
import type { StoredThread } from '../../transport/types';
import {
  MAX_PANES,
  PANE_MIN_WIDTH,
  SPLIT_VIEW_STORAGE_KEY,
  SplitViewStore,
} from './splitView.svelte';
import { resetPaneOwnership } from './paneOwnership';

const mock = () => transport as MockTransport;

const READY_SEED = {
  protocolVersion: 1,
  commands: [],
  models: false,
  subagents: false,
  toolEvents: false,
};

function storedThread(id: string, title: string): StoredThread {
  return {
    id,
    title,
    createdAt: 1_000,
    messages: [{ id: `${id}-m1`, role: 'user', content: 'question' }],
    lastModel: null,
  };
}

function seedThreads(threadsById: Record<string, StoredThread>): void {
  mock()
    .respond('get_ready_info', READY_SEED)
    .respond('get_cwd', undefined)
    .respond('thread_list', [])
    .respondWith('thread_load', (raw) => {
      const args = raw as { threadId: string };
      const stored = threadsById[args.threadId];
      if (!stored) throw new Error(`no snapshot for ${args.threadId}`);
      return stored;
    })
    .respondWith('thread_save', (raw) => {
      const args = raw as { thread: StoredThread };
      return {
        id: args.thread.id,
        title: args.thread.title,
        createdAt: args.thread.createdAt ?? 0,
        updatedAt: Date.now(),
        messageCount: args.thread.messages.length,
      };
    });
}

/** A fresh store restored against an empty persistence (one blank pane). */
async function blankStore(threadsById: Record<string, StoredThread> = {}): Promise<SplitViewStore> {
  seedThreads(threadsById);
  const store = new SplitViewStore(transport);
  await store.restore();
  return store;
}

function persistedData(): {
  threadIds: string[];
  activeIndex: number;
  widths: number[];
  sidebarCollapsed: boolean;
} {
  const raw = localStorage.getItem(SPLIT_VIEW_STORAGE_KEY);
  expect(raw).not.toBeNull();
  return JSON.parse(raw as string);
}

beforeEach(() => {
  resetPaneOwnership();
  localStorage.clear();
});

describe('SplitViewStore pane lifecycle', () => {
  it('restores to a single blank pane when nothing was persisted', async () => {
    const store = await blankStore();
    expect(store.panes).toHaveLength(1);
    expect(store.panes[0].chat.threadId).toBe('');
    expect(store.activePane?.id).toBe(store.panes[0].id);
  });

  it('opens a split pane to the right of the active one and activates it', async () => {
    const store = await blankStore({
      'thread-1': storedThread('thread-1', 'One'),
      'thread-2': storedThread('thread-2', 'Two'),
    });
    await store.openInSplit('thread-1');
    expect(store.panes).toHaveLength(2);
    expect(store.panes[0].chat.threadId).toBe('');
    expect(store.panes[1].chat.threadId).toBe('thread-1');
    expect(store.activePane?.id).toBe(store.panes[1].id);

    // The next split pane inserts right of the CURRENT active pane (now the
    // second one, index 1), so the new pane lands at index 2.
    await store.openInSplit('thread-2');
    expect(store.panes.map((p) => p.chat.threadId)).toEqual(['', 'thread-1', 'thread-2']);
    expect(store.activePane?.chat.threadId).toBe('thread-2');
  });

  it('returns the typed limit result at MAX_PANES without adding a pane', async () => {
    const store = await blankStore({
      'thread-1': storedThread('thread-1', 'One'),
      'thread-2': storedThread('thread-2', 'Two'),
      'thread-3': storedThread('thread-3', 'Three'),
    });
    await store.openInSplit('thread-1');
    await store.openInSplit('thread-2');
    expect(store.panes).toHaveLength(MAX_PANES);
    const before = store.panes.map((p) => p.id);
    const result = await store.openInSplit('thread-3');
    expect(result).toEqual({ ok: false, reason: 'limit' });
    expect(store.panes.map((p) => p.id)).toEqual(before);
  });

  it('dedupes a thread already shown in a pane by activating it', async () => {
    const store = await blankStore({ 'thread-1': storedThread('thread-1', 'One') });
    const first = await store.openInSplit('thread-1');
    expect(first.ok).toBe(true);
    const paneId = first.ok ? first.pane.id : '';
    const again = await store.openInSplit('thread-1');
    expect(again.ok).toBe(true);
    if (again.ok) expect(again.pane.id).toBe(paneId);
    expect(store.panes).toHaveLength(2);
    expect(store.activePane?.id).toBe(paneId);
  });

  it('openInActivePane activates an existing pane instead of reopening the thread', async () => {
    const store = await blankStore({
      'thread-1': storedThread('thread-1', 'One'),
      'thread-2': storedThread('thread-2', 'Two'),
      'thread-3': storedThread('thread-3', 'Three'),
    });
    await store.openInSplit('thread-1');
    await store.openInSplit('thread-2');
    // panes: [blank, thread-1, thread-2], active = thread-2's pane.
    // Opening a thread another pane shows just activates that pane.
    await store.openInActivePane('thread-1');
    expect(store.panes).toHaveLength(3);
    expect(store.activePane?.chat.threadId).toBe('thread-1');
    await store.openInActivePane('thread-2');
    expect(store.activePane?.chat.threadId).toBe('thread-2');
    // No-op when the active pane already shows the thread.
    await store.openInActivePane('thread-2');
    expect(store.activePane?.chat.threadId).toBe('thread-2');
    // A thread shown by no pane lands in the active pane.
    await store.openInActivePane('thread-3');
    expect(store.panes).toHaveLength(3);
    expect(store.panes[2].chat.threadId).toBe('thread-3');
    expect(store.activePane?.id).toBe(store.panes[2].id);
  });

  it('closes a pane, activates the left neighbour and releases the thread claim', async () => {
    const store = await blankStore({
      'thread-1': storedThread('thread-1', 'One'),
      'thread-2': storedThread('thread-2', 'Two'),
    });
    await store.openInSplit('thread-1');
    await store.openInSplit('thread-2');
    const [p0, p1, p2] = store.panes;
    expect(store.activePane?.id).toBe(p2.id);

    // Closing the active pane activates the pane to the left.
    store.closePane(p2.id);
    expect(store.panes.map((p) => p.id)).toEqual([p0.id, p1.id]);
    expect(store.activePane?.id).toBe(p1.id);
    expect(store.paneOfThread('thread-2')).toBeNull();

    // The closed pane's ownership claim is gone from the registry.
    expect(store.paneOfThread('thread-1')?.id).toBe(p1.id);

    // Closing a non-active pane keeps the active pane.
    store.closePane(p0.id);
    expect(store.panes.map((p) => p.id)).toEqual([p1.id]);
    expect(store.activePane?.id).toBe(p1.id);
  });

  it('never closes the last remaining pane', async () => {
    const store = await blankStore({ 'thread-1': storedThread('thread-1', 'One') });
    const only = store.panes[0];
    store.closePane(only.id);
    expect(store.panes).toHaveLength(1);
    expect(store.panes[0].id).toBe(only.id);
    store.closePane('unknown-id');
    expect(store.panes).toHaveLength(1);
  });

  it('tears a failed thread load back down and reports the load failure', async () => {
    const store = await blankStore({ 'thread-1': storedThread('thread-1', 'One') });
    const result = await store.openInSplit('thread-missing');
    expect(result).toEqual({ ok: false, reason: 'load' });
    expect(store.panes).toHaveLength(1);
    expect(store.panes[0].chat.threadId).toBe('');
  });
});

describe('SplitViewStore widths and sidebar flag', () => {
  it('clamps widths to the floor and persists them', async () => {
    const store = await blankStore();
    const pane = store.panes[0];
    expect(store.getPaneWidth(pane.id)).toBeGreaterThanOrEqual(PANE_MIN_WIDTH);

    store.setPaneWidth(pane.id, 40);
    expect(store.getPaneWidth(pane.id)).toBe(PANE_MIN_WIDTH);
    store.setPaneWidth(pane.id, 640);
    expect(store.getPaneWidth(pane.id)).toBe(640);
    expect(persistedData().widths[0]).toBe(640);
    store.setPaneWidth('unknown-id', 500);
    expect(persistedData().widths[0]).toBe(640);
  });

  it('persists the sidebar collapse flag and toggles it', async () => {
    const store = await blankStore();
    expect(store.sidebarCollapsed).toBe(false);
    store.setSidebarCollapsed(true);
    expect(store.sidebarCollapsed).toBe(true);
    expect(persistedData().sidebarCollapsed).toBe(true);
    store.toggleSidebar();
    expect(store.sidebarCollapsed).toBe(false);
    expect(persistedData().sidebarCollapsed).toBe(false);
  });
});

describe('SplitViewStore persistence round trip', () => {
  it('restores panes, widths, the active pane and the sidebar flag', async () => {
    const store = await blankStore({
      'thread-1': storedThread('thread-1', 'One'),
      'thread-2': storedThread('thread-2', 'Two'),
    });
    await store.openInSplit('thread-1');
    await store.openInSplit('thread-2');
    store.setPaneWidth(store.panes[1].id, 500);
    store.setSidebarCollapsed(true);

    const restored = new SplitViewStore(transport);
    await restored.restore();
    expect(restored.panes.map((p) => p.chat.threadId)).toEqual(['', 'thread-1', 'thread-2']);
    expect(restored.getPaneWidth(restored.panes[1].id)).toBe(500);
    expect(restored.sidebarCollapsed).toBe(true);
    expect(restored.activePane?.chat.threadId).toBe('thread-2');
  });

  it('skips threads that fail to load during restore', async () => {
    localStorage.setItem(
      SPLIT_VIEW_STORAGE_KEY,
      JSON.stringify({
        threadIds: ['thread-broken', 'thread-1'],
        activeIndex: 1,
        widths: [400, 500],
        sidebarCollapsed: false,
      }),
    );
    const store = new SplitViewStore(transport);
    seedThreads({ 'thread-1': storedThread('thread-1', 'One') });
    await store.restore();
    expect(store.panes).toHaveLength(1);
    expect(store.panes[0].chat.threadId).toBe('thread-1');
    expect(store.activePane?.id).toBe(store.panes[0].id);
  });

  it('degrades a corrupted persistence blob to the blank single-pane layout', async () => {
    localStorage.setItem(SPLIT_VIEW_STORAGE_KEY, '{not json');
    const store = new SplitViewStore(transport);
    seedThreads({});
    await store.restore();
    expect(store.panes).toHaveLength(1);
    expect(store.panes[0].chat.threadId).toBe('');
  });
});
