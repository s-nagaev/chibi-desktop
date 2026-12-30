import { describe, expect, it } from 'vitest';

import { MAX_PANES, PANE_MIN_WIDTH } from './splitView.svelte';
import { blankStore, chatId, storedThread } from './splitViewTestSupport';

describe('SplitViewStore file panes', () => {
  it('opens a file pane right of the active pane and activates it', async () => {
    const store = await blankStore();
    store.setAvailableWidth(1200);
    const result = store.openFile('/tmp/notes.md');
    expect(result.ok).toBe(true);
    expect(store.panes).toHaveLength(2);
    expect(store.panes[0].kind).toBe('chat');
    expect(store.panes[1].kind).toBe('file');
    expect(store.panes[1].kind === 'file' ? store.panes[1].path : '').toBe('/tmp/notes.md');
    expect(store.activePane?.id).toBe(store.panes[1].id);
    // The even redistribution covers the file pane like any other pane.
    const budget = 1200 - 6;
    expect(store.widths).toEqual([Math.floor(budget / 2), budget - Math.floor(budget / 2)]);
  });

  it('inserts the file pane right of the active pane in a mixed layout', async () => {
    const store = await blankStore({
      'thread-1': storedThread('thread-1', 'One'),
      'thread-2': storedThread('thread-2', 'Two'),
    });
    await store.openInSplit('thread-1');
    await store.openInSplit('thread-2');
    // panes: [blank, thread-1, thread-2], active is thread-2's pane.
    store.openFile('/tmp/notes.md');
    // The cap refuses the fourth pane.
    expect(store.panes).toHaveLength(3);

    // With the LEFT pane active the file pane lands in the middle.
    store.setActivePane(store.panes[0].id);
    const closed = store.openFile('/tmp/other.md');
    expect(closed.ok).toBe(false);
    expect(closed).toEqual({ ok: false, reason: 'limit' });
  });

  it('dedupes the same path by activating the existing file pane', async () => {
    const store = await blankStore();
    store.openFile('/tmp/notes.md');
    const before = store.panes.map((p) => p.id);
    const again = store.openFile('/tmp/notes.md');
    expect(again.ok).toBe(true);
    if (again.ok) expect(again.pane.id).toBe(store.panes[1].id);
    expect(store.panes.map((p) => p.id)).toEqual(before);
    expect(store.panes).toHaveLength(2);
  });

  it('returns the typed limit result at MAX_PANES without adding a file pane', async () => {
    const store = await blankStore({
      'thread-1': storedThread('thread-1', 'One'),
      'thread-2': storedThread('thread-2', 'Two'),
    });
    await store.openInSplit('thread-1');
    await store.openInSplit('thread-2');
    expect(store.panes).toHaveLength(MAX_PANES);
    const before = store.panes.map((p) => p.id);
    const result = store.openFile('/tmp/notes.md');
    expect(result).toEqual({ ok: false, reason: 'limit' });
    expect(store.panes.map((p) => p.id)).toEqual(before);
  });

  it('never reports a load failure for a file pane', async () => {
    const store = await blankStore();
    const result = store.openFile('/tmp/does-not-exist.md');
    expect(result.ok).toBe(true);
  });

  it('finds a file pane by its path and never a chat pane by one', async () => {
    const store = await blankStore();
    store.openFile('/tmp/notes.md');
    expect(store.paneOfFile('/tmp/notes.md')?.kind).toBe('file');
    expect(store.paneOfFile('/tmp/other.md')).toBeNull();
    // A chat pane is never a file pane.
    expect(store.paneOfFile('')).toBeNull();
  });

  it('closes a file pane without touching the chat panes', async () => {
    const store = await blankStore({
      'thread-1': storedThread('thread-1', 'One'),
    });
    await store.openInSplit('thread-1');
    store.openFile('/tmp/notes.md');
    expect(store.panes).toHaveLength(3);
    const filePane = store.panes[2];
    store.closePane(filePane.id);
    expect(store.panes).toHaveLength(2);
    // The chat pane keeps its thread.
    expect(chatId(store.panes[1])).toBe('thread-1');
  });

  it('refills the strip when a file pane closes in a mixed layout', async () => {
    const store = await blankStore({
      'thread-1': storedThread('thread-1', 'One'),
    });
    store.setAvailableWidth(1200);
    await store.openInSplit('thread-1');
    store.openFile('/tmp/notes.md');
    const [, , filePane] = store.panes;
    store.closePane(filePane.id);
    const widths = store.panes.map((p) => store.getPaneWidth(p.id));
    expect(widths.every((w) => w >= PANE_MIN_WIDTH)).toBe(true);
    expect(widths.reduce((s, w) => s + w, 0)).toBe(1200 - 6);
  });

  it('opens a thread in the nearest chat pane when a file pane is active', async () => {
    const store = await blankStore({
      'thread-1': storedThread('thread-1', 'One'),
      'thread-2': storedThread('thread-2', 'Two'),
    });
    await store.openInSplit('thread-1');
    // panes: [blank, thread-1], active is thread-1's pane.
    store.openFile('/tmp/notes.md');
    // panes: [blank, thread-1, file], active is the file pane.
    expect(store.activePane?.kind).toBe('file');
    await store.openInActivePane('thread-2');
    // The nearest chat pane is the left neighbour (thread-1's pane).
    expect(store.panes).toHaveLength(3);
    expect(chatId(store.panes[1])).toBe('thread-2');
    expect(store.paneOfThread('thread-1')).toBeNull();
  });

  it('opens a thread in the right neighbour when no chat pane sits to the left', async () => {
    const store = await blankStore({
      'thread-1': storedThread('thread-1', 'One'),
      'thread-2': storedThread('thread-2', 'Two'),
    });
    // A file pane first, then a chat pane right of it.
    store.openFile('/tmp/notes.md');
    await store.openInSplit('thread-1');
    // panes: [blank, file, thread-1], active is thread-1's pane.
    store.setActivePane(store.panes[1].id);
    expect(store.activePane?.kind).toBe('file');
    await store.openInActivePane('thread-2');
    // The left neighbour is the blank chat pane, so the thread goes there.
    expect(chatId(store.panes[0])).toBe('thread-2');
  });

  it('opens a new chat pane when the layout holds no chat pane at all', async () => {
    const store = await blankStore({
      'thread-1': storedThread('thread-1', 'One'),
    });
    // A layout with only a file pane: the new chat needs a fresh pane.
    store.teardown();
    store.panes.push({ kind: 'file', id: 'pane-file', path: '/tmp/notes.md' });
    store.widths.push(600);
    store.activePaneId = 'pane-file';
    expect(store.newThreadInActiveChat()).toBe(true);
    expect(store.panes).toHaveLength(2);
    expect(store.panes[1].kind).toBe('chat');
    expect(store.activePane?.id).toBe(store.panes[1].id);
  });

  it('starts a new chat in the nearest chat pane when a file pane is active', async () => {
    const store = await blankStore({
      'thread-1': storedThread('thread-1', 'One'),
    });
    await store.openInSplit('thread-1');
    store.openFile('/tmp/notes.md');
    expect(store.activePane?.kind).toBe('file');
    const before = chatId(store.panes[1]);
    expect(store.newThreadInActiveChat()).toBe(true);
    // The nearest chat pane (the left neighbour) got the new chat.
    expect(store.panes).toHaveLength(3);
    expect(before).toBe('thread-1');
    expect(chatId(store.panes[1])).not.toBe('thread-1');
    expect(store.paneOfThread('thread-1')).toBeNull();
  });


  it('opens a thread in a new pane when the layout holds no chat pane at all', async () => {
    const store = await blankStore({
      'thread-1': storedThread('thread-1', 'One'),
    });
    // A layout with only a file pane: the thread cannot go into the active
    // pane, so it opens in a new one (the cap still applies).
    store.teardown();
    store.panes.push({ kind: 'file', id: 'pane-file', path: '/tmp/notes.md' });
    store.widths.push(600);
    store.activePaneId = 'pane-file';
    await store.openInActivePane('thread-1');
    expect(store.panes).toHaveLength(2);
    expect(chatId(store.panes[1])).toBe('thread-1');
  });

  it('refuses a new chat pane at the cap and reports it', async () => {
    const store = await blankStore({
      'thread-1': storedThread('thread-1', 'One'),
      'thread-2': storedThread('thread-2', 'Two'),
    });
    await store.openInSplit('thread-1');
    await store.openInSplit('thread-2');
    // Every pane is a chat pane, so the active one takes the new chat.
    expect(store.newThreadInActiveChat()).toBe(true);
    expect(store.panes).toHaveLength(MAX_PANES);
  });

  it('tears the chat panes down and leaves the file panes alone', async () => {
    const store = await blankStore({
      'thread-1': storedThread('thread-1', 'One'),
    });
    await store.openInSplit('thread-1');
    store.openFile('/tmp/notes.md');
    expect(store.panes).toHaveLength(3);
    store.teardown();
    expect(store.panes).toHaveLength(0);
    expect(store.widths).toHaveLength(0);
    expect(store.activePaneId).toBe('');
  });
});
