/**
 * Selection capture for the message context menu and the action row: the
 * copy actions and the "Read aloud" item need the text the user highlighted,
 * but only when the highlight is real (not a collapsed caret) and sits inside
 * the bubble the action belongs to. Pure and framework-free so the tests can
 * drive it with plain DOM nodes and a structural selection stand-in; the real
 * `Selection` satisfies the interface as-is.
 */

/** The subset of the DOM `Selection` the helper reads. */
export interface SelectionLike {
  isCollapsed: boolean;
  rangeCount: number;
  getRangeAt(index: number): { commonAncestorContainer: Node };
  toString(): string;
}

/**
 * The raw selected text within `container`, or '' when there is nothing to
 * use: no selection, a collapsed caret, no ranges, a range reaching outside
 * the container, or only whitespace. Multi-range selections (rare, e.g.
 * Ctrl-drag) must stay fully inside the container. Line breaks and whitespace
 * runs are preserved exactly as selected, so the copy actions keep the
 * selection's own formatting.
 */
export function rawSelectedTextIn(
  selection: SelectionLike | null,
  container: Node | null,
): string {
  if (selection === null || container === null) return '';
  if (selection.isCollapsed || selection.rangeCount === 0) return '';
  for (let i = 0; i < selection.rangeCount; i++) {
    const ancestor = selection.getRangeAt(i).commonAncestorContainer;
    if (!container.contains(ancestor)) return '';
  }
  return selection.toString().trim();
}

/**
 * The selected text within `container` collapsed to one run of prose, for
 * speech: the raw selection with whitespace runs collapsed to single spaces
 * and trimmed, so a selection spanning element boundaries reads naturally.
 */
export function selectedTextIn(
  selection: SelectionLike | null,
  container: Node | null,
): string {
  return rawSelectedTextIn(selection, container).replace(/\s+/g, ' ').trim();
}
