/**
 * Sidebar width state for the resizable left pane: the default matches the
 * `--sidebar-w` custom property in `styles.css`, the floor keeps the sidebar
 * from collapsing and the ceiling is the hard one-third-of-the-window cap.
 * The chosen width persists in localStorage (`chibi-sidebar-width`), the same
 * frontend-only mirror pattern the theme (`chibi-theme`) and the onboarding
 * model (`chibi-onboard-model`) already use for UI prefs `AppSettings` does
 * not carry.
 */

export const SIDEBAR_WIDTH_DEFAULT = 268;
export const SIDEBAR_WIDTH_MIN = SIDEBAR_WIDTH_DEFAULT;
/** The sidebar never takes more than this share of the window width. */
export const SIDEBAR_WIDTH_MAX_SHARE = 3;
export const SIDEBAR_WIDTH_STORAGE_KEY = 'chibi-sidebar-width';

/**
 * Clamp a width into the allowed range. The one-third cap is applied last, so
 * it stays hard even on a window narrow enough that the cap dips under the
 * floor (a collapsed-looking sidebar beats one that eats two thirds of the
 * window).
 */
export function clampSidebarWidth(width: number, windowWidth: number): number {
  if (!Number.isFinite(width)) return SIDEBAR_WIDTH_DEFAULT;
  const capped = Math.min(Math.max(width, SIDEBAR_WIDTH_MIN), windowWidth / SIDEBAR_WIDTH_MAX_SHARE);
  return Math.floor(capped);
}

/** Read the persisted width, clamped against the current window; null when absent or invalid. */
export function loadSidebarWidth(windowWidth: number): number | null {
  try {
    const raw = localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY);
    if (raw === null) return null;
    const parsed = Number.parseInt(raw, 10);
    if (Number.isNaN(parsed)) return null;
    return clampSidebarWidth(parsed, windowWidth);
  } catch {
    return null;
  }
}

/** Persist the width; private mode (or a blocked store) degrades to session-only. */
export function saveSidebarWidth(width: number): void {
  try {
    localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(clampSidebarWidth(width, window.innerWidth)));
  } catch {
    // Persistence unavailable: the width still applies for this session.
  }
}
