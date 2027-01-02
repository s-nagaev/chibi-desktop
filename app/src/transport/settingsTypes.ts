/**
 * Wire types of the settings surface: the app settings document, the
 * theme/dictation pickers' option sets and the effective backend binary
 * resolution.
 */

/** App-level settings (`AppSettings`, app_settings.rs). */
export interface AppSettings {
  theme: string;
  fontSize: number;
  fontFamily: string;
  backendBin?: string | null;
  /** Read-aloud on/off. The Rust store's serde defaults + normalize
   * guarantee every key of the document on load, so the mirror is strict. */
  ttsEnabled: boolean;
  /** Speech rate, clamped to [0.5, 2.0] on save. */
  ttsRate: number;
  /** System voice name; '' means the system default voice. */
  ttsVoice: string;
  /** Local dictation language hint; one of [`STT_LANGUAGES`] (`auto` or a
   * two-letter code the whisper task pins). */
  sttLanguage: string;
  /** On-device dictation model; one of [`STT_MODELS`]. */
  sttModel: string;
  window: WindowPrefs;
}

export interface WindowPrefs {
  width: number;
  height: number;
  maximized: boolean;
}

/** The sixteen themes of the app store (`THEMES` in app_settings.rs). */
export const THEMES = [
  'claude',
  'light',
  'tokyo-night',
  'github-dark',
  'dracula',
  'monokai',
  'catppuccin-mocha',
  'catppuccin-latte',
  'rose-pine',
  'rose-pine-dawn',
  'kanagawa',
  'nord',
  'gruvbox',
  'everforest',
  'vesper',
  'solarized-light',
] as const;
export type ThemeId = (typeof THEMES)[number];
export const DEFAULT_THEME: ThemeId = 'claude';

/** Dictation languages offered by the settings pickers (a subset of what
 * `voice_transcribe::whisper_language` accepts: `auto` plus two-letter codes). */
export const STT_LANGUAGES = ['auto', 'en', 'ru'] as const;
export type SttLanguage = (typeof STT_LANGUAGES)[number];

/** On-device dictation models (exactly the ids `voice_transcribe::parse_model`
 * accepts). */
export const STT_MODELS = ['tiny', 'base', 'small'] as const;
export type SttModel = (typeof STT_MODELS)[number];

/** Effective backend binary resolution (`get_backend_info`). */
export interface BackendInfo {
  envOverride?: string | null;
  persistedPath?: string | null;
  resolvedProgram?: string | null;
  /** `package_or_url` of the pipx venv, when pipx answered. */
  venvSpec?: string | null;
  /** `pypi`, `localPath`, `url` or `unknown` (no pipx answer). */
  venvSpecOrigin?: string | null;
  /** Version installed in the pipx venv (`package_version`). */
  venvSpecVersion?: string | null;
  /** `pipxVenv`, `appVenv`, `system` or `unknown`. */
  backendSource?: string | null;
  mock: boolean;
  protocolVersion?: number | null;
  serverVersion?: string | null;
}
