//! App-level settings store (design-doc section 6.1): the desktop app's own
//! preferences, kept in a small JSON file under the app data dir, never the
//! backend dotenv file, never `localStorage` (that was the mockup's stand-in).
//!
//! Owned keys per the design: theme (one of sixteen ids), font size (12–18 px),
//! font family, backend binary override path (the `CHIBI_BACKEND_BIN`
//! analog, losing to the env var), window preferences, read-aloud
//! (`tts_enabled` / `tts_rate` / `tts_voice`) and local dictation
//! (`stt_language` / `stt_model`, consumed by the on-device whisper
//! task). Values are validated
//! and normalized on save so the file can never hold an out-of-range
//! preference; writes are atomic (temp + rename, same discipline as
//! `backend_store.rs`).

use std::io;
use std::path::{Path, PathBuf};

use crate::voice_transcribe;

/// The sixteen shipped theme ids (mockup `themes.css`; the frontend pickers are
/// generated from the same set).
pub const THEMES: [&str; 16] = [
    "claude",
    "light",
    "tokyo-night",
    "github-dark",
    "dracula",
    "monokai",
    "catppuccin-mocha",
    "catppuccin-latte",
    "rose-pine",
    "rose-pine-dawn",
    "kanagawa",
    "nord",
    "gruvbox",
    "everforest",
    "vesper",
    "solarized-light",
];

const DEFAULT_THEME: &str = "claude";
const DEFAULT_FONT_SIZE: u8 = 14;
const MIN_FONT_SIZE: u8 = 12;
const MAX_FONT_SIZE: u8 = 18;
const DEFAULT_FONT_FAMILY: &str = "system";
const DEFAULT_TTS_RATE: f32 = 1.0;
const MIN_TTS_RATE: f32 = 0.5;
const MAX_TTS_RATE: f32 = 2.0;

/// File name inside the app data dir.
const FILE_NAME: &str = "app-settings.json";

/// The app's window preferences (restored on launch).
#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct WindowPrefs {
    pub width: u32,
    pub height: u32,
    pub maximized: bool,
}

impl Default for WindowPrefs {
    fn default() -> Self {
        Self {
            width: 1280,
            height: 800,
            maximized: false,
        }
    }
}

/// The whole app-level settings document.
#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AppSettings {
    /// One of [`THEMES`]; anything else normalizes to the default.
    pub theme: String,
    /// 12–18 px, clamped on save.
    pub font_size: u8,
    /// Display font family id; free-form.
    pub font_family: String,
    /// Optional backend binary override path. The `CHIBI_BACKEND_BIN` env
    /// var always wins over this value (§5.2 resolution order).
    pub backend_bin: Option<String>,
    /// Read-aloud (Web Speech API) on/off; the message action row hides the
    /// speaker button when false.
    pub tts_enabled: bool,
    /// Speech rate in utterance units; clamped to [0.5, 2.0] on save.
    pub tts_rate: f32,
    /// System voice name (`SpeechSynthesisVoice.name`); empty = system
    /// default (the utterance's `voice` stays unset).
    pub tts_voice: String,
    /// Local dictation whisper model id (voice_transcribe.rs): `tiny`,
    /// `base` or `small`; anything else normalizes to the default.
    pub stt_model: String,
    /// Local dictation language: `auto` (whisper detects) or a two-letter
    /// language code (`en`, `ru`, ...); anything else normalizes to `auto`.
    pub stt_language: String,
    pub window: WindowPrefs,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            theme: DEFAULT_THEME.to_owned(),
            font_size: DEFAULT_FONT_SIZE,
            font_family: DEFAULT_FONT_FAMILY.to_owned(),
            backend_bin: None,
            tts_enabled: true,
            tts_rate: DEFAULT_TTS_RATE,
            tts_voice: String::new(),
            stt_model: voice_transcribe::DEFAULT_MODEL.to_owned(),
            stt_language: voice_transcribe::DEFAULT_LANGUAGE.to_owned(),
            window: WindowPrefs::default(),
        }
    }
}

/// Store path under an explicit data dir.
pub fn settings_path(data_dir: &Path) -> PathBuf {
    data_dir.join(FILE_NAME)
}

/// Clamp/validate a settings document. Out-of-range values are pulled to
/// the nearest legal value rather than rejected: a corrupted or stale file
/// must never block app startup.
pub fn normalize(settings: &AppSettings) -> AppSettings {
    let theme = if THEMES.contains(&settings.theme.as_str()) {
        settings.theme.clone()
    } else {
        DEFAULT_THEME.to_owned()
    };
    let font_size = settings.font_size.clamp(MIN_FONT_SIZE, MAX_FONT_SIZE);
    let font_family = if settings.font_family.trim().is_empty() {
        DEFAULT_FONT_FAMILY.to_owned()
    } else {
        settings.font_family.clone()
    };
    let backend_bin = settings
        .backend_bin
        .as_ref()
        .map(|p| p.trim().to_owned())
        .filter(|p| !p.is_empty());
    let tts_rate = settings.tts_rate.clamp(MIN_TTS_RATE, MAX_TTS_RATE);
    let tts_voice = settings.tts_voice.trim().to_owned();
    let stt_model = voice_transcribe::parse_model(&settings.stt_model)
        .map(|spec| spec.id.to_owned())
        .unwrap_or(voice_transcribe::DEFAULT_MODEL.to_owned());
    let stt_language = voice_transcribe::whisper_language(&settings.stt_language)
        .unwrap_or(voice_transcribe::DEFAULT_LANGUAGE.to_owned());
    let window = WindowPrefs {
        width: settings.window.width.clamp(400, 4000),
        height: settings.window.height.clamp(300, 4000),
        maximized: settings.window.maximized,
    };
    AppSettings {
        theme,
        font_size,
        font_family,
        backend_bin,
        tts_enabled: settings.tts_enabled,
        tts_rate,
        tts_voice,
        stt_model,
        stt_language,
        window,
    }
}

/// Load the settings document. Missing file, unreadable file and corrupt
/// JSON all degrade to defaults (the file is rewritten on the next save).
pub fn load(data_dir: &Path) -> AppSettings {
    let Ok(text) = std::fs::read_to_string(settings_path(data_dir)) else {
        return AppSettings::default();
    };
    match serde_json::from_str::<AppSettings>(&text) {
        Ok(parsed) => normalize(&parsed),
        Err(_) => AppSettings::default(),
    }
}

/// Normalize, then persist atomically (temp file + rename in the same
/// directory). Returns the stored (normalized) document.
pub fn save(data_dir: &Path, settings: &AppSettings) -> io::Result<AppSettings> {
    let normalized = normalize(settings);
    std::fs::create_dir_all(data_dir)?;
    let target = settings_path(data_dir);
    let tmp = data_dir.join(format!("{FILE_NAME}.tmp"));
    let body =
        serde_json::to_string_pretty(&normalized).map_err(|e| io::Error::other(e.to_string()))?;
    std::fs::write(&tmp, body)?;
    std::fs::rename(&tmp, &target)?;
    Ok(normalized)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "chibi-desktop-app-settings-{tag}-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn missing_file_loads_defaults() {
        let dir = temp_dir("defaults");
        assert_eq!(load(&dir), AppSettings::default());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn round_trip_persists_every_field() {
        let dir = temp_dir("roundtrip");
        let settings = AppSettings {
            theme: "tokyo-night".to_owned(),
            font_size: 16,
            font_family: "Fira Code".to_owned(),
            backend_bin: Some("/opt/chibi/chibi".to_owned()),
            tts_enabled: true,
            tts_rate: 1.5,
            tts_voice: "Samantha".to_owned(),
            stt_model: "tiny".to_owned(),
            stt_language: "ru".to_owned(),
            window: WindowPrefs {
                width: 1600,
                height: 1000,
                maximized: true,
            },
        };
        let stored = save(&dir, &settings).unwrap();
        assert_eq!(stored, settings, "legal values pass through untouched");
        assert_eq!(load(&dir), settings, "saved document loads back equal");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn out_of_range_values_normalize_on_save() {
        let dir = temp_dir("normalize");
        let clamped_low = save(
            &dir,
            &AppSettings {
                font_size: 5,
                ..AppSettings::default()
            },
        )
        .unwrap();
        assert_eq!(clamped_low.font_size, MIN_FONT_SIZE);
        let clamped_high = save(
            &dir,
            &AppSettings {
                font_size: 99,
                ..AppSettings::default()
            },
        )
        .unwrap();
        assert_eq!(clamped_high.font_size, MAX_FONT_SIZE);
        let unknown_theme = save(
            &dir,
            &AppSettings {
                theme: "midnight".to_owned(),
                ..AppSettings::default()
            },
        )
        .unwrap();
        assert_eq!(unknown_theme.theme, DEFAULT_THEME);
        let empty_bin = save(
            &dir,
            &AppSettings {
                backend_bin: Some("   ".to_owned()),
                ..AppSettings::default()
            },
        )
        .unwrap();
        assert_eq!(empty_bin.backend_bin, None);
        let clamped_rate = save(
            &dir,
            &AppSettings {
                tts_rate: 9.0,
                ..AppSettings::default()
            },
        )
        .unwrap();
        assert_eq!(clamped_rate.tts_rate, MAX_TTS_RATE);
        let untrimmed_voice = save(
            &dir,
            &AppSettings {
                tts_voice: "  Samantha  ".to_owned(),
                ..AppSettings::default()
            },
        )
        .unwrap();
        assert_eq!(untrimmed_voice.tts_voice, "Samantha");
        let unknown_stt_language = save(
            &dir,
            &AppSettings {
                stt_language: "eng".to_owned(),
                ..AppSettings::default()
            },
        )
        .unwrap();
        assert_eq!(
            unknown_stt_language.stt_language,
            voice_transcribe::DEFAULT_LANGUAGE,
            "unparseable language falls back to auto"
        );
        let unknown_stt_model = save(
            &dir,
            &AppSettings {
                stt_model: "large".to_owned(),
                ..AppSettings::default()
            },
        )
        .unwrap();
        assert_eq!(unknown_stt_model.stt_model, voice_transcribe::DEFAULT_MODEL);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// A document saved before the dictation keys existed must load with the
    /// serde container defaults (missing field, not empty string).
    #[test]
    fn legacy_document_gets_stt_defaults() {
        let dir = temp_dir("legacy-stt");
        std::fs::write(
            settings_path(&dir),
            r#"{"theme":"claude","fontSize":14,"fontFamily":"system","ttsEnabled":true,"ttsRate":1.0,"ttsVoice":"","window":{"width":1280,"height":800,"maximized":false}}"#,
        )
        .unwrap();
        let loaded = load(&dir);
        assert_eq!(loaded.stt_language, voice_transcribe::DEFAULT_LANGUAGE);
        assert_eq!(loaded.stt_model, voice_transcribe::DEFAULT_MODEL);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn stt_settings_normalize_to_known_model_and_language() {
        let dir = temp_dir("stt");
        let stored = save(
            &dir,
            &AppSettings {
                stt_model: "LARGE".to_owned(),
                stt_language: "RU".to_owned(),
                ..AppSettings::default()
            },
        )
        .unwrap();
        assert_eq!(
            stored.stt_model, "base",
            "unknown model falls back to default"
        );
        assert_eq!(stored.stt_language, "ru", "two-letter codes are pinned");
        let auto = save(
            &dir,
            &AppSettings {
                stt_model: "tiny".to_owned(),
                stt_language: "english".to_owned(),
                ..AppSettings::default()
            },
        )
        .unwrap();
        assert_eq!(auto.stt_model, "tiny");
        assert_eq!(
            auto.stt_language, "auto",
            "unparseable language falls back to auto"
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn corrupt_file_degrades_to_defaults() {
        let dir = temp_dir("corrupt");
        std::fs::write(settings_path(&dir), "not json at all").unwrap();
        assert_eq!(load(&dir), AppSettings::default());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// Atomic-write discipline: no temp residue after a save, and an
    /// overwrite of an existing document replaces it whole.
    #[test]
    fn save_leaves_no_temp_residue_and_overwrites_atomically() {
        let dir = temp_dir("atomic");
        save(&dir, &AppSettings::default()).unwrap();
        save(
            &dir,
            &AppSettings {
                theme: "dracula".to_owned(),
                ..AppSettings::default()
            },
        )
        .unwrap();
        assert!(
            !dir.join(format!("{FILE_NAME}.tmp")).exists(),
            "no tmp file"
        );
        let reloaded = load(&dir);
        assert_eq!(reloaded.theme, "dracula");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn theme_ids_are_the_sixteen_shipped_themes() {
        assert_eq!(THEMES.len(), 16);
        assert!(THEMES.contains(&DEFAULT_THEME));
        let mut unique = THEMES.to_vec();
        unique.sort_unstable();
        unique.dedup();
        assert_eq!(unique.len(), THEMES.len(), "theme ids are unique");
    }

    /// A theme id from the community set normalizes and persists unchanged.
    #[test]
    fn community_theme_id_normalizes_and_persists() {
        let dir = temp_dir("community-theme");
        let stored = save(
            &dir,
            &AppSettings {
                theme: "catppuccin-mocha".to_owned(),
                ..AppSettings::default()
            },
        )
        .unwrap();
        assert_eq!(stored.theme, "catppuccin-mocha");
        assert_eq!(load(&dir).theme, "catppuccin-mocha");
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
