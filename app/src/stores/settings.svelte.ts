/**
 * App-level settings access (design-doc §6.1): theme, font size, font family,
 * backend binary override, window prefs. Read once at startup via
 * `get_app_settings` (persisted by the Rust store from task 4), written back
 * with `set_app_settings` and re-applied on the spot.
 */
import { applyTheme, cacheTheme } from '../lib/theme';
import { transport } from '../transport';
import type { AppSettings } from '../transport/types';
import { DEFAULT_THEME, THEMES } from '../transport/types';

export const FONT_SIZE_MIN = 12;
export const FONT_SIZE_MAX = 18;
export { THEMES, DEFAULT_THEME };

const DEFAULT_SETTINGS: AppSettings = {
  theme: DEFAULT_THEME,
  fontSize: 14,
  fontFamily: 'system',
  backendBin: null,
  ttsEnabled: true,
  ttsRate: 1.0,
  ttsVoice: '',
  sttLanguage: 'auto',
  sttModel: 'base',
  window: { width: 1280, height: 800, maximized: false },
};

class SettingsStore {
  settings = $state<AppSettings | null>(null);
  private started = false;

  /** Read the authoritative settings and apply the theme they carry. */
  async init(): Promise<void> {
    if (this.started) return;
    this.started = true;
    let loaded: AppSettings;
    try {
      loaded = await transport.invoke('get_app_settings');
    } catch {
      loaded = DEFAULT_SETTINGS;
    }
    this.settings = loaded;
    this.apply(loaded);
  }

  /** Persist new settings, adopt the normalized document and re-apply the theme. */
  async save(next: AppSettings): Promise<AppSettings> {
    const stored = await transport.invoke('set_app_settings', { settings: next });
    this.settings = stored;
    this.apply(stored);
    return stored;
  }

  private apply(settings: AppSettings): void {
    const theme = applyTheme(settings.theme);
    // Mirror for the pre-paint script in index.html (§6.1 replaces the
    // mockup's localStorage key with the settings commands; the mirror only
    // keeps the pre-paint guess honest between writes).
    cacheTheme(theme);
    document.documentElement.style.setProperty('--chibi-font-size', `${settings.fontSize}px`);
  }
}

export const appSettings = new SettingsStore();
