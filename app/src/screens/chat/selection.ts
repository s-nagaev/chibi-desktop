/**
 * Selection capture for the context-menu "Read aloud" (plan task 3): the
 * right-click handler needs the text the user highlighted, but only when the
 * highlight is real (not a collapsed caret) and sits inside the bubble the
 * menu was opened on. Pure and framework-free so the tests can drive it with
 * plain DOM nodes and a structural selection stand-in; the real `Selection`
 * satisfies the interface as-is.
 */

/** The subset of the DOM `Selection` the helper reads. */
export interface SelectionLike {
  isCollapsed: boolean;
  rangeCount: number;
  getRangeAt(index: number): { commonAncestorContainer: Node };
  toString(): string;
}

/**
 * The selected text within `container`, or '' when there is nothing to read:
 * no selection, a collapsed caret, no ranges, a range reaching outside the
 * container, or only whitespace. Multi-range selections (rare, e.g.
 * Ctrl-drag) must stay fully inside the container. Whitespace is collapsed
 * so a selection spanning element boundaries reads as one run of prose.
 */
export function selectedTextIn(
  selection: SelectionLike | null,
  container: Node | null,
): string {
  if (selection === null || container === null) return '';
  if (selection.isCollapsed || selection.rangeCount === 0) return '';
  for (let i = 0; i < selection.rangeCount; i++) {
    const ancestor = selection.getRangeAt(i).commonAncestorContainer;
    if (!container.contains(ancestor)) return '';
  }
  return selection.toString().replace(/\s+/g, ' ').trim();
}
