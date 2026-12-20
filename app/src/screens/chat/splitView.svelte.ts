/**
 * Split view state for the chat area: up to `MAX_PANES` panes, each owning a
 * `ChatState` instance (its own thread, transcript and composer). The store
 * owns pane lifecycle (open, dedupe, close, activate), per-pane widths and
 * the sidebar collapse flag, and persists the whole layout in localStorage
 * (`chibi-split-view`) with the same try/catch degrade-to-session-only
 * pattern as `sidebarWidth.ts`.
 *
 * Ownership: every pane claims its thread in the shared registry
 * (`paneOwnership.ts`, claimed by `ChatState` itself on every thread change),
 * so a pane ignores frames of threads owned by another pane. The panes'
 * transport subscriptions attach at pane creation (`createPane`), and the
 * shell (ChatScreen) only ever reads `panes` / `activePane`: the store is
 * the single writer of the pane list.
 */
import { transport } from '../../transport';
import type { ChibiTransport } from '../../transport/types';
import { ChatState } from './state.svelte';
import { SIDEBAR_WIDTH_DEFAULT } from './sidebarWidth';

/** Hard pane cap; opening beyond it returns the typed limit result. */
export const MAX_PANES = 3;
/** Pane floor in px; no rebalance or drag may push a pane below it. */
export const PANE_MIN_WIDTH = 320;
/**
 * Divider width in px: must stay in sync with the `.split-handle` CSS width
 * in `ChatScreen.svelte` (the rebalance budget subtracts one of these per
 * divider from the available strip width).
 */
export const DIVIDER_WIDTH = 6;
export const SPLIT_VIEW_STORAGE_KEY = 'chibi-split-view';

/**
 * The drag safety net: widths changed by a drag whose end never fires still
 * persist after this quiet period (see `scheduleDragPersist`).
 */
const DRAG_PERSIST_DEBOUNCE_MS = 400;

/** One chat area pane: a stable id plus its own chat state machine. */
export interface ChatPane {
  id: string;
  chat: ChatState;
}

/** `openInSplit` outcome: the new (or deduped) pane, or why nothing opened. */
export type OpenSplitResult =
  | { ok: true; pane: ChatPane }
  | { ok: false; reason: 'limit' | 'load' };

/** The persisted layout mirror. `threadIds` may contain `''` for a blank pane. */
interface PersistedSplitView {
  threadIds: string[];
  activeIndex: number;
  widths: number[];
  sidebarCollapsed: boolean;
}

function clampPaneWidth(width: number): number {
  if (!Number.isFinite(width)) return PANE_MIN_WIDTH;
  return Math.max(PANE_MIN_WIDTH, Math.floor(width));
}

/** Read the persisted layout; null when absent, corrupt or of the wrong shape. */
function loadPersistedSplitView(): PersistedSplitView | null {
  try {
    const raw = localStorage.getItem(SPLIT_VIEW_STORAGE_KEY);
    if (raw === null) return null;
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object') return null;
    const record = parsed as Partial<PersistedSplitView>;
    return {
      threadIds: Array.isArray(record.threadIds)
        ? record.threadIds.filter((t): t is string => typeof t === 'string')
        : [],
      activeIndex: typeof record.activeIndex === 'number' ? record.activeIndex : 0,
      widths: Array.isArray(record.widths)
        ? record.widths.filter((w): w is number => typeof w === 'number')
        : [],
      sidebarCollapsed: record.sidebarCollapsed === true,
    };
  } catch {
    return null;
  }
}

export class SplitViewStore {
  /** The chat panes, in display order; never empty after `restore()`. */
  panes = $state<ChatPane[]>([]);
  /** Id of the active pane (composer focus target, insert anchor). */
  activePaneId = $state('');
  /** The left sidebar is hidden (persisted; default false). */
  sidebarCollapsed = $state(false);
  /** Fixed px width per pane, index-aligned with `panes`, each >= `PANE_MIN_WIDTH`. */
  widths = $state<number[]>([]);

  /**
   * True while a divider drag is running (the shell brackets it with
   * `beginDividerDrag` / `endDividerDrag`). Panes read this to suspend their
   * scroll-pinning writes: a drag rewraps the transcript every frame, and a
   * per-frame `scrollTop` write fights that rewrap (scroll ping-pong).
   */
  resizing = $state(false);

  private seq = 0;
  /** Pane id -> chat transport detach function (pane teardown). */
  private detachers = new Map<string, () => void>();
  /**
   * The pane strip's container width in px, reported by the shell after
   * mount (and on every resize). `0` means "not reported yet": the width
   * math falls back to `window.innerWidth - SIDEBAR_WIDTH_DEFAULT` (tests,
   * pre-mount), never below `PANE_MIN_WIDTH`.
   */
  private availableWidth = 0;
  /** Pending safety-net persist timer (see `scheduleDragPersist`). */
  private dragPersistTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly client: ChibiTransport = transport) {}

  /** The active pane (falls back to the first one); null only pre-restore. */
  get activePane(): ChatPane | null {
    return this.panes.find((p) => p.id === this.activePaneId) ?? this.panes[0] ?? null;
  }

  /** The pane currently showing `threadId`, if any (the dedupe seam). */
  paneOfThread(threadId: string): ChatPane | null {
    return this.panes.find((p) => p.chat.threadId === threadId) ?? null;
  }

  /**
   * Open `threadId` in the active pane: a pane already showing it is merely
   * activated (a thread lives in at most one pane); otherwise the active
   * pane's chat switches to the thread. A no-op when the active pane already
   * shows it.
   */
  async openInActivePane(threadId: string): Promise<void> {
    const existing = this.paneOfThread(threadId);
    if (existing) {
      if (existing.id !== this.activePaneId) this.setActivePane(existing.id);
      return;
    }
    const active = this.activePane;
    if (active === null) return;
    await active.chat.openThread(threadId);
    this.persist();
  }

  /**
   * Open `threadId` in a NEW pane inserted immediately to the right of the
   * active one, then activate it. Dedupe first: a pane already showing the
   * thread is activated and returned unchanged. At the cap the store returns
   * `{ ok: false, reason: 'limit' }` (the UI shows a toast) and adds nothing.
   * A thread that fails to load tears the fresh pane back down and returns
   * `{ ok: false, reason: 'load' }`.
   */
  async openInSplit(threadId: string): Promise<OpenSplitResult> {
    const existing = this.paneOfThread(threadId);
    if (existing) {
      this.setActivePane(existing.id);
      return { ok: true, pane: existing };
    }
    if (this.panes.length >= MAX_PANES) return { ok: false, reason: 'limit' };
    const insertAt = this.panes.findIndex((p) => p.id === this.activePaneId);
    const insertIndex = insertAt === -1 ? this.panes.length : insertAt + 1;
    const pane = this.createPane();
    this.panes.splice(insertIndex, 0, pane);
    // Keep `widths` index-aligned during the insert (a push would attach the
    // placeholder to the last pane and shift every later width); the even
    // redistribution right after overwrites every width anyway.
    this.widths.splice(insertIndex, 0, PANE_MIN_WIDTH);
    this.evenRedistribute();
    try {
      await pane.chat.openThread(threadId);
    } catch {
      // The pane was attached and inserted: tear it down exactly like a close.
      this.closePane(pane.id);
      return { ok: false, reason: 'load' };
    }
    this.activePaneId = pane.id;
    this.persist();
    return { ok: true, pane };
  }

  /**
   * Close a pane: detach and dispose its chat (releasing the thread claim),
   * drop it and its width, and keep at least one pane (closing the last one
   * is a no-op). When the closed pane was active, the neighbour activates,
   * preferring the pane to the left.
   */
  closePane(paneId: string): void {
    if (this.panes.length <= 1) return;
    const idx = this.panes.findIndex((p) => p.id === paneId);
    if (idx === -1) return;
    const pane = this.panes[idx];
    this.detachers.get(pane.id)?.();
    this.detachers.delete(pane.id);
    pane.chat.dispose();
    this.panes.splice(idx, 1);
    this.widths.splice(idx, 1);
    // The survivors refill the freed strip (a single survivor takes it all).
    this.rebalance();
    if (this.activePaneId === pane.id) {
      const neighbour = this.panes[Math.max(idx - 1, 0)] ?? this.panes[0];
      this.activePaneId = neighbour.id;
    }
    this.persist();
  }

  /** Activate a pane by id (unknown ids are ignored). */
  setActivePane(paneId: string): void {
    if (!this.panes.some((p) => p.id === paneId)) return;
    if (this.activePaneId === paneId) return;
    this.activePaneId = paneId;
    this.persist();
  }

  /** The pane's width: the rebalanced store value, floored for safety. */
  getPaneWidth(paneId: string): number {
    const idx = this.panes.findIndex((p) => p.id === paneId);
    const stored = idx >= 0 ? this.widths[idx] : undefined;
    return clampPaneWidth(stored ?? this.defaultPaneWidth());
  }

  /**
   * The shell reports the pane strip's real container width (it already
   * excludes the sidebar and includes the dividers). A change refits the
   * widths proportionally with the floor. Non-positive or non-finite
   * reports (jsdom, a hidden container) are ignored.
   */
  setAvailableWidth(px: number): void {
    if (!Number.isFinite(px) || px <= 0) return;
    const next = Math.floor(px);
    if (this.availableWidth === next) return;
    this.availableWidth = next;
    this.rebalance();
  }

  /**
   * Divider drag between pane `leftPaneId` and its right neighbour: a delta
   * of `delta` px moves the boundary, adding to the left pane and
   * subtracting from the right one. The effective delta is clamped so
   * neither pane drops below `PANE_MIN_WIDTH`; the pair's total never
   * changes. Unknown ids (or a left pane with no right neighbour) are
   * ignored.
   *
   * Persistence is NOT done here: a drag calls this on every animation
   * frame, and a `JSON.stringify` + `localStorage.setItem` per frame is
   * wasted work mid-drag. The shell persists once at the drag's end
   * (`endDividerDrag`); a debounced safety net covers a drag whose end
   * never fires.
   */
  moveDivider(leftPaneId: string, delta: number): void {
    const idx = this.panes.findIndex((p) => p.id === leftPaneId);
    const rightIdx = idx + 1;
    if (idx === -1 || rightIdx >= this.panes.length) return;
    const left = this.widths[idx];
    const right = this.widths[rightIdx];
    const effective = Math.max(
      -(left - PANE_MIN_WIDTH),
      Math.min(right - PANE_MIN_WIDTH, delta),
    );
    if (effective === 0) return;
    this.widths[idx] = left + effective;
    this.widths[rightIdx] = right - effective;
    this.scheduleDragPersist();
  }

  /**
   * Drag lifecycle: the shell calls this on divider pointerdown. While the
   * flag is up, panes suspend their scroll-pinning writes (the drag's own
   * end-of-drag re-anchor lands the viewport instead).
   */
  beginDividerDrag(): void {
    this.resizing = true;
  }

  /**
   * Drag lifecycle: the shell calls this on pointerup and pointercancel.
   * Persists the final dragged widths (a restore must see the dragged
   * layout) and disarms the safety-net debounce. A call with no drag
   * running only clears a possibly-pending safety net.
   */
  endDividerDrag(): void {
    this.clearDragPersistTimer();
    if (!this.resizing) return;
    this.resizing = false;
    this.persist();
  }

  /**
   * Safety net for a drag whose end never fires (a lost pointerup, a
   * teardown mid-drag): the last widths persist after this quiet period so
   * a restore still sees the dragged layout. `endDividerDrag` supersedes
   * it on every normal drag.
   */
  private scheduleDragPersist(): void {
    this.clearDragPersistTimer();
    this.dragPersistTimer = setTimeout(() => {
      this.dragPersistTimer = null;
      this.persist();
    }, DRAG_PERSIST_DEBOUNCE_MS);
  }

  private clearDragPersistTimer(): void {
    if (this.dragPersistTimer === null) return;
    clearTimeout(this.dragPersistTimer);
    this.dragPersistTimer = null;
  }

  /** Show the sidebar again (also via the shell's restore button). */
  setSidebarCollapsed(collapsed: boolean): void {
    if (this.sidebarCollapsed === collapsed) return;
    this.sidebarCollapsed = collapsed;
    this.persist();
  }

  toggleSidebar(): void {
    this.setSidebarCollapsed(!this.sidebarCollapsed);
  }

  /**
   * Tear every pane down (detach + dispose, releasing the ownership claims)
   * and empty the pane list. The shell calls this on unmount so no pane
   * keeps listening while no screen shows it; `restore()` also runs it
   * first, so a freshly mounted shell always rebuilds the layout from
   * persistence instead of inheriting a previous shell's in-memory panes.
   */
  teardown(): void {
    this.clearDragPersistTimer();
    this.resizing = false;
    for (const pane of this.panes) {
      this.detachers.get(pane.id)?.();
      this.detachers.delete(pane.id);
      pane.chat.dispose();
    }
    this.panes.length = 0;
    this.widths.length = 0;
    this.activePaneId = '';
  }

  /**
   * Startup restore: rebuild the persisted layout (panes for the saved
   * threadIds, skipping threads that fail to load, blank panes for saved `''`
   * ids), then the saved widths, active pane and sidebar flag. Always ends
   * with at least one pane: with nothing (or nothing restorable) persisted,
   * a single blank pane is created for the shell's startup flow. Safe to
   * call when nothing was persisted. Idempotent: any panes left over from a
   * previous shell are torn down first.
   */
  async restore(): Promise<void> {
    this.teardown();
    const saved = loadPersistedSplitView();
    this.sidebarCollapsed = saved?.sidebarCollapsed ?? false;
    if (saved !== null) {
      for (let i = 0; i < saved.threadIds.length; i++) {
        const threadId = saved.threadIds[i];
        if (threadId === '') {
          // A blank pane persists as-is (no thread to load).
          this.panes.push(this.createPane());
          continue;
        }
        const pane = this.createPane();
        try {
          await pane.chat.openThread(threadId);
          this.panes.push(pane);
        } catch {
          // A broken or vanished snapshot is skipped; the pane is discarded
          // (it never joined `panes`, so only its listeners need releasing).
          pane.chat.dispose();
        }
      }
      this.ensureWidths();
      for (let i = 0; i < this.widths.length; i++) {
        const savedWidth = saved.widths[i];
        if (typeof savedWidth === 'number') this.widths[i] = clampPaneWidth(savedWidth);
      }
    }
    if (this.panes.length === 0) {
      this.panes.push(this.createPane());
      this.ensureWidths();
    }
    // Refit the saved widths against the currently known strip width (the
    // pre-mount fallback here; the shell reports the real container width
    // after mount, which rebalances again).
    this.rebalance();
    const savedIndex = saved?.activeIndex ?? 0;
    const active =
      this.panes[Math.min(Math.max(savedIndex, 0), this.panes.length - 1)] ?? this.panes[0];
    this.activePaneId = active.id;
    this.persist();
  }

  /** Create a pane, attach its chat to the transport and track the detach. */
  private createPane(): ChatPane {
    const id = `pane-${++this.seq}`;
    const chat = new ChatState(this.client, id);
    // The chat's own thread switches (New chat, Fork, implicit first send)
    // must refresh the persisted layout even though the store did not drive
    // the switch.
    chat.onThreadChange = () => this.persist();
    this.detachers.set(id, chat.attach());
    return { id, chat };
  }

  /**
   * Keep `widths` aligned with `panes`: grow with the equal-split default,
   * truncate the surplus (explicit splices elsewhere keep most steps aligned).
   */
  private ensureWidths(): void {
    const fallback = this.defaultPaneWidth();
    while (this.widths.length < this.panes.length) this.widths.push(fallback);
    this.widths.length = this.panes.length;
  }

  /**
   * Equal-split seed width: the known strip width (the shell-reported
   * container width when set, the window-based fallback before that),
   * shared evenly.
   */
  private defaultPaneWidth(): number {
    const usable = Math.max(this.usableWidth(), PANE_MIN_WIDTH);
    return clampPaneWidth(Math.floor(usable / Math.max(this.panes.length, 1)));
  }

  /** The strip width the widths are fitted into (fallback before the shell reports). */
  private usableWidth(): number {
    if (this.availableWidth > 0) return this.availableWidth;
    const windowWidth = typeof window !== 'undefined' ? window.innerWidth : 1280;
    return Math.max(windowWidth - SIDEBAR_WIDTH_DEFAULT, PANE_MIN_WIDTH);
  }

  /**
   * Even distribution across ALL panes: every open resets the layout to
   * equal widths, deliberately overriding previously dragged widths. Each
   * pane gets `floor((usable - (n - 1) * DIVIDER_WIDTH) / n)` px and the
   * sub-px remainder (0..n-1 px) goes to the first panes, so the panes plus
   * the dividers fill the strip exactly. When the strip cannot hold n panes
   * at the floor, every pane pins at `PANE_MIN_WIDTH` (the overflow layout).
   */
  private evenRedistribute(): void {
    const n = this.panes.length;
    if (n === 0) return;
    const usable = Math.max(this.usableWidth() - (n - 1) * DIVIDER_WIDTH, 0);
    if (usable < n * PANE_MIN_WIDTH) {
      this.widths = this.panes.map(() => PANE_MIN_WIDTH);
      return;
    }
    const base = Math.floor(usable / n);
    const remainder = usable - base * n;
    this.widths = this.panes.map((_, i) => base + (i < remainder ? 1 : 0));
  }

  /**
   * Refit `widths` so the panes plus the dividers fill the strip exactly:
   * `sum(widths) + (n - 1) * DIVIDER_WIDTH == usable` whenever
   * `usable >= n * PANE_MIN_WIDTH`. Every pane keeps at least
   * `PANE_MIN_WIDTH`; when the strip cannot hold n floors the overflow is
   * accepted (every pane at the floor, never a zero-width pane). Panes that
   * would scale below the floor take exactly the floor and the rest rescale
   * over the remaining budget.
   */
  private rebalance(): void {
    const n = this.panes.length;
    if (n === 0) return;
    this.ensureWidths();
    const usable = this.usableWidth() - (n - 1) * DIVIDER_WIDTH;
    if (usable < n * PANE_MIN_WIDTH) {
      this.widths = this.panes.map(() => PANE_MIN_WIDTH);
      return;
    }
    // Water-filling: proportionally scale the current widths into the
    // budget, pinning any pane that would dip below the floor at exactly
    // the floor and redistributing its share of the budget to the rest.
    const shares = this.widths.map((w) => (Number.isFinite(w) && w > 0 ? w : 1));
    const atFloor: boolean[] = new Array(n).fill(false);
    let flooredTotal = 0;
    for (let guard = 0; guard < n; guard++) {
      const freeSum = shares.reduce((s, w, i) => (atFloor[i] ? s : s + w), 0);
      const scale = (usable - flooredTotal) / freeSum;
      let pinnedAny = false;
      for (let i = 0; i < n; i++) {
        if (!atFloor[i] && shares[i] * scale < PANE_MIN_WIDTH) {
          atFloor[i] = true;
          flooredTotal += PANE_MIN_WIDTH;
          pinnedAny = true;
        }
      }
      if (!pinnedAny) break;
    }
    const freeSum = shares.reduce((s, w, i) => (atFloor[i] ? s : s + w), 0);
    const scaled = shares.map((w, i) =>
      atFloor[i] ? PANE_MIN_WIDTH : w * ((usable - flooredTotal) / freeSum),
    );
    // Integer rounding that preserves the total: floor every pane, then
    // hand the (sub-px) rounding remainder out one px at a time, largest
    // fractional part first.
    const widths = scaled.map((w) => Math.floor(w));
    const byFraction = scaled
      .map((w, i) => ({ i, frac: w - Math.floor(w) }))
      .sort((a, b) => b.frac - a.frac);
    let remainder = usable - widths.reduce((s, w) => s + w, 0);
    for (let k = 0; remainder > 0 && k < byFraction.length; k++, remainder--) {
      widths[byFraction[k].i] += 1;
    }
    this.widths = widths;
  }

  /** Persist the layout; private mode (or a blocked store) degrades silently. */
  private persist(): void {
    try {
      const data: PersistedSplitView = {
        threadIds: this.panes.map((p) => p.chat.threadId),
        activeIndex: Math.max(
          this.panes.findIndex((p) => p.id === this.activePaneId),
          0,
        ),
        widths: this.widths.map((w) => clampPaneWidth(w)),
        sidebarCollapsed: this.sidebarCollapsed,
      };
      localStorage.setItem(SPLIT_VIEW_STORAGE_KEY, JSON.stringify(data));
    } catch {
      // Persistence unavailable: the layout still applies for this session.
    }
  }
}

/** App-wide singleton; ChatScreen and the sidebar code against this one. */
export const splitView = new SplitViewStore();
