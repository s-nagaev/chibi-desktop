/**
 * Sidebar resize state: the sidebar's right edge is a drag handle. The width
 * starts at the persisted value (or the `--sidebar-w` default), stays inside
 * [SIDEBAR_WIDTH_MIN, window / 3] and the clamp is recomputed on every window
 * resize, so an already-dragged width can never outgrow the window. Runes
 * live in this `.svelte.ts` module (Svelte 5); the sidebar creates one
 * instance from its component init, which is where the pointer effect roots.
 */
import {
  clampSidebarWidth,
  loadSidebarWidth,
  saveSidebarWidth,
  SIDEBAR_WIDTH_DEFAULT,
} from './sidebarWidth';

/** One sidebar's resize state and its drag handlers. */
export interface SidebarResize {
  /** Current sidebar width in px; the sidebar's inline style binds to it. */
  readonly width: number;
  /** Pointerdown on the resize handle starts the drag (left button only). */
  startResize(event: PointerEvent): void;
  /** Re-clamp the width after the window resized. */
  reclamp(): void;
}

/**
 * Create the resize state of one sidebar. Call it from a component init: the
 * pointer listeners live in an effect rooted there, so they are removed with
 * the component.
 */
export function createSidebarResize(): SidebarResize {
  let sidebarWidth = $state(loadSidebarWidth(window.innerWidth) ?? SIDEBAR_WIDTH_DEFAULT);
  let dragging = $state(false);
  let dragStartX = 0;
  let dragStartWidth = 0;

  function startResize(event: PointerEvent): void {
    if (event.button !== 0) return;
    event.preventDefault();
    dragging = true;
    dragStartX = event.clientX;
    dragStartWidth = sidebarWidth;
    document.body.classList.add('sidebar-resizing');
  }

  $effect(() => {
    if (!dragging) return;
    const move = (event: PointerEvent): void => {
      sidebarWidth = clampSidebarWidth(dragStartWidth + (event.clientX - dragStartX), window.innerWidth);
    };
    const stop = (): void => {
      dragging = false;
      document.body.classList.remove('sidebar-resizing');
      saveSidebarWidth(sidebarWidth);
    };
    document.addEventListener('pointermove', move);
    document.addEventListener('pointerup', stop);
    return () => {
      document.removeEventListener('pointermove', move);
      document.removeEventListener('pointerup', stop);
    };
  });

  /** A shrunken window must never leave a wider sidebar behind. */
  function reclamp(): void {
    sidebarWidth = clampSidebarWidth(sidebarWidth, window.innerWidth);
  }

  return {
    get width(): number {
      return sidebarWidth;
    },
    startResize,
    reclamp,
  };
}
