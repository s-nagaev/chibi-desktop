/**
 * File-pane entry point 2: files dropped from Finder onto the window.
 *
 * Tauri's own drag-drop event is the only reliable source (an HTML5 file
 * drop never fires while `dragDropEnabled` is on), and Tauri reports drop
 * positions in physical pixels. The listener lives in the shell
 * (`ChatScreen.svelte`); everything else here is pure and injectable so the
 * hit test and the DPR conversion can be tested without a real webview.
 *
 * A drop on the composer area is a deliberate no-op: it is reserved for a
 * future attach-by-drag flow and must not open a file pane under the input.
 */
import { transport } from '../../transport';
import { openFiles } from './fileOpen';

/** The toast wording shared with the sidebar picker (part 1). */
const LIMIT_MESSAGE = 'Split view holds at most 3 panes. Close a pane first.';
const OPEN_FAILED_MESSAGE = 'Could not open the dropped files.';

/** The part of the Tauri drag-drop payload this module reads. */
export type DropEventLike = {
  type: 'enter' | 'over' | 'drop' | 'leave';
  paths?: string[];
  position?: { x: number; y: number };
};

/**
 * True when the point (CSS pixels) lands on the composer of any pane: the
 * element under it, or an ancestor of it, is (inside) `.composer-wrap`.
 */
export function dropHitsComposer(
  x: number,
  y: number,
  elementAt: (x: number, y: number) => Element | null = (cx, cy) => document.elementFromPoint(cx, cy),
): boolean {
  const target = elementAt(x, y);
  return target !== null && target.closest('.composer-wrap') !== null;
}

/**
 * Approve every dropped path with the backend, then open the survivors as
 * file panes through the store (input order preserved). A path whose
 * approval rejects is counted in `skipped` and dropped. A directory passes
 * approval and only fails later inside its pane, which is acceptable.
 */
export async function openDroppedPaths(
  paths: readonly string[],
  notify: (message: string) => void,
): Promise<{ opened: string[]; skipped: number }> {
  if (paths.length === 0) return { opened: [], skipped: 0 };
  const approved: string[] = [];
  let skipped = 0;
  for (const path of paths) {
    try {
      const canonical = await transport.invoke('approve_view_file', { path });
      approved.push(canonical);
    } catch {
      skipped += 1;
    }
  }
  const out = openFiles(approved);
  if (out.limitSkipped > 0) notify(LIMIT_MESSAGE);
  else if (skipped > 0 && out.opened.length === 0) notify(OPEN_FAILED_MESSAGE);
  return { opened: out.opened, skipped };
}

/**
 * Route one Tauri drag-drop payload: only `drop` with a non-empty path list
 * acts, positions are converted from physical to CSS pixels with `dpr`, and
 * a drop on the composer is a documented no-op (reserved for a future
 * attach-by-drag). Everything else opens the files as panes.
 */
export async function handleDropEvent(
  payload: DropEventLike,
  notify: (message: string) => void,
  opts: { dpr?: number; elementAt?: (x: number, y: number) => Element | null } = {},
): Promise<void> {
  if (payload.type !== 'drop') return;
  const paths = payload.paths ?? [];
  if (paths.length === 0) return;
  const position = payload.position;
  if (position !== undefined) {
    const ratio = opts.dpr ?? (typeof window === 'undefined' ? 1 : window.devicePixelRatio || 1);
    const cssX = position.x / ratio;
    const cssY = position.y / ratio;
    // The composer hit is a no-op on purpose: dropping on the input will
    // attach the file to the chat once attach-by-drag exists.
    if (dropHitsComposer(cssX, cssY, opts.elementAt)) return;
  }
  await openDroppedPaths(paths, notify);
}

/**
 * Subscribe to the webview drag-drop event inside Tauri. Outside Tauri, or
 * when the dynamic import or the subscription fails, resolves to a no-op
 * unlisten: startup never throws over a missing drag-drop hook.
 */
export function attachFileDrop(notify: (message: string) => void): Promise<() => void> {
  if (typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window)) {
    return Promise.resolve(() => {});
  }
  return import('@tauri-apps/api/webview')
    .then(({ getCurrentWebview }) =>
      getCurrentWebview().onDragDropEvent((event) => {
        void handleDropEvent(event.payload as DropEventLike, notify);
      }),
    )
    .then((unlisten) => () => unlisten())
    .catch(() => () => {});
}
