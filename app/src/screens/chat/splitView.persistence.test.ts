import { describe, expect, it } from 'vitest';

import { transport } from '../../transport';
import {
  PANE_MIN_WIDTH,
  SPLIT_VIEW_STORAGE_KEY,
  SplitViewStore,
} from './splitView.svelte';
import {
  activeThreadId,
  blankStore,
  chatId,
  collectionIdOf,
  mock,
  persistedData,
  seedThreads,
  storedThread,
} from './splitViewTestSupport';

describe('SplitViewStore persistence round trip', () => {
  it('restores panes, widths, the active pane and the sidebar flag', async () => {
    const store = await blankStore({
      'thread-1': storedThread('thread-1', 'One'),
      'thread-2': storedThread('thread-2', 'Two'),
    });
    store.setAvailableWidth(1200);
    await store.openInSplit('thread-1');
    await store.openInSplit('thread-2');
    store.setSidebarCollapsed(true);

    const restored = new SplitViewStore(transport);
    await restored.restore();
    // The shell reports the real strip width after mount; the restored
    // widths end refitted against it: every pane at its floor or above, no
    // dead space.
    restored.setAvailableWidth(1200);
    expect(restored.panes.map((p) => chatId(p))).toEqual(['', 'thread-1', 'thread-2']);
    expect(restored.widths.every((w) => w >= PANE_MIN_WIDTH)).toBe(true);
    expect(restored.widths.reduce((s, w) => s + w, 0)).toBe(1200 - 2 * 6);
    expect(restored.sidebarCollapsed).toBe(true);
    expect(activeThreadId(restored)).toBe('thread-2');
  });

  it('rebalances a restored layout against the pre-mount fallback width', async () => {
    localStorage.setItem(
      SPLIT_VIEW_STORAGE_KEY,
      JSON.stringify({
        threadIds: ['', 'thread-1', 'thread-2'],
        activeIndex: 2,
        widths: [900, 500, 400],
        sidebarCollapsed: false,
      }),
    );
    const store = new SplitViewStore(transport);
    seedThreads({
      'thread-1': storedThread('thread-1', 'One'),
      'thread-2': storedThread('thread-2', 'Two'),
    });
    await store.restore();
    // No strip width reported yet: the fallback (window - default sidebar)
    // cannot hold three floors, so every pane pins at PANE_MIN_WIDTH until
    // the shell reports the real width.
    expect(store.widths).toEqual([PANE_MIN_WIDTH, PANE_MIN_WIDTH, PANE_MIN_WIDTH]);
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
    expect(chatId(store.panes[0])).toBe('thread-1');
    expect(store.activePane?.id).toBe(store.panes[0].id);
  });

  it('degrades a corrupted persistence blob to the blank single-pane layout', async () => {
    localStorage.setItem(SPLIT_VIEW_STORAGE_KEY, '{not json');
    const store = new SplitViewStore(transport);
    seedThreads({});
    await store.restore();
    expect(store.panes).toHaveLength(1);
    expect(chatId(store.panes[0])).toBe('');
  });
});

describe('SplitViewStore persistence v3 and migration', () => {
  it('writes the v3 shape with the pane kinds', async () => {
    const store = await blankStore({
      'thread-1': storedThread('thread-1', 'One'),
    });
    await store.openInSplit('thread-1');
    store.openFile('/tmp/notes.md');
    const data = persistedData();
    expect(data.version).toBe(3);
    expect(data.panes).toEqual([
      { kind: 'chat', threadId: '' },
      { kind: 'chat', threadId: 'thread-1' },
      { kind: 'file', path: '/tmp/notes.md' },
    ]);
    // A file pane persists only its path: no runtime viewer state.
    expect(Object.keys(data.panes[2]).sort()).toEqual(['kind', 'path']);
  });

  it('round-trips a mixed layout through persistence', async () => {
    const store = await blankStore({
      'thread-1': storedThread('thread-1', 'One'),
    });
    await store.openInSplit('thread-1');
    store.openFile('/tmp/notes.md');
    mock().respondWith('approve_view_file', (raw) => (raw as { path: string }).path);

    const restored = new SplitViewStore(transport);
    await restored.restore();
    expect(restored.panes).toHaveLength(3);
    expect(restored.panes[0].kind).toBe('chat');
    expect(chatId(restored.panes[0])).toBe('');
    expect(chatId(restored.panes[1])).toBe('thread-1');
    expect(restored.panes[2].kind).toBe('file');
    expect(restored.panes[2].kind === 'file' ? restored.panes[2].path : '').toBe('/tmp/notes.md');
  });

  it('migrates the legacy v1 thread-id layout', async () => {
    localStorage.setItem(
      SPLIT_VIEW_STORAGE_KEY,
      JSON.stringify({
        threadIds: ['thread-1', ''],
        activeIndex: 1,
        widths: [600, 500],
        sidebarCollapsed: false,
      }),
    );
    const store = new SplitViewStore(transport);
    seedThreads({ 'thread-1': storedThread('thread-1', 'One') });
    await store.restore();
    expect(store.panes).toHaveLength(2);
    expect(store.panes.every((p) => p.kind === 'chat')).toBe(true);
    expect(store.panes.map((p) => chatId(p))).toEqual(['thread-1', '']);
    // The store writes the v3 shape from now on.
    expect(persistedData().version).toBe(3);
    expect(persistedData().panes).toEqual([
      { kind: 'chat', threadId: 'thread-1' },
      { kind: 'chat', threadId: '' },
    ]);
  });

  it('drops a file entry without a usable path and keeps the chat entries', async () => {
    localStorage.setItem(
      SPLIT_VIEW_STORAGE_KEY,
      JSON.stringify({
        version: 2,
        panes: [
          { kind: 'chat', threadId: 'thread-1' },
          { kind: 'file', path: '' },
          { kind: 'file', path: 42 },
          { kind: 'file', path: '/tmp/notes.md' },
        ],
        activeIndex: 0,
        widths: [600, 500, 400, 300],
        sidebarCollapsed: false,
      }),
    );
    const store = new SplitViewStore(transport);
    seedThreads({ 'thread-1': storedThread('thread-1', 'One') });
    mock().respondWith('approve_view_file', (raw) => (raw as { path: string }).path);
    await store.restore();
    expect(store.panes).toHaveLength(2);
    expect(chatId(store.panes[0])).toBe('thread-1');
    expect(store.panes[1].kind).toBe('file');
  });

  it('turns a chat entry with a broken thread id into a blank chat pane', async () => {
    localStorage.setItem(
      SPLIT_VIEW_STORAGE_KEY,
      JSON.stringify({
        version: 2,
        panes: [{ kind: 'chat', threadId: 7 }],
        activeIndex: 0,
        widths: [600],
        sidebarCollapsed: false,
      }),
    );
    const store = new SplitViewStore(transport);
    seedThreads({});
    await store.restore();
    expect(store.panes).toHaveLength(1);
    expect(chatId(store.panes[0])).toBe('');
  });

  it('returns the blank layout for a v2 blob without a pane list', async () => {
    localStorage.setItem(
      SPLIT_VIEW_STORAGE_KEY,
      JSON.stringify({ version: 2, activeIndex: 0, widths: [], sidebarCollapsed: false }),
    );
    const store = new SplitViewStore(transport);
    seedThreads({});
    await store.restore();
    expect(store.panes).toHaveLength(1);
    expect(chatId(store.panes[0])).toBe('');
  });

  it('returns the blank layout for an unknown persisted version', async () => {
    localStorage.setItem(
      SPLIT_VIEW_STORAGE_KEY,
      JSON.stringify({ version: 99, panes: [], activeIndex: 0, widths: [], sidebarCollapsed: false }),
    );
    const store = new SplitViewStore(transport);
    seedThreads({});
    await store.restore();
    expect(store.panes).toHaveLength(1);
    expect(chatId(store.panes[0])).toBe('');
  });

  it('approves a persisted file pane and keeps the canonical path', async () => {
    localStorage.setItem(
      SPLIT_VIEW_STORAGE_KEY,
      JSON.stringify({
        version: 2,
        panes: [{ kind: 'file', path: '/tmp/notes.md' }],
        activeIndex: 0,
        widths: [600],
        sidebarCollapsed: false,
      }),
    );
    const store = new SplitViewStore(transport);
    seedThreads({});
    // The backend answers the canonical form of the path.
    mock().respondWith('approve_view_file', () => '/tmp/notes.md');
    // The invocations log is a file-wide singleton: assert against a baseline.
    const approvalsBefore = mock().invocations.filter((i) => i.cmd === 'approve_view_file').length;
    await store.restore();
    // The file pane is restored as saved: a layout with no chat pane is not
    // turned into a split view by appending one (the shell renders the
    // sidebar from a stand-in chat).
    expect(store.panes).toHaveLength(1);
    expect(store.panes[0].kind).toBe('file');
    expect(store.panes[0].kind === 'file' ? store.panes[0].path : '').toBe('/tmp/notes.md');
    expect(store.chatPanes()).toHaveLength(0);
    const approvals = mock().invocations.filter((i) => i.cmd === 'approve_view_file');
    expect(approvals.length - approvalsBefore).toBe(1);
    expect(approvals[approvals.length - 1].args).toEqual({ path: '/tmp/notes.md' });
  });

  it('discards a file pane whose approval fails and keeps the survivors', async () => {
    localStorage.setItem(
      SPLIT_VIEW_STORAGE_KEY,
      JSON.stringify({
        version: 2,
        panes: [
          { kind: 'chat', threadId: 'thread-1' },
          { kind: 'file', path: '/tmp/gone.md' },
          { kind: 'chat', threadId: '' },
        ],
        activeIndex: 2,
        widths: [600, 500, 400],
        sidebarCollapsed: false,
      }),
    );
    const store = new SplitViewStore(transport);
    seedThreads({ 'thread-1': storedThread('thread-1', 'One') });
    mock().respondWith('approve_view_file', () => {
      throw new Error('not found');
    });
    await store.restore();
    // The file pane never joined: two panes survive.
    expect(store.panes).toHaveLength(2);
    expect(chatId(store.panes[0])).toBe('thread-1');
    expect(chatId(store.panes[1])).toBe('');
    // The active index clamps to the surviving panes.
    expect(store.activePane?.id).toBe(store.panes[1].id);
  });

  it('gives the survivors their own saved widths when a pane is skipped', async () => {
    localStorage.setItem(
      SPLIT_VIEW_STORAGE_KEY,
      JSON.stringify({
        version: 2,
        panes: [
          { kind: 'chat', threadId: 'thread-1' },
          { kind: 'file', path: '/tmp/gone.md' },
          { kind: 'chat', threadId: 'thread-2' },
        ],
        activeIndex: 0,
        widths: [600, 500, 400],
        sidebarCollapsed: false,
      }),
    );
    const store = new SplitViewStore(transport);
    seedThreads({
      'thread-1': storedThread('thread-1', 'One'),
      'thread-2': storedThread('thread-2', 'Two'),
    });
    mock().respondWith('approve_view_file', () => {
      throw new Error('not found');
    });
    // A strip width that fits the two survivors' own widths exactly, so the
    // rebalance keeps them as saved.
    store.setAvailableWidth(1006);
    await store.restore();
    expect(store.panes).toHaveLength(2);
    // The survivors keep their OWN widths (600 and 400), not the skipped
    // pane's neighbour width (500).
    expect(store.widths).toEqual([600, 400]);
  });

  it('always ends with at least one pane when every saved pane fails', async () => {
    localStorage.setItem(
      SPLIT_VIEW_STORAGE_KEY,
      JSON.stringify({
        version: 2,
        panes: [{ kind: 'file', path: '/tmp/gone.md' }],
        activeIndex: 0,
        widths: [600],
        sidebarCollapsed: false,
      }),
    );
    const store = new SplitViewStore(transport);
    seedThreads({});
    mock().respondWith('approve_view_file', () => {
      throw new Error('not found');
    });
    await store.restore();
    expect(store.panes).toHaveLength(1);
    expect(store.panes[0].kind).toBe('chat');
    expect(chatId(store.panes[0])).toBe('');
  });
});

describe('SplitViewStore persistence v3: collection panes', () => {
  it('persists a collection pane with only its collection id', async () => {
    const store = await blankStore();
    store.openCollection('col-1');
    const data = persistedData();
    expect(data.version).toBe(3);
    expect(data.panes).toEqual([
      { kind: 'chat', threadId: '' },
      { kind: 'collection', collectionId: 'col-1' },
    ]);
    expect(Object.keys(data.panes[1]).sort()).toEqual(['collectionId', 'kind']);
  });

  it('round-trips a mixed chat/file/collection layout through persistence', async () => {
    const store = await blankStore();
    store.openFile('/tmp/notes.md');
    store.openCollection('col-1');
    mock().respondWith('approve_view_file', (raw) => (raw as { path: string }).path);

    const restored = new SplitViewStore(transport);
    await restored.restore();
    expect(restored.panes).toHaveLength(3);
    expect(restored.panes.map((p) => p.kind)).toEqual(['chat', 'file', 'collection']);
    expect(restored.panes[2].kind === 'collection' ? restored.panes[2].collectionId : '').toBe(
      'col-1',
    );
    // The restored collection pane needs no backend round trip: only the
    // pane component loads the snapshot, lazily.
    expect(mock().invocations.some((i) => i.cmd === 'collection_load')).toBe(false);
  });

  it('migrates a v2 layout (chat and file panes) and rewrites it as v3', async () => {
    localStorage.setItem(
      SPLIT_VIEW_STORAGE_KEY,
      JSON.stringify({
        version: 2,
        panes: [
          { kind: 'chat', threadId: 'thread-1' },
          { kind: 'file', path: '/tmp/notes.md' },
        ],
        activeIndex: 1,
        widths: [600, 600],
        sidebarCollapsed: false,
      }),
    );
    const store = new SplitViewStore(transport);
    seedThreads({ 'thread-1': storedThread('thread-1', 'One') });
    mock().respondWith('approve_view_file', (raw) => (raw as { path: string }).path);
    await store.restore();
    expect(store.panes).toHaveLength(2);
    expect(store.panes[0].kind).toBe('chat');
    expect(store.panes[1].kind).toBe('file');
    expect(persistedData().version).toBe(3);
    expect(persistedData().panes).toEqual([
      { kind: 'chat', threadId: 'thread-1' },
      { kind: 'file', path: '/tmp/notes.md' },
    ]);
  });

  it('drops a collection entry without a usable id and keeps the other entries', async () => {
    localStorage.setItem(
      SPLIT_VIEW_STORAGE_KEY,
      JSON.stringify({
        version: 3,
        panes: [
          { kind: 'chat', threadId: 'thread-1' },
          { kind: 'collection', collectionId: '' },
          { kind: 'collection', collectionId: 42 },
          { kind: 'collection', collectionId: 'col-1' },
        ],
        activeIndex: 0,
        widths: [600, 500, 400, 300],
        sidebarCollapsed: false,
      }),
    );
    const store = new SplitViewStore(transport);
    seedThreads({ 'thread-1': storedThread('thread-1', 'One') });
    await store.restore();
    expect(store.panes).toHaveLength(2);
    expect(chatId(store.panes[0])).toBe('thread-1');
    expect(store.panes[1].kind).toBe('collection');
    expect(store.panes[1].kind === 'collection' ? store.panes[1].collectionId : '').toBe('col-1');
  });

  it('keeps a restored collection pane whose collection no longer exists', async () => {
    localStorage.setItem(
      SPLIT_VIEW_STORAGE_KEY,
      JSON.stringify({
        version: 3,
        panes: [
          { kind: 'chat', threadId: 'thread-1' },
          { kind: 'collection', collectionId: 'col-gone' },
        ],
        activeIndex: 1,
        widths: [600, 600],
        sidebarCollapsed: false,
      }),
    );
    const store = new SplitViewStore(transport);
    seedThreads({ 'thread-1': storedThread('thread-1', 'One') });
    await store.restore();
    // The pane survives with its id: the pane component shows the error state.
    expect(store.panes).toHaveLength(2);
    expect(store.panes[1].kind).toBe('collection');
    expect(store.panes[1].kind === 'collection' ? store.panes[1].collectionId : '').toBe(
      'col-gone',
    );
  });

  it('keeps a restored layout with only a file pane as saved, without a chat pane', async () => {
    localStorage.setItem(
      SPLIT_VIEW_STORAGE_KEY,
      JSON.stringify({
        version: 3,
        panes: [{ kind: 'file', path: '/tmp/notes.md' }],
        activeIndex: 0,
        widths: [900],
        sidebarCollapsed: false,
      }),
    );
    const store = new SplitViewStore(transport);
    mock().respondWith('approve_view_file', (raw) => (raw as { path: string }).path);
    await store.restore();
    // A chat-less layout is valid now: the shell renders the sidebar from a
    // stand-in chat, and appending a chat pane would turn the single file
    // pane into a split view on every restart.
    expect(store.panes.map((p) => p.kind)).toEqual(['file']);
    expect(store.chatPanes()).toHaveLength(0);
    expect(persistedData().panes).toEqual([{ kind: 'file', path: '/tmp/notes.md' }]);
  });

  it('keeps the surviving file pane when every saved chat pane fails to load', async () => {
    localStorage.setItem(
      SPLIT_VIEW_STORAGE_KEY,
      JSON.stringify({
        version: 3,
        panes: [
          { kind: 'chat', threadId: 'thread-gone' },
          { kind: 'file', path: '/tmp/notes.md' },
        ],
        activeIndex: 0,
        widths: [600, 600],
        sidebarCollapsed: false,
      }),
    );
    const store = new SplitViewStore(transport);
    mock().respondWith('approve_view_file', (raw) => (raw as { path: string }).path);
    await store.restore();
    expect(store.panes.map((p) => p.kind)).toEqual(['file']);
    expect(store.chatPanes()).toHaveLength(0);
  });

  it('restores a saved layout with no chat pane exactly as saved', async () => {
    localStorage.setItem(
      SPLIT_VIEW_STORAGE_KEY,
      JSON.stringify({
        version: 3,
        panes: [{ kind: 'collection', collectionId: 'col-1' }],
        activeIndex: 0,
        widths: [900],
        sidebarCollapsed: false,
      }),
    );
    const store = new SplitViewStore(transport);
    seedThreads({});
    await store.restore();
    // A single collection pane (the result of clicking a collection on a
    // single chat pane) survives a restart as a single collection pane.
    expect(store.panes.map((p) => p.kind)).toEqual(['collection']);
    expect(collectionIdOf(store.panes[0])).toBe('col-1');
    expect(store.chatPanes()).toHaveLength(0);
    expect(persistedData().panes).toEqual([{ kind: 'collection', collectionId: 'col-1' }]);
  });
});
