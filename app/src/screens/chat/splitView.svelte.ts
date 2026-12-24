/**
 * Split view state for the chat area: up to `MAX_PANES` panes, each one a
 * chat pane (owning a `ChatState` instance with its own thread, transcript
 * and composer), a file pane (a canonical path, read lazily by the pane
 * component) or a collection pane (a collection id, loaded lazily by the
 * pane component). The store owns pane lifecycle (open, dedupe, close,
 * activate), per-pane widths and the sidebar collapse flag, and persists the
 * whole layout in localStorage (`chibi-split-view`) with the same try/catch
 * degrade-to-session-only pattern as `sidebarWidth.ts`.
 *
 * Ownership: every chat pane claims its thread in the shared registry
 * (`paneOwnership.ts`, claimed by `ChatState` itself on every thread change),
 * so a pane ignores frames of threads owned by another pane. The panes'
 * transport subscriptions attach at pane creation (`createPane`), and the
 * shell (ChatScreen) only ever reads `panes` / `activePane`: the store is
 * the single writer of the pane list.
 *
 * A pane is a discriminated union (`ViewPane`): the `kind` field decides
 * what a pane holds. Chat panes carry a live `ChatState`; file panes carry
 * a canonical path and nothing else (the viewer state lives in the pane
 * component and is never persisted); collection panes carry a collection id
 * and nothing else (the loaded snapshot lives in the pane component and is
 * never persisted).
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
export interface ChatPaneView {
  kind: 'chat';
  id: string;
  chat: ChatState;
}

/**
 * One file area pane: a stable id plus the canonical path of the file it
 * shows. The path is the only persisted runtime state of a file pane; the
 * viewer state (loading, error, scroll) lives in the pane component.
 */
export interface FilePaneView {
  kind: 'file';
  id: string;
  path: string;
}

/**
 * One collection pane: a stable id plus the id of the collection it shows.
 * The collection id is the only persisted runtime state of a collection
 * pane; the loaded snapshot (and its loading/error state) lives in the pane
 * component.
 */
export interface CollectionPaneView {
  kind: 'collection';
  id: string;
  collectionId: string;
}

/** A pane of the split view: a chat pane, a file pane or a collection pane. */
export type ViewPane = ChatPaneView | FilePaneView | CollectionPaneView;

/** `openInSplit` / `openFile` / `openCollection` outcome: the new (or deduped) pane, or why nothing opened. */
export type OpenSplitResult =
  | { ok: true; pane: ViewPane }
  | { ok: false; reason: 'limit' | 'load' };

/**
 * One persisted pane: a chat pane (by thread id, `''` for a blank pane), a
 * file pane (by canonical path) or a collection pane (by collection id).
 * Nothing else about a pane is persisted.
 */
type PersistedPane =
  | { kind: 'chat'; threadId: string }
  | { kind: 'file'; path: string }
  | { kind: 'collection'; collectionId: string };

/** The persisted layout mirror, version 3. */
interface PersistedSplitViewV3 {
  version: 3;
  panes: PersistedPane[];
  activeIndex: number;
  widths: number[];
  sidebarCollapsed: boolean;
}

/**
 * The normalized loader output: the same shape for every persisted version
 * (the legacy v1 layout is migrated into it), so `restore()` never has to
 * know which version it read.
 */
interface NormalizedSplitView {
  panes: PersistedPane[];
  activeIndex: number;
  widths: number[];
  sidebarCollapsed: boolean;
}

function clampPaneWidth(width: number): number {
  if (!Number.isFinite(width)) return PANE_MIN_WIDTH;
  return Math.max(PANE_MIN_WIDTH, Math.floor(width));
}

/**
 * Keep the persisted pane entries of the known shapes: a chat entry with a
 * non-string thread id becomes a blank chat pane, a file entry without a
 * usable path is dropped, a collection entry without a usable id is dropped.
 *
 * This is also the v2 -> v3 migration seam: a v2 pane list carries only chat
 * and file entries, so normalizing it yields the same entries and the next
 * `persist()` writes the v3 shape.
 */
function normalizePersistedPanes(entries: unknown[]): PersistedPane[] {
  const panes: PersistedPane[] = [];
  for (const entry of entries) {
    if (entry === null || typeof entry !== 'object') continue;
    const record = entry as Record<string, unknown>;
    if (record.kind === 'chat') {
      panes.push({
        kind: 'chat',
        threadId: typeof record.threadId === 'string' ? record.threadId : '',
      });
      continue;
    }
    if (record.kind === 'file') {
      if (typeof record.path !== 'string' || record.path === '') continue;
      panes.push({ kind: 'file', path: record.path });
    }
    if (record.kind === 'collection') {
      if (typeof record.collectionId !== 'string' || record.collectionId === '') continue;
      panes.push({ kind: 'collection', collectionId: record.collectionId });
    }
  }
  return panes;
}

/** Read the persisted layout; null when absent, corrupt or of the wrong shape. */
function loadPersistedSplitView(): NormalizedSplitView | null {
  try {
    const raw = localStorage.getItem(SPLIT_VIEW_STORAGE_KEY);
    if (raw === null) return null;
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    const activeIndex = typeof record.activeIndex === 'number' ? record.activeIndex : 0;
    const widths = Array.isArray(record.widths)
      ? record.widths.filter((w): w is number => typeof w === 'number')
      : [];
    const sidebarCollapsed = record.sidebarCollapsed === true;
    if (record.version === 3 || record.version === 2) {
      // Version 3: chat/file/collection pane kinds. Version 2: the same pane
      // list without collections (the migration is the normalizer, which
      // keeps every v2 entry and gains the collection branch).
      if (!Array.isArray(record.panes)) return null;
      return {
        panes: normalizePersistedPanes(record.panes),
        activeIndex,
        widths,
        sidebarCollapsed,
      };
    }
    if (record.version === undefined || record.version === null) {
      // Legacy version 1: a flat list of thread ids, every entry a chat pane.
      if (!Array.isArray(record.threadIds)) return null;
      const threadIds = record.threadIds.filter((t): t is string => typeof t === 'string');
      return {
        panes: threadIds.map((threadId) => ({ kind: 'chat', threadId })),
        activeIndex,
        widths,
        sidebarCollapsed,
      };
    }
    // An unknown version is a wrong shape: the layout is not restored.
    return null;
  } catch {
    return null;
  }
}

export class SplitViewStore {
  /** The panes, in display order; never empty after `restore()`. */
  panes = $state<ViewPane[]>([]);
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
  get activePane(): ViewPane | null {
    return this.panes.find((p) => p.id === this.activePaneId) ?? this.panes[0] ?? null;
  }

  /** The active pane when it is a chat pane; null for a file or collection pane. */
  activeChatPane(): ChatPaneView | null {
    const active = this.activePane;
    return active !== null && active.kind === 'chat' ? active : null;
  }

  /** Every chat pane, in display order (file and collection panes are left out). */
  chatPanes(): ChatPaneView[] {
    return this.panes.filter((p): p is ChatPaneView => p.kind === 'chat');
  }

  /**
   * The pane currently showing `threadId`, if any (the dedupe seam). Only
   * chat panes carry a thread: a file or collection pane never matches.
   */
  paneOfThread(threadId: string): ChatPaneView | null {
    const pane = this.panes.find(
      (p): p is ChatPaneView => p.kind === 'chat' && p.chat.threadId === threadId,
    );
    return pane ?? null;
  }

  /** The pane currently showing `path`, if any (the file dedupe seam). */
  paneOfFile(path: string): FilePaneView | null {
    const pane = this.panes.find(
      (p): p is FilePaneView => p.kind === 'file' && p.path === path,
    );
    return pane ?? null;
  }

  /** The pane currently showing `collectionId`, if any (the collection dedupe seam). */
  paneOfCollection(collectionId: string): CollectionPaneView | null {
    const pane = this.panes.find(
      (p): p is CollectionPaneView => p.kind === 'collection' && p.collectionId === collectionId,
    );
    return pane ?? null;
  }

  /**
   * Open `threadId` in the active pane: a pane already showing it is merely
   * activated (a thread lives in at most one pane); otherwise the active
   * pane's chat switches to the thread. A no-op when the active pane already
   * shows it.
   *
   * With a file or collection pane active the thread cannot go there, so it
   * goes to the nearest chat pane (the left neighbour first, then the right
   * ones). With no chat pane at all the thread opens in a new pane instead;
   * when the pane cap refuses that new pane, the active pane converts in
   * place into a chat pane showing the thread.
   */
  async openInActivePane(threadId: string): Promise<void> {
    const existing = this.paneOfThread(threadId);
    if (existing) {
      if (existing.id !== this.activePaneId) this.setActivePane(existing.id);
      return;
    }
    const active = this.activePane;
    if (active === null) return;
    if (active.kind === 'chat') {
      await active.chat.openThread(threadId);
      this.persist();
      return;
    }
    const nearest = this.nearestChatPane();
    if (nearest !== null) {
      await nearest.chat.openThread(threadId);
      this.persist();
      return;
    }
    // No chat pane at all: the thread opens in a new pane. When the pane cap
    // refuses the new pane, the active pane converts in place into a chat pane
    // showing the thread, so the sidebar stays usable in a chat-less layout at
    // the cap.
    const opened = await this.openInSplit(threadId);
    if (!opened.ok && opened.reason === 'limit') {
      await this.replacePaneWithChat(active.id, threadId);
    }
  }

  /**
   * Start a new chat: in the active chat pane, else in the nearest chat
   * pane (the left neighbour first), else in a fresh chat pane (the pane
   * cap applies; a chat-less layout at the cap converts the active pane in
   * place instead). Returns false when no chat pane could take the new chat.
   */
  newThreadInActiveChat(): boolean {
    const active = this.activePane;
    if (active !== null && active.kind === 'chat') {
      active.chat.newThread();
      return true;
    }
    const nearest = this.nearestChatPane();
    if (nearest !== null) {
      nearest.chat.newThread();
      return true;
    }
    if (this.panes.length >= MAX_PANES) {
      if (active === null) return false;
      this.spliceChatPane(active.id, this.createPane());
      return true;
    }
    const pane = this.createPane();
    this.insertPane(pane);
    this.activePaneId = pane.id;
    this.persist();
    return true;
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
    this.insertPaneAt(insertIndex, pane);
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
   * Open a file in a NEW pane inserted immediately to the right of the
   * active one, then activate it. The path must already be approved (the
   * entry points ask the backend first): the store stays a pure state
   * machine and never touches the backend itself.
   *
   * Dedupe first: a pane already showing the path is activated and
   * returned. At the cap the store returns `{ ok: false, reason: 'limit' }`
   * and adds nothing. The file itself is read lazily by the pane, so this
   * never fails with a load error.
   */
  openFile(path: string): OpenSplitResult {
    const existing = this.paneOfFile(path);
    if (existing) {
      this.setActivePane(existing.id);
      return { ok: true, pane: existing };
    }
    if (this.panes.length >= MAX_PANES) return { ok: false, reason: 'limit' };
    const insertAt = this.panes.findIndex((p) => p.id === this.activePaneId);
    const insertIndex = insertAt === -1 ? this.panes.length : insertAt + 1;
    const pane: FilePaneView = { kind: 'file', id: `pane-${++this.seq}`, path };
    this.insertPaneAt(insertIndex, pane);
    this.activePaneId = pane.id;
    this.persist();
    return { ok: true, pane };
  }

  /**
   * Open `collectionId` in the active pane: a pane already showing it is
   * merely activated; a chat or file pane active is converted in place into a
   * collection pane showing it (same pane id, same index, same width, still
   * active; the list never grows, so clicking a collection never creates a
   * split view). A collection pane active switches its collection in place,
   * and with a chat or file pane active next to an existing collection pane
   * the nearest collection pane (left neighbour first, then right) takes it.
   * `openCollection` is the explicit "Open in split view" action.
   */
  openCollectionInActivePane(collectionId: string): OpenSplitResult {
    const existing = this.paneOfCollection(collectionId);
    if (existing) {
      if (existing.id !== this.activePaneId) this.setActivePane(existing.id);
      return { ok: true, pane: existing };
    }
    const active = this.activePane;
    if (active === null) return { ok: false, reason: 'load' };
    if (active.kind === 'collection') {
      active.collectionId = collectionId;
      this.persist();
      return { ok: true, pane: active };
    }
    const nearest = this.nearestCollectionPane();
    if (nearest !== null) {
      nearest.collectionId = collectionId;
      this.persist();
      return { ok: true, pane: nearest };
    }
    const converted = this.convertPaneToCollection(active.id, collectionId);
    if (converted === null) return { ok: false, reason: 'load' };
    return { ok: true, pane: converted };
  }

  /**
   * Replace the pane `paneId` with a collection pane carrying the SAME pane
   * id at the SAME index: the width stays index-aligned and `activePaneId`
   * is left alone. A chat pane's chat is detached and disposed first (the
   * same teardown a close runs), so its ownership claim and listeners never
   * leak. Returns the new pane, or null when `paneId` names no pane.
   */
  private convertPaneToCollection(paneId: string, collectionId: string): CollectionPaneView | null {
    const idx = this.panes.findIndex((p) => p.id === paneId);
    if (idx === -1) return null;
    const pane = this.panes[idx];
    if (pane.kind === 'chat') this.disposeChat(pane);
    const converted: CollectionPaneView = { kind: 'collection', id: pane.id, collectionId };
    this.panes.splice(idx, 1, converted);
    this.persist();
    return converted;
  }

  /**
   * Replace the pane `paneId` with a fresh chat pane at the SAME index,
   * optionally opening `threadId` in it. The chat is created and loaded
   * before the splice: a failed load leaves the original pane untouched.
   * Used for a chat-less layout at the pane cap, where a new pane cannot be
   * inserted; `openInActivePane` / `newThreadInActiveChat` stay usable.
   */
  private async replacePaneWithChat(paneId: string, threadId: string): Promise<void> {
    if (!this.panes.some((p) => p.id === paneId)) return;
    const fresh = this.createPane();
    try {
      await fresh.chat.openThread(threadId);
    } catch {
      // A failed load tears the fresh chat down and keeps the original pane.
      this.disposeChat(fresh);
      return;
    }
    this.spliceChatPane(paneId, fresh);
  }

  /**
   * Put the already prepared chat pane `fresh` in place of the pane
   * `paneId`: the same index, the same width slot, and the fresh pane becomes
   * the active one. The replaced chat is detached and disposed first.
   */
  private spliceChatPane(paneId: string, fresh: ChatPaneView): void {
    const idx = this.panes.findIndex((p) => p.id === paneId);
    if (idx === -1) return;
    const pane = this.panes[idx];
    if (pane.kind === 'chat') this.disposeChat(pane);
    this.panes.splice(idx, 1, fresh);
    this.activePaneId = fresh.id;
    this.persist();
  }

  /**
   * Tear a chat pane's chat down: detach it from the transport, drop the
   * tracked detach function and dispose it (releasing its thread claim).
   * The same teardown a close and a teardown run, shared by every pane that
   * leaves the layout or changes kind.
   */
  private disposeChat(pane: ChatPaneView): void {
    this.detachers.get(pane.id)?.();
    this.detachers.delete(pane.id);
    pane.chat.dispose();
  }

  /**
   * Open a collection in a NEW pane inserted immediately to the right of the
   * active one, then activate it. Mirrors `openFile`: dedupe by collection
   * id first (an existing pane is activated and returned), then the pane cap.
   * The collection itself is loaded lazily by the pane, so this never fails
   * with a load error.
   */
  openCollection(collectionId: string): OpenSplitResult {
    const existing = this.paneOfCollection(collectionId);
    if (existing) {
      this.setActivePane(existing.id);
      return { ok: true, pane: existing };
    }
    if (this.panes.length >= MAX_PANES) return { ok: false, reason: 'limit' };
    const insertAt = this.panes.findIndex((p) => p.id === this.activePaneId);
    const insertIndex = insertAt === -1 ? this.panes.length : insertAt + 1;
    const pane: CollectionPaneView = {
      kind: 'collection',
      id: `pane-${++this.seq}`,
      collectionId,
    };
    this.insertPaneAt(insertIndex, pane);
    this.activePaneId = pane.id;
    this.persist();
    return { ok: true, pane };
  }

  /**
   * Close a pane: detach and dispose its chat (releasing the thread claim),
   * drop it and its width, and keep at least one pane (closing the last one
   * is a no-op). The last chat pane also stays while other panes exist: the
   * layout keeps one while a chat pane is left. When the closed pane was
   * active, the neighbour activates, preferring the pane to the left. A file
   * or collection pane has no chat to dispose.
   */
  closePane(paneId: string): void {
    if (this.panes.length <= 1) return;
    const idx = this.panes.findIndex((p) => p.id === paneId);
    if (idx === -1) return;
    const pane = this.panes[idx];
    if (pane.kind === 'chat' && this.chatPanes().length <= 1) return;
    if (pane.kind === 'chat') this.disposeChat(pane);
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

  /**
   * Close a pane when another pane remains; when it is the only pane left,
   * replace it in place with a fresh blank chat pane at the same index and
   * activate it. Used by a pane whose subject was deleted from the sidebar
   * (a collection): `closePane` is a no-op on the last pane, and a lone
   * collection pane of a deleted collection would be a dead end with no
   * close button and no chat.
   */
  closePaneOrReplaceWithNewChat(paneId: string): void {
    if (this.panes.length > 1) {
      this.closePane(paneId);
      return;
    }
    this.spliceChatPane(paneId, this.createPane());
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
   * A file or collection pane holds no chat, so it has nothing to tear down.
   */
  teardown(): void {
    this.clearDragPersistTimer();
    this.resizing = false;
    for (const pane of this.panes) {
      if (pane.kind !== 'chat') continue;
      this.disposeChat(pane);
    }
    this.panes.length = 0;
    this.widths.length = 0;
    this.activePaneId = '';
  }

  /**
   * Startup restore: rebuild the persisted layout (panes for the saved
   * threads, skipping threads that fail to load, blank panes for saved `''`
   * ids, file panes for the saved paths, skipping files that cannot be
   * approved for viewing, collection panes for the saved collection ids),
   * then the saved widths, active pane and sidebar flag. With nothing (or
   * nothing restorable) persisted, a single blank chat pane is created for
   * the shell's startup flow. Safe to call when nothing was persisted.
   * Idempotent: any panes left over from a previous shell are torn down
   * first.
   */
  async restore(): Promise<void> {
    this.teardown();
    const saved = loadPersistedSplitView();
    this.sidebarCollapsed = saved?.sidebarCollapsed ?? false;
    if (saved !== null) {
      await this.restoreSavedPanes(saved);
    }
    // Nothing restorable (nothing persisted, or every saved pane was
    // skipped): always end with one blank chat pane. A restored layout with
    // only file or collection panes stays as saved, without a chat pane:
    // the shell renders the sidebar from a stand-in chat and adding a
    // chat pane here would turn a single collection pane back into a split
    // view on every restart.
    if (this.panes.length === 0) {
      this.panes.push(this.createPane());
      this.widths = [this.defaultPaneWidth()];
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

  /**
   * Rebuild the saved panes. A chat pane loads its thread (a thread that
   * fails to load is skipped), a file pane is approved for viewing again
   * (the persisted layout is user-editable, so the backend allowlist must
   * re-admit the path; a file that cannot be approved is skipped), and a
   * collection pane is rebuilt from its id alone (the pane loads the
   * snapshot lazily, and a vanished collection shows the pane's error state).
   *
   * A skipped pane never joins `panes`, so the survivors keep their OWN
   * saved widths: the width of a skipped pane is skipped with it.
   */
  private async restoreSavedPanes(saved: NormalizedSplitView): Promise<void> {
    const survivorWidths: number[] = [];
    for (let i = 0; i < saved.panes.length; i++) {
      const entry = saved.panes[i];
      const savedWidth = saved.widths[i];
      const width = typeof savedWidth === 'number' ? clampPaneWidth(savedWidth) : 0;
      if (entry.kind === 'chat') {
        if (entry.threadId === '') {
          // A blank pane persists as-is (no thread to load).
          this.panes.push(this.createPane());
          survivorWidths.push(width);
          continue;
        }
        const pane = this.createPane();
        try {
          await pane.chat.openThread(entry.threadId);
          this.panes.push(pane);
          survivorWidths.push(width);
        } catch {
          // A broken or vanished snapshot is skipped; the pane is discarded
          // (it never joined `panes`, so only its listeners need releasing).
          this.disposeChat(pane);
        }
        continue;
      }
      if (entry.kind === 'collection') {
        // A collection pane carries only its id: the pane component loads the
        // snapshot lazily (a collection that no longer exists shows the
        // pane's own error state, mirroring a FilePane whose read fails).
        this.panes.push({
          kind: 'collection',
          id: `pane-${++this.seq}`,
          collectionId: entry.collectionId,
        });
        survivorWidths.push(width);
        continue;
      }
      const canonical = await this.approvePath(entry.path);
      if (canonical === null) continue;
      this.panes.push({ kind: 'file', id: `pane-${++this.seq}`, path: canonical });
      survivorWidths.push(width);
    }
    this.widths = survivorWidths.map((w) => (w > 0 ? w : this.defaultPaneWidth()));
  }

  /** Approve a persisted path for viewing; null when it cannot be approved. */
  private async approvePath(path: string): Promise<string | null> {
    try {
      const approved = await this.client.invoke('approve_view_file', { path });
      return typeof approved === 'string' && approved !== '' ? approved : null;
    } catch {
      return null;
    }
  }

  /** Create a pane, attach its chat to the transport and track the detach. */
  private createPane(): ChatPaneView {
    const id = `pane-${++this.seq}`;
    const chat = new ChatState(this.client, id);
    // The chat's own thread switches (New chat, Fork, implicit first send)
    // must refresh the persisted layout even though the store did not drive
    // the switch.
    chat.onThreadChange = () => this.persist();
    this.detachers.set(id, chat.attach());
    return { kind: 'chat', id, chat };
  }

  /**
   * Insert a pane right of the active one: the pane list and the width
   * list stay index-aligned during the insert (a push would attach the
   * placeholder to the last pane and shift every later width); the even
   * redistribution right after overwrites every width anyway.
   */
  private insertPaneAt(insertIndex: number, pane: ViewPane): void {
    this.panes.splice(insertIndex, 0, pane);
    this.widths.splice(insertIndex, 0, PANE_MIN_WIDTH);
    this.evenRedistribute();
  }

  /** Insert a pane right of the active one and activate it. */
  private insertPane(pane: ViewPane): void {
    const insertAt = this.panes.findIndex((p) => p.id === this.activePaneId);
    const insertIndex = insertAt === -1 ? this.panes.length : insertAt + 1;
    this.insertPaneAt(insertIndex, pane);
    this.activePaneId = pane.id;
  }

  /**
   * The chat pane nearest to the active one: the left neighbours first
   * (the closest one wins), then the right neighbours. Null when the layout
   * holds no chat pane at all.
   */
  private nearestChatPane(): ChatPaneView | null {
    const active = this.activePane;
    const activeIdx = active === null ? -1 : this.panes.indexOf(active);
    if (activeIdx === -1) return this.chatPanes()[0] ?? null;
    for (let i = activeIdx - 1; i >= 0; i--) {
      const pane = this.panes[i];
      if (pane.kind === 'chat') return pane;
    }
    for (let i = activeIdx + 1; i < this.panes.length; i++) {
      const pane = this.panes[i];
      if (pane.kind === 'chat') return pane;
    }
    return null;
  }

  /**
   * The collection pane nearest to the active one: the left neighbours first
   * (the closest one wins), then the right neighbours. Null when the layout
   * holds no collection pane at all.
   */
  private nearestCollectionPane(): CollectionPaneView | null {
    const active = this.activePane;
    const activeIdx = active === null ? -1 : this.panes.indexOf(active);
    if (activeIdx === -1) {
      return this.panes.find((p): p is CollectionPaneView => p.kind === 'collection') ?? null;
    }
    for (let i = activeIdx - 1; i >= 0; i--) {
      const pane = this.panes[i];
      if (pane.kind === 'collection') return pane;
    }
    for (let i = activeIdx + 1; i < this.panes.length; i++) {
      const pane = this.panes[i];
      if (pane.kind === 'collection') return pane;
    }
    return null;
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

  /** The persisted mirror of one pane: only its kind and its identifying field. */
  private persistPane(pane: ViewPane): PersistedPane {
    if (pane.kind === 'chat') return { kind: 'chat', threadId: pane.chat.threadId };
    if (pane.kind === 'file') return { kind: 'file', path: pane.path };
    return { kind: 'collection', collectionId: pane.collectionId };
  }

  /** Persist the layout; private mode (or a blocked store) degrades silently. */
  private persist(): void {
    try {
      const data: PersistedSplitViewV3 = {
        version: 3,
        panes: this.panes.map((p) => this.persistPane(p)),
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
