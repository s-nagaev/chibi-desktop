/**
 * Theme application on the `data-theme` attribute (design/ui-mockup/themes.css
 * is lifted verbatim into `app/themes.css`). The pre-paint script in
 * `index.html` mirrors this logic inline (it cannot wait for module scripts
 * or async IPC), using the `chibi-theme` localStorage entry that
 * `saveSettings` keeps in sync on every authoritative settings write.
 */
import { DEFAULT_THEME, THEMES, type ThemeId } from '../transport/types';

export const THEME_STORAGE_KEY = 'chibi-theme';

export function isTheme(value: string | null | undefined): value is ThemeId {
  return (THEMES as readonly string[]).includes(value ?? '');
}

/** Apply a theme id to the document root; unknown ids fall back to default. */
export function applyTheme(theme: string | null | undefined): ThemeId {
  const id: ThemeId = isTheme(theme) ? theme : DEFAULT_THEME;
  document.documentElement.setAttribute('data-theme', id);
  return id;
}

/** Best-effort pre-paint read: the last theme the app settings mirror knew. */
export function cachedTheme(): string | null {
  try {
    return localStorage.getItem(THEME_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function cacheTheme(theme: string): void {
  try {
    localStorage.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // Private mode: persistence degrades, application still works.
  }
}
