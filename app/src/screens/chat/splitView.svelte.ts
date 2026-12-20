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
/** Pane floor in px (flex-basis); a drag setter can never go below it. */
export const PANE_MIN_WIDTH = 320;
export const SPLIT_VIEW_STORAGE_KEY = 'chibi-split-view';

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
  /** Flex-basis width per pane, index-aligned with `panes`. */
  widths = $state<number[]>([]);

  private seq = 0;
  /** Pane id -> chat transport detach function (pane teardown). */
  private detachers = new Map<string, () => void>();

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
    const pane = this.createPane();
    this.panes.splice(insertAt === -1 ? this.panes.length : insertAt + 1, 0, pane);
    this.ensureWidths();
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

  /** The pane's flex-basis width: persisted value, else the equal-split default. */
  getPaneWidth(paneId: string): number {
    const idx = this.panes.findIndex((p) => p.id === paneId);
    const stored = idx >= 0 ? this.widths[idx] : undefined;
    return clampPaneWidth(stored ?? this.defaultPaneWidth());
  }

  /**
   * Drag setter: clamp to the `PANE_MIN_WIDTH` floor and persist. Unknown
   * pane ids are ignored.
   */
  setPaneWidth(paneId: string, px: number): void {
    const idx = this.panes.findIndex((p) => p.id === paneId);
    if (idx === -1) return;
    this.widths[idx] = clampPaneWidth(px);
    this.persist();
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

  /** Equal-split default: the window width minus the sidebar, shared evenly. */
  private defaultPaneWidth(): number {
    const windowWidth = typeof window !== 'undefined' ? window.innerWidth : 1280;
    const usable = Math.max(windowWidth - SIDEBAR_WIDTH_DEFAULT, PANE_MIN_WIDTH);
    return clampPaneWidth(Math.floor(usable / Math.max(this.panes.length, 1)));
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
