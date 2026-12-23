/**
 * Selection capture for the context menu: the "Read aloud" item needs the
 * highlighted text collapsed to one prose run, the copy actions need the
 * same highlight with its own line structure intact. Pure and
 * framework-free so the tests can drive them with plain DOM nodes and a
 * structural selection stand-in; the real `Selection` satisfies the
 * interface as-is.
 */

/** The subset of the DOM `Selection` the helpers read. */
export interface SelectionLike {
  isCollapsed: boolean;
  rangeCount: number;
  getRangeAt(index: number): { commonAncestorContainer: Node };
  toString(): string;
}

/** True when the selection is a real highlight fully inside `container`. */
function selectionInside(selection: SelectionLike, container: Node): boolean {
  if (selection.isCollapsed || selection.rangeCount === 0) return false;
  for (let i = 0; i < selection.rangeCount; i++) {
    const ancestor = selection.getRangeAt(i).commonAncestorContainer;
    if (!container.contains(ancestor)) return false;
  }
  return true;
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
  if (!selectionInside(selection, container)) return '';
  return selection.toString().replace(/\s+/g, ' ').trim();
}

/**
 * The raw selected text within `container`, or '' under the same empty
 * conditions as `selectedTextIn`. Unlike the collapsed capture, the text
 * keeps its own line structure, so copying a multiline highlight preserves
 * the breaks the user saw instead of flattening them to spaces.
 */
export function selectedRawTextIn(
  selection: SelectionLike | null,
  container: Node | null,
): string {
  if (selection === null || container === null) return '';
  if (!selectionInside(selection, container)) return '';
  return selection.toString().trim();
}
