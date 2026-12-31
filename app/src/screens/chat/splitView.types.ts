import type { ChatState } from './state.svelte';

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
export const DRAG_PERSIST_DEBOUNCE_MS = 400;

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
export type PersistedPane =
  | { kind: 'chat'; threadId: string }
  | { kind: 'file'; path: string }
  | { kind: 'collection'; collectionId: string };

/** The persisted layout mirror, version 3. */
export interface PersistedSplitViewV3 {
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
export interface NormalizedSplitView {
  panes: PersistedPane[];
  activeIndex: number;
  widths: number[];
  sidebarCollapsed: boolean;
}
