import { describe, expect, it } from 'vitest';

import { selectedTextIn, selectedRawTextIn, type SelectionLike } from './selection';

/** Minimal DOM scaffold: a bubble with two paragraphs of prose. */
function makeBubble(): { bubble: HTMLDivElement; p1: HTMLElement; p2: HTMLElement } {
  const bubble = document.createElement('div');
  const p1 = document.createElement('p');
  p1.textContent = 'First paragraph of the answer.';
  const p2 = document.createElement('p');
  p2.textContent = 'Second paragraph continues here.';
  bubble.append(p1, p2);
  return { bubble, p1, p2 };
}

/** Selection stand-in over prepared ranges (the real `Selection` subset). */
function fakeSelection(ranges: Range[]): SelectionLike {
  return {
    isCollapsed: ranges.length === 0 || ranges.every((r) => r.collapsed),
    rangeCount: ranges.length,
    getRangeAt: (index: number) => ranges[index]!,
    toString: () => ranges.map((r) => r.toString()).join(' '),
  };
}

function rangeOver(node: Node): Range {
  const range = document.createRange();
  range.selectNodeContents(node);
  return range;
}

describe('selectedTextIn (context-menu read-aloud capture)', () => {
  it('returns the selected text when the range sits inside the container', () => {
    const { bubble, p1 } = makeBubble();
    const text = selectedTextIn(fakeSelection([rangeOver(p1)]), bubble);
    expect(text).toBe('First paragraph of the answer.');
  });

  it('collapses runs of whitespace inside the captured text', () => {
    const { bubble, p1 } = makeBubble();
    p1.textContent = 'Runs   of   spaces collapse to one.';
    const text = selectedTextIn(fakeSelection([rangeOver(p1)]), bubble);
    expect(text).toBe('Runs of spaces collapse to one.');
  });

  it('returns empty for a collapsed caret selection', () => {
    const { bubble, p1 } = makeBubble();
    const range = document.createRange();
    range.setStart(p1.firstChild!, 0);
    range.collapse(true);
    const selection = fakeSelection([range]);
    expect(selection.isCollapsed).toBe(true);
    expect(selectedTextIn(selection, bubble)).toBe('');
  });

  it('returns empty when no range exists', () => {
    const { bubble } = makeBubble();
    expect(selectedTextIn(fakeSelection([]), bubble)).toBe('');
  });

  it('returns empty when a range reaches outside the container', () => {
    const { bubble, p1, p2 } = makeBubble();
    const outside = document.createElement('p');
    outside.textContent = 'Composer text outside the bubble.';
    document.body.append(bubble, outside);
    const range = document.createRange();
    range.setStart(p1.firstChild!, 0);
    range.setEnd(outside.firstChild!, 7);
    expect(selectedTextIn(fakeSelection([range]), bubble)).toBe('');
    expect(selectedTextIn(fakeSelection([rangeOver(p1), rangeOver(p2)]), bubble)).not.toBe('');
  });

  it('returns empty for null selection or null container', () => {
    const { bubble } = makeBubble();
    expect(selectedTextIn(null, bubble)).toBe('');
    expect(selectedTextIn(fakeSelection([rangeOver(bubble)]), null)).toBe('');
  });
});

describe('selectedRawTextIn (copy actions capture)', () => {
  it('returns the selected text with its own line structure intact', () => {
    const { bubble, p1 } = makeBubble();
    p1.textContent = 'First line of the fragment.\nSecond line follows.';
    const text = selectedRawTextIn(fakeSelection([rangeOver(p1)]), bubble);
    expect(text).toBe('First line of the fragment.\nSecond line follows.');
    // The collapsed capture the read-aloud path uses flattens the break.
    expect(selectedTextIn(fakeSelection([rangeOver(p1)]), bubble)).toBe(
      'First line of the fragment. Second line follows.',
    );
  });

  it('trims only the outer whitespace, keeping interior runs as-is', () => {
    const { bubble, p1 } = makeBubble();
    p1.textContent = '\n  kept   spaces and\n\nbreaks  \n';
    expect(selectedRawTextIn(fakeSelection([rangeOver(p1)]), bubble)).toBe(
      'kept   spaces and\n\nbreaks',
    );
  });

  it('returns empty under the same empty conditions as the collapsed capture', () => {
    const { bubble, p1 } = makeBubble();
    const range = document.createRange();
    range.setStart(p1.firstChild!, 0);
    range.collapse(true);
    expect(selectedRawTextIn(fakeSelection([range]), bubble)).toBe('');
    expect(selectedRawTextIn(fakeSelection([]), bubble)).toBe('');
    expect(selectedRawTextIn(null, bubble)).toBe('');
    expect(selectedRawTextIn(fakeSelection([rangeOver(bubble)]), null)).toBe('');

    const outside = document.createElement('p');
    outside.textContent = 'Composer text outside the bubble.';
    document.body.append(bubble, outside);
    const crossing = document.createRange();
    crossing.setStart(p1.firstChild!, 0);
    crossing.setEnd(outside.firstChild!, 7);
    expect(selectedRawTextIn(fakeSelection([crossing]), bubble)).toBe('');
  });
});
