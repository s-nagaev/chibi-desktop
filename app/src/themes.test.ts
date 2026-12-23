import { describe, expect, it } from 'vitest';

import { THEMES } from './transport/types';
import themesCss from '../themes.css?raw';

/** The theme ids whose palette must render on a light background. */
const LIGHT_THEMES = ['light', 'catppuccin-latte', 'rose-pine-dawn', 'solarized-light'];

interface ThemeBlock {
  id: string;
  body: string;
}

/** Every `html[data-theme="<id>"] { ... }` block in the stylesheet. */
function blocks(): ThemeBlock[] {
  const found: ThemeBlock[] = [];
  const pattern = /html\[data-theme="([\w-]+)"\]\s*\{([^}]*)\}/g;
  for (const match of themesCss.matchAll(pattern)) {
    found.push({ id: match[1], body: match[2] });
  }
  return found;
}

/** The custom property names declared inside a block body. */
function tokenNames(body: string): string[] {
  return Array.from(body.matchAll(/(--[\w-]+)\s*:/g)).map((m) => m[1]);
}

describe('theme palettes', () => {
  const all = blocks();

  it('declares a palette block for every registered theme', () => {
    for (const theme of THEMES) {
      const found = all.filter((b) => b.id === theme);
      expect(found.length, `theme "${theme}" has exactly one palette block`).toBe(1);
    }
  });

  it('declares no duplicate theme ids', () => {
    const ids = all.map((b) => b.id);
    expect(new Set(ids).size, `palette ids are unique: ${ids.join(', ')}`).toBe(ids.length);
  });

  it('gives every palette the same token set as the default one', () => {
    const claude = all.find((b) => b.id === 'claude');
    expect(claude, 'the default theme has a palette block').toBeDefined();
    const reference = tokenNames(claude!.body).sort();
    expect(reference.length, 'the default palette declares every color token').toBe(44);

    for (const block of all) {
      const names = tokenNames(block.body).sort();
      expect(names, `theme "${block.id}" declares the same tokens`).toEqual(reference);
    }
  });

  it('marks every palette as dark or light', () => {
    for (const block of all) {
      const scheme = block.body.match(/color-scheme:\s*(dark|light)\s*;/);
      expect(scheme, `theme "${block.id}" declares a color-scheme`).not.toBeNull();
    }
  });

  it('renders the light themes on a light color scheme', () => {
    for (const id of LIGHT_THEMES) {
      const block = all.find((b) => b.id === id);
      expect(block, `theme "${id}" has a palette block`).toBeDefined();
      expect(block!.body, `theme "${id}" is a light palette`).toMatch(/color-scheme:\s*light\s*;/);
    }
  });
});
