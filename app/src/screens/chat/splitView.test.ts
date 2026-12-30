import { beforeEach, describe, expect, it, vi } from 'vitest';

import { transport } from '../../transport';
import type { MockTransport } from '../../transport/mock';
import type { StoredThread } from '../../transport/types';
import {
  MAX_PANES,
  PANE_MIN_WIDTH,
  SPLIT_VIEW_STORAGE_KEY,
  SplitViewStore,
  type ViewPane,
} from './splitView.svelte';
import { ownerOf, resetPaneOwnership } from './paneOwnership';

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

/** The thread id of a chat pane; '' for a file pane (it has no thread). */
function chatId(pane: ViewPane): string {
  return pane.kind === 'chat' ? pane.chat.threadId : '';
}

/** The thread id the store's active pane shows; '' for a file pane. */
function activeThreadId(store: SplitViewStore): string {
  const pane = store.activePane;
  return pane !== null && pane.kind === 'chat' ? pane.chat.threadId : '';
}

/** The collection id of a pane; '' for a chat or file pane. */
function collectionIdOf(pane: ViewPane | null | undefined): string {
  return pane !== null && pane !== undefined && pane.kind === 'collection'
    ? pane.collectionId
    : '';
}

/** A fresh store restored against an empty persistence (one blank pane). */
async function blankStore(threadsById: Record<string, StoredThread> = {}): Promise<SplitViewStore> {
  seedThreads(threadsById);
  const store = new SplitViewStore(transport);
  await store.restore();
  return store;
}

function persistedData(): {
  version: number;
  panes: { kind: string; threadId?: string; path?: string; collectionId?: string }[];
  activeIndex: number;
  widths: number[];
  sidebarCollapsed: boolean;
} {
  const raw = localStorage.getItem(SPLIT_VIEW_STORAGE_KEY);
  expect(raw).not.toBeNull();
  return JSON.parse(raw as string);
}

beforeEach(() => {
  mock().reset();
  resetPaneOwnership();
  localStorage.clear();
});

describe('SplitViewStore pane lifecycle', () => {
  it('restores to a single blank pane when nothing was persisted', async () => {
    const store = await blankStore();
    expect(store.panes).toHaveLength(1);
    expect(chatId(store.panes[0])).toBe('');
    expect(store.activePane?.id).toBe(store.panes[0].id);
  });

  it('opens a split pane to the right of the active one and activates it', async () => {
    const store = await blankStore({
      'thread-1': storedThread('thread-1', 'One'),
      'thread-2': storedThread('thread-2', 'Two'),
    });
    await store.openInSplit('thread-1');
    expect(store.panes).toHaveLength(2);
    expect(chatId(store.panes[0])).toBe('');
    expect(chatId(store.panes[1])).toBe('thread-1');
    expect(store.activePane?.id).toBe(store.panes[1].id);

    // The next split pane inserts right of the CURRENT active pane (now the
    // second one, index 1), so the new pane lands at index 2.
    await store.openInSplit('thread-2');
    expect(store.panes.map((p) => chatId(p))).toEqual(['', 'thread-1', 'thread-2']);
    expect(activeThreadId(store)).toBe('thread-2');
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
    expect(activeThreadId(store)).toBe('thread-1');
    await store.openInActivePane('thread-2');
    expect(activeThreadId(store)).toBe('thread-2');
    // No-op when the active pane already shows the thread.
    await store.openInActivePane('thread-2');
    expect(activeThreadId(store)).toBe('thread-2');
    // A thread shown by no pane lands in the active pane.
    await store.openInActivePane('thread-3');
    expect(store.panes).toHaveLength(3);
    expect(chatId(store.panes[2])).toBe('thread-3');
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

  it('refuses to close the last chat pane while a file pane is open', async () => {
    const store = await blankStore({ 'thread-1': storedThread('thread-1', 'One') });
    store.openFile('/tmp/notes.md');
    expect(store.panes.map((p) => p.kind)).toEqual(['chat', 'file']);
    const chat = store.chatPanes()[0];
    store.closePane(chat.id);
    expect(store.panes.map((p) => p.kind)).toEqual(['chat', 'file']);
    expect(store.chatPanes()[0]?.id).toBe(chat.id);
    // The file pane still closes normally.
    store.closePane(store.paneOfFile('/tmp/notes.md')!.id);
    expect(store.panes).toHaveLength(1);
  });

  it('refuses to close the last chat pane while a collection pane is open', async () => {
    const store = await blankStore({ 'thread-1': storedThread('thread-1', 'One') });
    store.openCollection('col-1');
    expect(store.panes.map((p) => p.kind)).toEqual(['chat', 'collection']);
    const chat = store.chatPanes()[0];
    store.closePane(chat.id);
    expect(store.panes.map((p) => p.kind)).toEqual(['chat', 'collection']);
    expect(store.chatPanes()[0]?.id).toBe(chat.id);
    // A second chat pane makes the first one closeable again.
    await store.openInSplit('thread-1');
    expect(store.panes).toHaveLength(3);
    store.closePane(chat.id);
    expect(store.panes).toHaveLength(2);
  });

  it('replaces a lone collection pane with a blank chat pane on close', async () => {
    const store = await blankStore();
    store.openCollectionInActivePane('col-1');
    // The conversion left a single collection pane and no chat at all.
    expect(store.panes.map((p) => p.kind)).toEqual(['collection']);
    const paneId = store.panes[0].id;

    store.closePaneOrReplaceWithNewChat(paneId);
    expect(store.panes).toHaveLength(1);
    expect(store.panes[0].kind).toBe('chat');
    expect(chatId(store.panes[0])).toBe('');
    expect(store.activePaneId).toBe(store.panes[0].id);
    expect(persistedData().panes).toEqual([{ kind: 'chat', threadId: '' }]);
  });

  it('closes a pane normally with closePaneOrReplaceWithNewChat when others remain', async () => {
    const store = await blankStore();
    store.openCollection('col-1');
    store.openCollection('col-2');
    // panes: [blank chat, col-1, col-2], active is col-2.
    const col2Id = store.panes[2].id;
    store.closePaneOrReplaceWithNewChat(col2Id);
    expect(store.panes.map((p) => p.kind)).toEqual(['chat', 'collection']);
    expect(collectionIdOf(store.panes[1])).toBe('col-1');
    expect(store.activePane?.id).toBe(store.panes[1].id);
  });

  it('tears a failed thread load back down and reports the load failure', async () => {
    const store = await blankStore({ 'thread-1': storedThread('thread-1', 'One') });
    const result = await store.openInSplit('thread-missing');
    expect(result).toEqual({ ok: false, reason: 'load' });
    expect(store.panes).toHaveLength(1);
    expect(chatId(store.panes[0])).toBe('');
  });
});

describe('SplitViewStore widths and sidebar flag', () => {
  it('transfers width between neighbouring panes on divider move and clamps at the floor', async () => {
    const store = await blankStore({
      'thread-1': storedThread('thread-1', 'One'),
      'thread-2': storedThread('thread-2', 'Two'),
    });
    store.setAvailableWidth(1200);
    await store.openInSplit('thread-1');
    const [left, right] = store.panes;
    // The rebalanced pair plus the divider fills the strip exactly.
    expect(store.getPaneWidth(left.id) + store.getPaneWidth(right.id)).toBe(1200 - 6);
    expect(store.getPaneWidth(left.id)).toBeGreaterThanOrEqual(PANE_MIN_WIDTH);
    expect(store.getPaneWidth(right.id)).toBeGreaterThanOrEqual(PANE_MIN_WIDTH);

    // A delta the right pane can absorb moves it 1:1 (left +, right -).
    const leftBefore = store.getPaneWidth(left.id);
    const rightBefore = store.getPaneWidth(right.id);
    store.beginDividerDrag();
    store.moveDivider(left.id, -40);
    expect(store.getPaneWidth(left.id)).toBe(leftBefore - 40);
    expect(store.getPaneWidth(right.id)).toBe(rightBefore + 40);
    // Mid-drag the widths are live but persistence is deferred to the drag
    // end (a stringify+setItem per pointermove frame is the drag lag).
    expect(persistedData().widths).toEqual([leftBefore, rightBefore]);

    store.endDividerDrag();
    expect(persistedData().widths).toEqual([leftBefore - 40, rightBefore + 40]);

    // Widening clamps when the right pane reaches the floor; the pair total
    // never changes.
    store.moveDivider(left.id, 10_000);
    expect(store.getPaneWidth(left.id)).toBe(1200 - 6 - PANE_MIN_WIDTH);
    expect(store.getPaneWidth(right.id)).toBe(PANE_MIN_WIDTH);

    // Narrowing below the floor clamps the same way on the left pane.
    store.moveDivider(left.id, -10_000);
    expect(store.getPaneWidth(left.id)).toBe(PANE_MIN_WIDTH);
    expect(store.getPaneWidth(right.id)).toBe(1200 - 6 - PANE_MIN_WIDTH);
    // A leftover safety-net timer must not fire into the next test.
    store.endDividerDrag();
  });

  it('ignores divider moves without a right neighbour or with an unknown id', async () => {
    const store = await blankStore({
      'thread-1': storedThread('thread-1', 'One'),
      'thread-2': storedThread('thread-2', 'Two'),
    });
    store.setAvailableWidth(1200);
    await store.openInSplit('thread-1');
    const [, right] = store.panes;
    const before = store.widths.slice();

    // The rightmost pane has no right neighbour; an unknown id matches no pane.
    store.moveDivider(right.id, 100);
    store.moveDivider('unknown-id', 100);
    expect(store.widths).toEqual(before);
  });

  it('gives every pane an equal share when a third pane opens', async () => {
    const store = await blankStore({
      'thread-1': storedThread('thread-1', 'One'),
      'thread-2': storedThread('thread-2', 'Two'),
    });
    store.setAvailableWidth(1200);
    await store.openInSplit('thread-1');
    await store.openInSplit('thread-2');
    // The even distribution: three equal shares of the budget left after
    // the two dividers.
    const budget = 1200 - 2 * 6;
    const base = Math.floor(budget / 3);
    expect(store.widths).toEqual([base, base, budget - 2 * base]);
    expect(store.widths.every((w) => w >= PANE_MIN_WIDTH)).toBe(true);
    expect(store.widths.reduce((s, w) => s + w, 0)).toBe(budget);
  });

  it('keeps widths index-aligned on a mid-strip insert: every pane ends at the same even share', async () => {
    seedThreads({
      'thread-1': storedThread('thread-1', 'One'),
      'thread-2': storedThread('thread-2', 'Two'),
      'thread-3': storedThread('thread-3', 'Three'),
    });
    // Two panes at equal, wide shares with the LEFT pane active.
    localStorage.setItem(
      SPLIT_VIEW_STORAGE_KEY,
      JSON.stringify({
        threadIds: ['thread-1', 'thread-2'],
        activeIndex: 0,
        widths: [1277, 1277],
        sidebarCollapsed: false,
      }),
    );
    const store = new SplitViewStore(transport);
    store.setAvailableWidth(2560);
    await store.restore();
    expect(store.panes.map((p) => chatId(p))).toEqual(['thread-1', 'thread-2']);
    expect(activeThreadId(store)).toBe('thread-1');
    expect(store.widths[0]).toBe(store.widths[1]);

    // Open the third thread from the left pane: the new pane lands in the
    // middle of the strip.
    await store.openInSplit('thread-3');
    expect(store.panes.map((p) => chatId(p))).toEqual([
      'thread-1',
      'thread-3',
      'thread-2',
    ]);
    const usable = 2560 - 2 * 6;
    const base = Math.floor(usable / 3);
    const widths = store.widths;
    expect(widths).toHaveLength(3);
    // The even distribution: every pane sits at the shared width (the first
    // panes absorb the sub-px remainder, one px each) and the strip is
    // filled exactly. The previously dragged widths are gone.
    expect(widths.every((w) => w === base || w === base + 1)).toBe(true);
    expect(widths[0]).toBe(base + (usable % 3 > 0 ? 1 : 0));
    expect(widths.reduce((s, w) => s + w, 0)).toBe(usable);
    // The persisted widths mirror the on-screen pane order.
    expect(persistedData().widths).toEqual(widths);
  });

  it('opens the second pane with an equal share of the strip', async () => {
    const store = await blankStore({ 'thread-1': storedThread('thread-1', 'One') });
    store.setAvailableWidth(1200);
    await store.openInSplit('thread-1');
    const budget = 1200 - 6;
    expect(store.widths).toEqual([Math.floor(budget / 2), budget - Math.floor(budget / 2)]);
  });

  it('gives equal widths on an end insert regardless of which pane is active', async () => {
    seedThreads({
      'thread-1': storedThread('thread-1', 'One'),
      'thread-2': storedThread('thread-2', 'Two'),
      'thread-3': storedThread('thread-3', 'Three'),
    });
    // Right pane active: the new pane lands at the end of the strip.
    localStorage.setItem(
      SPLIT_VIEW_STORAGE_KEY,
      JSON.stringify({
        threadIds: ['thread-1', 'thread-2'],
        activeIndex: 1,
        widths: [700, 500],
        sidebarCollapsed: false,
      }),
    );
    const store = new SplitViewStore(transport);
    store.setAvailableWidth(2560);
    await store.restore();
    await store.openInSplit('thread-3');
    expect(store.panes.map((p) => chatId(p))).toEqual([
      'thread-1',
      'thread-2',
      'thread-3',
    ]);
    const budget = 2560 - 2 * 6;
    const base = Math.floor(budget / 3);
    expect(store.widths.every((w) => w === base || w === base + 1)).toBe(true);
    expect(store.widths.reduce((s, w) => s + w, 0)).toBe(budget);
  });

  it('overrides dragged widths with the even distribution on the next open', async () => {
    const store = await blankStore({
      'thread-1': storedThread('thread-1', 'One'),
      'thread-2': storedThread('thread-2', 'Two'),
    });
    store.setAvailableWidth(1200);
    await store.openInSplit('thread-1');
    const [left] = store.panes;
    store.moveDivider(left.id, -100);
    store.endDividerDrag();
    expect(store.widths).toEqual([497, 697]);

    // The next open resets the layout to equal widths, discarding the drag.
    await store.openInSplit('thread-2');
    const budget = 1200 - 2 * 6;
    const base = Math.floor(budget / 3);
    expect(store.widths).toEqual([base, base, budget - 2 * base]);
  });

  it('pins every pane at the floor when an open cannot fit them', async () => {
    const store = await blankStore({
      'thread-1': storedThread('thread-1', 'One'),
      'thread-2': storedThread('thread-2', 'Two'),
    });
    store.setAvailableWidth(700);
    await store.openInSplit('thread-1');
    // Two panes still fit: 700 - 6 >= 2 * PANE_MIN_WIDTH.
    expect(store.widths).toEqual([347, 347]);
    await store.openInSplit('thread-2');
    // Three panes do not: every pane pins at the floor.
    expect(store.widths).toEqual([PANE_MIN_WIDTH, PANE_MIN_WIDTH, PANE_MIN_WIDTH]);
  });

  it('refills the strip when a pane closes and lets the last survivor take it all', async () => {
    const store = await blankStore({
      'thread-1': storedThread('thread-1', 'One'),
      'thread-2': storedThread('thread-2', 'Two'),
    });
    store.setAvailableWidth(1200);
    await store.openInSplit('thread-1');
    await store.openInSplit('thread-2');
    const [, second, third] = store.panes;

    store.closePane(store.panes[0].id);
    const widths = store.panes.map((p) => store.getPaneWidth(p.id));
    expect(widths.every((w) => w >= PANE_MIN_WIDTH)).toBe(true);
    expect(widths.reduce((s, w) => s + w, 0)).toBe(1200 - 6);

    // Down to one pane: it fills the whole strip.
    store.closePane(second.id);
    expect(store.panes).toHaveLength(1);
    expect(store.getPaneWidth(third.id)).toBe(1200);
  });

  it('refits the widths when the available strip width changes', async () => {
    const store = await blankStore({
      'thread-1': storedThread('thread-1', 'One'),
      'thread-2': storedThread('thread-2', 'Two'),
    });
    store.setAvailableWidth(1200);
    await store.openInSplit('thread-1');
    store.setAvailableWidth(800);
    const widths = store.panes.map((p) => store.getPaneWidth(p.id));
    expect(widths.every((w) => w >= PANE_MIN_WIDTH)).toBe(true);
    expect(widths.reduce((s, w) => s + w, 0)).toBe(800 - 6);
  });

  it('pins every pane at the floor when the strip cannot hold them', async () => {
    const store = await blankStore({
      'thread-1': storedThread('thread-1', 'One'),
      'thread-2': storedThread('thread-2', 'Two'),
    });
    store.setAvailableWidth(1200);
    await store.openInSplit('thread-1');
    await store.openInSplit('thread-2');
    // 700 - 2 dividers < 3 * PANE_MIN_WIDTH: overflow is accepted, but no
    // pane ever drops below the floor (and none collapses to zero).
    store.setAvailableWidth(700);
    expect(store.widths).toEqual([PANE_MIN_WIDTH, PANE_MIN_WIDTH, PANE_MIN_WIDTH]);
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

describe('SplitViewStore divider drag lifecycle', () => {
  it('persists dragged widths only on the drag end, not on every move', async () => {
    const store = await blankStore({
      'thread-1': storedThread('thread-1', 'One'),
      'thread-2': storedThread('thread-2', 'Two'),
    });
    store.setAvailableWidth(1200);
    await store.openInSplit('thread-1');
    const [left] = store.panes;
    const persistedBefore = persistedData().widths.slice();

    store.beginDividerDrag();
    expect(store.resizing).toBe(true);
    store.moveDivider(left.id, -50);
    store.moveDivider(left.id, -30);
    expect(store.widths).toEqual([persistedBefore[0] - 80, persistedBefore[1] + 80]);
    expect(persistedData().widths).toEqual(persistedBefore);

    store.endDividerDrag();
    expect(store.resizing).toBe(false);
    // A restore sees the dragged layout: persisted == current widths.
    expect(persistedData().widths).toEqual(store.widths.slice());
  });

  it('endDividerDrag without a running drag persists nothing', async () => {
    const store = await blankStore();
    store.setAvailableWidth(1200);
    expect(store.resizing).toBe(false);
    const persistedBefore = persistedData().widths.slice();
    store.endDividerDrag();
    expect(store.resizing).toBe(false);
    // A stray end changes no persisted widths of its own.
    expect(persistedData().widths).toEqual(persistedBefore);
  });

  it('clears the resizing flag on teardown', async () => {
    const store = await blankStore();
    store.beginDividerDrag();
    expect(store.resizing).toBe(true);
    store.teardown();
    expect(store.resizing).toBe(false);
  });

  it('persists via the safety-net debounce when the drag end never fires', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const store = await blankStore({
        'thread-1': storedThread('thread-1', 'One'),
        'thread-2': storedThread('thread-2', 'Two'),
      });
      store.setAvailableWidth(1200);
      await store.openInSplit('thread-1');
      const [left] = store.panes;
      const persistedBefore = persistedData().widths.slice();

      store.beginDividerDrag();
      store.moveDivider(left.id, -50);
      expect(persistedData().widths).toEqual(persistedBefore);
      // Not yet: the debounce window is still open.
      vi.advanceTimersByTime(399);
      expect(persistedData().widths).toEqual(persistedBefore);
      vi.advanceTimersByTime(1);
      expect(persistedData().widths).toEqual(store.widths.slice());

      // A later move re-arms the debounce with the newer widths.
      const afterFirstPersist = store.widths.slice();
      store.moveDivider(left.id, -20);
      expect(store.widths).toEqual([afterFirstPersist[0] - 20, afterFirstPersist[1] + 20]);
      vi.advanceTimersByTime(399);
      expect(persistedData().widths).toEqual(afterFirstPersist);
      vi.advanceTimersByTime(1);
      expect(persistedData().widths).toEqual(store.widths.slice());

      // A normal drag end disarms the pending safety net (it persists
      // synchronously instead).
      store.moveDivider(left.id, 5);
      store.endDividerDrag();
      expect(persistedData().widths).toEqual(store.widths.slice());
      vi.advanceTimersByTime(1_000);
      expect(persistedData().widths).toEqual(store.widths.slice());
    } finally {
      vi.useRealTimers();
    }
  });
});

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
