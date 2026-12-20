import { beforeEach, describe, expect, it, vi } from 'vitest';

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
    expect(store.panes.map((p) => p.chat.threadId)).toEqual(['thread-1', 'thread-2']);
    expect(store.activePane?.chat.threadId).toBe('thread-1');
    expect(store.widths[0]).toBe(store.widths[1]);

    // Open the third thread from the left pane: the new pane lands in the
    // middle of the strip.
    await store.openInSplit('thread-3');
    expect(store.panes.map((p) => p.chat.threadId)).toEqual([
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
    expect(store.panes.map((p) => p.chat.threadId)).toEqual([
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
    expect(restored.panes.map((p) => p.chat.threadId)).toEqual(['', 'thread-1', 'thread-2']);
    expect(restored.widths.every((w) => w >= PANE_MIN_WIDTH)).toBe(true);
    expect(restored.widths.reduce((s, w) => s + w, 0)).toBe(1200 - 2 * 6);
    expect(restored.sidebarCollapsed).toBe(true);
    expect(restored.activePane?.chat.threadId).toBe('thread-2');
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
