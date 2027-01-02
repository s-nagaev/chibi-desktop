/**
 * Layout constants of the bottom docks, shared by the two dock components and
 * the tests that pin them against `app/styles.css`.
 */

/**
 * How many top-level rows a dock body shows at once: the body is exactly this
 * tall and the older rows are reached by scrolling, never by slicing the list
 * (the store is unlimited and the dock renders every row). The visible count
 * lives in CSS as `.dock-body { max-height: calc(var(--dock-row-h) * 5) }`;
 * that multiplier and this number must stay in sync (a test pins both).
 */
export const DOCK_VISIBLE_ROWS = 5;
