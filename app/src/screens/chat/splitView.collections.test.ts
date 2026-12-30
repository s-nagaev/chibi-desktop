import { describe, expect, it } from 'vitest';

import { ownerOf } from './paneOwnership';
import { MAX_PANES, PANE_MIN_WIDTH } from './splitView.svelte';
import {
  blankStore,
  chatId,
  collectionIdOf,
  persistedData,
  storedThread,
} from './splitViewTestSupport';

describe('SplitViewStore collection panes', () => {
  it('opens a collection pane right of the active pane and activates it', async () => {
    const store = await blankStore();
    store.setAvailableWidth(1200);
    const result = store.openCollection('col-1');
    expect(result.ok).toBe(true);
    expect(store.panes).toHaveLength(2);
    expect(store.panes[0].kind).toBe('chat');
    expect(store.panes[1].kind).toBe('collection');
    expect(store.panes[1].kind === 'collection' ? store.panes[1].collectionId : '').toBe('col-1');
    expect(store.activePane?.id).toBe(store.panes[1].id);
    // The even redistribution covers the collection pane like any other pane.
    const budget = 1200 - 6;
    expect(store.widths).toEqual([Math.floor(budget / 2), budget - Math.floor(budget / 2)]);
  });

  it('shows two different collections in two panes', async () => {
    const store = await blankStore();
    const first = store.openCollection('col-1');
    const second = store.openCollection('col-2');
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(store.panes).toHaveLength(3);
    expect(store.panes.map((p) => (p.kind === 'collection' ? p.collectionId : ''))).toEqual([
      '',
      'col-1',
      'col-2',
    ]);
    // Inserted right of the active pane (the first collection pane) and
    // activated.
    expect(store.activePane?.id).toBe(store.panes[2].id);
  });

  it('inserts a collection pane right of the active pane in a mixed layout', async () => {
    const store = await blankStore();
    store.openFile('/tmp/notes.md');
    // panes: [blank chat, file], active = file
    store.setActivePane(store.panes[0].id);
    store.openCollection('col-1');
    // The collection lands right of the chat pane, before the file pane.
    expect(store.panes.map((p) => p.kind)).toEqual(['chat', 'collection', 'file']);
  });

  it('dedupes the same collection id by activating the existing collection pane', async () => {
    const store = await blankStore();
    store.openCollection('col-1');
    const before = store.panes.map((p) => p.id);
    const again = store.openCollection('col-1');
    expect(again.ok).toBe(true);
    if (again.ok) expect(again.pane.id).toBe(store.panes[1].id);
    expect(store.panes.map((p) => p.id)).toEqual(before);
    expect(store.panes).toHaveLength(2);
    expect(store.activePane?.id).toBe(store.panes[1].id);
  });

  it('returns the typed limit result at MAX_PANES without adding a collection pane', async () => {
    const store = await blankStore({
      'thread-1': storedThread('thread-1', 'One'),
      'thread-2': storedThread('thread-2', 'Two'),
    });
    await store.openInSplit('thread-1');
    await store.openInSplit('thread-2');
    expect(store.panes).toHaveLength(MAX_PANES);
    const before = store.panes.map((p) => p.id);
    const result = store.openCollection('col-1');
    expect(result).toEqual({ ok: false, reason: 'limit' });
    expect(store.panes.map((p) => p.id)).toEqual(before);
  });

  it('finds a collection pane by its id and never a chat or file pane by one', async () => {
    const store = await blankStore();
    store.openFile('/tmp/notes.md');
    expect(store.paneOfCollection('col-1')).toBeNull();
    store.openCollection('col-1');
    expect(store.paneOfCollection('col-1')?.kind).toBe('collection');
    expect(store.paneOfCollection('col-2')).toBeNull();
    // A file pane is never a collection pane, and an empty id matches nothing.
    expect(store.paneOfCollection('')).toBeNull();
  });

  it('closes a collection pane without touching the chat panes and refills the strip', async () => {
    const store = await blankStore({
      'thread-1': storedThread('thread-1', 'One'),
    });
    store.setAvailableWidth(1200);
    await store.openInSplit('thread-1');
    store.openCollection('col-1');
    // panes: [blank chat, thread-1, col-1]; closing the collection leaves
    // the chat panes untouched and rebalances the two survivors.
    const collectionPane = store.paneOfCollection('col-1');
    expect(collectionPane).not.toBeNull();
    store.closePane(collectionPane!.id);
    expect(store.panes).toHaveLength(2);
    expect(store.paneOfCollection('col-1')).toBeNull();
    expect(chatId(store.panes[1])).toBe('thread-1');
    const widths = store.panes.map((p) => store.getPaneWidth(p.id));
    expect(widths.every((w) => w >= PANE_MIN_WIDTH)).toBe(true);
    expect(widths.reduce((s, w) => s + w, 0)).toBe(1200 - 6);
  });

  it('tears the collection panes down with the rest', async () => {
    const store = await blankStore({
      'thread-1': storedThread('thread-1', 'One'),
    });
    await store.openInSplit('thread-1');
    store.openCollection('col-1');
    expect(store.panes).toHaveLength(3);
    store.teardown();
    expect(store.panes).toHaveLength(0);
    expect(store.widths).toHaveLength(0);
    expect(store.activePaneId).toBe('');
  });
});

describe('SplitViewStore openCollectionInActivePane', () => {
  it('converts the active chat pane in place when no collection pane exists', async () => {
    const store = await blankStore({ 'thread-1': storedThread('thread-1', 'One') });
    await store.openInActivePane('thread-1');
    store.setAvailableWidth(1200);
    // panes: [chat thread-1], active is that pane; the width stays put.
    const paneId = store.panes[0].id;
    const widthBefore = store.getPaneWidth(paneId);
    expect(store.panes).toHaveLength(1);
    expect(ownerOf('thread-1')).toBe(paneId);

    const result = store.openCollectionInActivePane('col-1');
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.pane.id).toBe(paneId);
    // Same pane id, same index, same width, still active, same length.
    expect(store.panes).toHaveLength(1);
    expect(store.panes[0].kind).toBe('collection');
    expect(store.panes[0].id).toBe(paneId);
    expect(collectionIdOf(store.panes[0])).toBe('col-1');
    expect(store.activePaneId).toBe(paneId);
    expect(store.getPaneWidth(paneId)).toBe(widthBefore);
    // The chat was disposed: its thread is no longer claimed by any pane.
    expect(store.paneOfThread('thread-1')).toBeNull();
    expect(ownerOf('thread-1')).toBeNull();
    // Persisted as a single collection pane (no split view on disk either).
    expect(persistedData().panes).toEqual([{ kind: 'collection', collectionId: 'col-1' }]);
    expect(persistedData().activeIndex).toBe(0);
  });

  it('switches the active collection pane to another collection without a new pane', async () => {
    const store = await blankStore();
    store.openCollection('col-1');
    // panes: [blank chat, col-1], active is the collection pane.
    const paneId = store.panes[1].id;

    const result = store.openCollectionInActivePane('col-2');
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.pane.id).toBe(paneId);
    expect(store.panes).toHaveLength(2);
    expect(collectionIdOf(store.panes[1])).toBe('col-2');
    // The pane id stays stable and the pane keeps the active slot.
    expect(store.panes[1].id).toBe(paneId);
    expect(store.activePane?.id).toBe(paneId);
    expect(persistedData().panes).toEqual([
      { kind: 'chat', threadId: '' },
      { kind: 'collection', collectionId: 'col-2' },
    ]);
  });

  it('activates an existing collection pane instead of switching the active one', async () => {
    const store = await blankStore();
    store.openCollection('col-1');
    store.openCollection('col-2');
    // panes: [blank chat, col-1, col-2], active is the col-2 pane.
    const col1PaneId = store.panes[1].id;
    const col2PaneId = store.panes[2].id;

    const result = store.openCollectionInActivePane('col-1');
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.pane.id).toBe(col1PaneId);
    // No pane added and no collection swapped: the existing pane activated.
    expect(store.panes).toHaveLength(3);
    expect(store.activePane?.id).toBe(col1PaneId);
    expect(collectionIdOf(store.panes[1])).toBe('col-1');
    expect(collectionIdOf(store.panes[2])).toBe('col-2');
    expect(store.panes[2].id).toBe(col2PaneId);
  });

  it('routes to the nearest collection pane when a chat pane is active', async () => {
    const store = await blankStore();
    store.openCollection('col-1');
    store.setActivePane(store.panes[0].id);
    // panes: [blank chat, col-1], active is the chat pane.
    const colPaneId = store.panes[1].id;

    const result = store.openCollectionInActivePane('col-2');
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.pane.id).toBe(colPaneId);
    expect(store.panes).toHaveLength(2);
    expect(collectionIdOf(store.panes[1])).toBe('col-2');
    expect(store.activePane?.id).toBe(store.panes[0].id);
  });

  it('prefers the left collection neighbour over the right one', async () => {
    const store = await blankStore();
    // A layout with a collection pane on each side of the active file pane.
    store.teardown();
    store.panes.push({ kind: 'collection', id: 'pane-c1', collectionId: 'col-1' });
    store.panes.push({ kind: 'file', id: 'pane-file', path: '/tmp/notes.md' });
    store.panes.push({ kind: 'collection', id: 'pane-c2', collectionId: 'col-2' });
    store.widths.push(400, 400, 400);
    store.activePaneId = 'pane-file';

    const result = store.openCollectionInActivePane('col-3');
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.pane.id).toBe('pane-c1');
    expect(collectionIdOf(store.panes[0])).toBe('col-3');
    expect(collectionIdOf(store.panes[2])).toBe('col-2');
  });

  it('routes to a collection pane to the right when none sits to the left', async () => {
    const store = await blankStore();
    store.openFile('/tmp/notes.md');
    store.openCollection('col-1');
    // panes: [blank chat, file, col-1], active is the collection pane.
    store.setActivePane(store.panes[1].id);
    expect(store.activePane?.kind).toBe('file');

    const result = store.openCollectionInActivePane('col-2');
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.pane.id).toBe(store.panes[2].id);
    expect(store.panes).toHaveLength(3);
    expect(collectionIdOf(store.panes[2])).toBe('col-2');
    expect(store.activePane?.id).toBe(store.panes[1].id);
  });

  it('converts the active file pane in place when no collection pane exists', async () => {
    const store = await blankStore();
    store.setAvailableWidth(1200);
    store.openFile('/tmp/notes.md');
    // panes: [blank chat, file], active is the file pane.
    const filePaneId = store.panes[1].id;
    const widthBefore = store.getPaneWidth(filePaneId);

    const result = store.openCollectionInActivePane('col-1');
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.pane.id).toBe(filePaneId);
    expect(store.panes.map((p) => p.kind)).toEqual(['chat', 'collection']);
    expect(store.panes[1].id).toBe(filePaneId);
    expect(collectionIdOf(store.panes[1])).toBe('col-1');
    expect(store.activePaneId).toBe(filePaneId);
    expect(store.getPaneWidth(filePaneId)).toBe(widthBefore);
    expect(persistedData().panes).toEqual([
      { kind: 'chat', threadId: '' },
      { kind: 'collection', collectionId: 'col-1' },
    ]);
  });

  it('converts a mid-strip active chat pane in place, keeping index and widths', async () => {
    const store = await blankStore({
      'thread-1': storedThread('thread-1', 'One'),
      'thread-2': storedThread('thread-2', 'Two'),
    });
    store.setAvailableWidth(1200);
    await store.openInSplit('thread-1');
    await store.openInSplit('thread-2');
    // panes: [blank chat, thread-1, thread-2]
    store.setActivePane(store.panes[1].id);
    const before = store.panes.map((p) => p.id);
    const widthsBefore = store.widths.slice();
    const activeId = store.activePaneId;

    const result = store.openCollectionInActivePane('col-1');
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.pane.id).toBe(before[1]);
    expect(store.panes.map((p) => p.id)).toEqual(before);
    expect(store.panes.map((p) => p.kind)).toEqual(['chat', 'collection', 'chat']);
    expect(collectionIdOf(store.panes[1])).toBe('col-1');
    expect(store.widths).toEqual(widthsBefore);
    expect(store.activePaneId).toBe(activeId);
    // Only the converted chat was disposed: the other chat still owns its thread.
    expect(store.paneOfThread('thread-1')).toBeNull();
    expect(store.paneOfThread('thread-2')?.id).toBe(before[2]);
  });

  it('opens a thread by converting the active pane when a chat-less layout is at the cap', async () => {
    const store = await blankStore({ 'thread-1': storedThread('thread-1', 'One') });
    store.teardown();
    store.panes.push({ kind: 'collection', id: 'pane-c1', collectionId: 'col-1' });
    store.panes.push({ kind: 'collection', id: 'pane-c2', collectionId: 'col-2' });
    store.panes.push({ kind: 'collection', id: 'pane-c3', collectionId: 'col-3' });
    store.widths.push(400, 400, 400);
    store.activePaneId = 'pane-c2';
    expect(store.panes.map((p) => p.kind)).toEqual(['collection', 'collection', 'collection']);
    expect(store.chatPanes()).toHaveLength(0);

    await store.openInActivePane('thread-1');
    // The cap refuses a new pane, so the active collection pane converts in
    // place into a chat pane showing the thread; the layout size is unchanged.
    expect(store.panes).toHaveLength(MAX_PANES);
    expect(store.panes.map((p) => p.kind)).toEqual(['collection', 'chat', 'collection']);
    expect(chatId(store.panes[1])).toBe('thread-1');
    expect(store.activePaneId).toBe(store.panes[1].id);
  });

  it('starts a new chat by converting the active pane when a chat-less layout is at the cap', async () => {
    const store = await blankStore();
    store.teardown();
    store.panes.push({ kind: 'collection', id: 'pane-c1', collectionId: 'col-1' });
    store.panes.push({ kind: 'collection', id: 'pane-c2', collectionId: 'col-2' });
    store.panes.push({ kind: 'collection', id: 'pane-c3', collectionId: 'col-3' });
    store.widths.push(400, 400, 400);
    store.activePaneId = 'pane-c1';

    expect(store.newThreadInActiveChat()).toBe(true);
    expect(store.panes).toHaveLength(MAX_PANES);
    expect(store.panes.map((p) => p.kind)).toEqual(['chat', 'collection', 'collection']);
    expect(chatId(store.panes[0])).toBe('');
    expect(store.activePaneId).toBe(store.panes[0].id);
  });

  it('converts the only pane when it is the last chat pane, leaving zero chat panes', async () => {
    const store = await blankStore({ 'thread-1': storedThread('thread-1', 'One') });
    await store.openInActivePane('thread-1');
    const paneId = store.panes[0].id;

    const result = store.openCollectionInActivePane('col-1');
    expect(result.ok).toBe(true);
    expect(store.panes).toHaveLength(1);
    expect(store.panes[0].id).toBe(paneId);
    expect(store.chatPanes()).toHaveLength(0);
    expect(collectionIdOf(store.panes[0])).toBe('col-1');
    expect(store.activePaneId).toBe(paneId);
  });
});
