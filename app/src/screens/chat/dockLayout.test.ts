import { describe, expect, it } from 'vitest';

import globalStyles from '../../../styles.css?raw';
import subagentsDock from './SubagentsDock.svelte?raw';
import toolCallsDock from './ToolCallsDock.svelte?raw';
import { DOCK_VISIBLE_ROWS } from './dockLayout';

/**
 * The dock viewport contract: jsdom applies no stylesheet, so the row height
 * and the visible-row count are pinned against the style source, the way
 * `layoutContainment.test.ts` pins the scroll containment. The number of rows
 * a dock shows at once lives on both sides (the CSS multiplier and
 * `DOCK_VISIBLE_ROWS`), so one test guards them against drifting apart.
 */

/** Body of the first rule for `selector` in `css`. */
function rule(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`));
  if (!match) throw new Error(`No rule found for selector "${selector}"`);
  return match[1];
}

/** One CSS declaration's value, or null when the rule does not declare it. */
function declaration(css: string, name: string): string | null {
  const match = css.match(new RegExp(`${name}\\s*:\\s*([^;]+);`));
  return match ? match[1] : null;
}

describe('dock layout', () => {
  it('shows five rows at a time', () => {
    expect(DOCK_VISIBLE_ROWS).toBe(5);
  });

  it('pins the dock body viewport to DOCK_VISIBLE_ROWS row heights', () => {
    const maxHeight = declaration(rule(globalStyles, '.dock-body'), 'max-height');
    expect(maxHeight).toBe('calc(var(--dock-row-h) * 5)');

    const multiplier = maxHeight?.match(/\*\s*(\d+)\s*\)/);
    expect(multiplier).not.toBeNull();
    expect(Number(multiplier?.[1])).toBe(DOCK_VISIBLE_ROWS);

    const dockBody = rule(globalStyles, '.dock-body');
    expect(dockBody).toMatch(/overflow-y:\s*auto/);
    expect(dockBody).toMatch(/overscroll-behavior:\s*contain/);
  });

  it('derives one row height from the type token, the pill and the row padding', () => {
    const rowHeight = declaration(globalStyles, '--dock-row-h');
    expect(rowHeight).toMatch(/^calc\(/);
    // The row is the fs-xs line box plus the row padding and border: no
    // hardcoded colour and no font size of its own.
    expect(rowHeight).toMatch(/var\(--fs-xs\)/);
    expect(rowHeight).toMatch(/14px/);
    expect(rowHeight).toMatch(/1px/);

    // The top-level rows are pinned to that height so the five-row viewport
    // is exactly five rows; nested calls are part of their group instead.
    expect(rule(globalStyles, '.trow')).toMatch(/min-height:\s*var\(--dock-row-h\)/);
    expect(rule(globalStyles, '.srow')).toMatch(/min-height:\s*var\(--dock-row-h\)/);
    expect(rule(globalStyles, '.nested .trow')).toMatch(/min-height:\s*0/);
  });

  it('keeps the CSS row count and DOCK_VISIBLE_ROWS in sync by comment and by use', () => {
    // Both sides point at each other so an edit to one finds the other.
    expect(globalStyles).toContain('DOCK_VISIBLE_ROWS');
    // Both docks carry the constant: the layout number is theirs, not CSS-only.
    expect(toolCallsDock).toContain('data-visible-rows={DOCK_VISIBLE_ROWS}');
    expect(subagentsDock).toContain('data-visible-rows={DOCK_VISIBLE_ROWS}');
  });
});
