//! Voice commands: microphone capture spikes and the local whisper
//! transcription chain (STT).

use std::path::{Path, PathBuf};
use std::time::Instant;

use serde::Serialize;
use tauri::State;

use crate::app_settings;
use crate::voice_transcribe;

use super::{AppState, CmdError, codes};

// ---------------------------------------------------------------------------
// Microphone capture (STT chain task 5 spike: prove the capture path; the
// whisper integration builds on these commands in task 6)
// ---------------------------------------------------------------------------

/// `voice_start_capture` answer: the live session id and the temp WAV it is
/// writing (16 kHz mono i16 under the app data dir).
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureStartWire {
    pub session_id: String,
    pub path: String,
}

/// `voice_stop_capture` answer: the finalized file and what it holds.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureStopWire {
    pub session_id: String,
    pub path: String,
    pub duration_seconds: f64,
    pub sample_count: u64,
}

/// Open the default input device and start recording into a temp WAV. The
/// first invocation triggers the macOS TCC microphone prompt (a click, never
/// app startup); a denial is a typed `permission_denied`/`capture_failed`
/// error, not a panic.
#[tauri::command]
pub fn voice_start_capture(state: State<'_, AppState>) -> Result<CaptureStartWire, CmdError> {
    let start = state
        .voice
        .start(state.data_dir.join("voice-captures"))
        .map_err(CmdError::from)?;
    Ok(CaptureStartWire {
        session_id: start.session_id,
        path: start.path.display().to_string(),
    })
}

/// Stop the live session, finalize the WAV and report path + duration.
#[tauri::command]
pub fn voice_stop_capture(state: State<'_, AppState>) -> Result<CaptureStopWire, CmdError> {
    let stop = state.voice.stop().map_err(CmdError::from)?;
    Ok(CaptureStopWire {
        session_id: stop.session_id,
        path: stop.path.display().to_string(),
        duration_seconds: stop.duration_seconds,
        sample_count: stop.sample_count,
    })
}

// ---------------------------------------------------------------------------
// Local transcription (STT chain task 6): whisper backend for composer
// dictation. Models live under ~/chibi-bot/data/models/ (voice_transcribe.rs);
// `voice_transcribe` blocks a worker thread, never the webview.
// ---------------------------------------------------------------------------

/// `voice_transcribe` answer: the dictation text, the language whisper used
/// (detected under `auto`), the transcription wall time and the audio length.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscribeWire {
    pub text: String,
    pub language_detected: Option<String>,
    pub duration_ms: u64,
    pub audio_seconds: f64,
    pub model: String,
}

/// One row of `voice_model_status`: where a model would live and whether a
/// usable copy is on disk.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelStatusWire {
    pub id: String,
    pub path: String,
    pub present: bool,
    pub size: u64,
    pub expected_bytes: u64,
}

/// `voice_download_model` answer: the download was accepted and runs in the
/// background; progress arrives as `voice://stt-model-download` events.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadStartWire {
    pub model: String,
    pub expected_bytes: u64,
}

/// Most recent capture WAV under the app data dir, or `None` when no capture
/// session ever produced one (the `voice_transcribe` default target).
fn latest_capture(data_dir: &Path) -> Option<PathBuf> {
    let dir = data_dir.join("voice-captures");
    std::fs::read_dir(&dir)
        .ok()?
        .filter_map(|entry| entry.ok())
        .filter(|entry| {
            entry
                .path()
                .extension()
                .is_some_and(|ext| ext.eq_ignore_ascii_case("wav"))
        })
        .filter_map(|entry| {
            let modified = entry.metadata().ok()?.modified().ok()?;
            Some((modified, entry.path()))
        })
        .max_by(|(a, _), (b, _)| a.cmp(b))
        .map(|(_, path)| path)
}

/// The synchronous core of `voice_transcribe`: settings → model spec →
/// (downloaded) model file → decode → whisper. Everything blocking lives
/// here so the command can run it on a worker thread.
fn run_transcription(
    data_dir: &Path,
    cache: &voice_transcribe::ModelCache,
    path: Option<&str>,
) -> Result<TranscribeWire, CmdError> {
    let settings = app_settings::load(data_dir);
    let spec = voice_transcribe::parse_model(&settings.stt_model).unwrap_or_else(|| {
        voice_transcribe::parse_model(voice_transcribe::DEFAULT_MODEL)
            .expect("default model is in the table")
    });
    let dir = voice_transcribe::resolve_models_dir();
    let model_file = voice_transcribe::ensure_model(&dir, spec)?;
    let wav = match path {
        Some(path) => PathBuf::from(path),
        None => latest_capture(data_dir).ok_or_else(|| {
            CmdError::new("capture_not_found", "no microphone capture produced a file")
        })?,
    };
    let decoded = voice_transcribe::decode_capture(&wav)?;
    let context = cache.context_for(spec, &model_file)?;
    let pinned = voice_transcribe::whisper_language(&settings.stt_language);
    let result =
        voice_transcribe::transcribe_samples(&context, &decoded.samples, pinned.as_deref())?;
    Ok(TranscribeWire {
        text: result.text,
        language_detected: result.language_detected,
        duration_ms: result.duration_ms,
        audio_seconds: decoded.duration_seconds,
        model: spec.id.to_owned(),
    })
}

/// Transcribe a capture WAV (explicit `path`, or the most recent one a
/// capture session produced) with the configured `stt_model`/`stt_language`
/// settings. Missing model → `model_missing` (offer the download);
/// everything else is a typed error, never a panic.
#[tauri::command]
pub async fn voice_transcribe(
    state: State<'_, AppState>,
    path: Option<String>,
) -> Result<TranscribeWire, CmdError> {
    let data_dir = state.data_dir.clone();
    let cache = std::sync::Arc::clone(&state.whisper);
    tauri::async_runtime::spawn_blocking(move || {
        run_transcription(&data_dir, &cache, path.as_deref())
    })
    .await
    .map_err(|err| CmdError::new(codes::FAILED, format!("transcription task failed: {err}")))?
}

/// Which models exist on disk and where (`voice_model_status`): the UI's
/// download affordance reads this before offering `voice_download_model`.
#[tauri::command]
pub fn voice_model_status() -> Vec<ModelStatusWire> {
    let dir = voice_transcribe::resolve_models_dir();
    voice_transcribe::MODELS
        .iter()
        .map(|spec| {
            let path = voice_transcribe::model_path(&dir, spec);
            let size = std::fs::metadata(&path).map(|meta| meta.len()).unwrap_or(0);
            ModelStatusWire {
                id: spec.id.to_owned(),
                path: path.display().to_string(),
                present: size >= spec.min_bytes,
                size,
                expected_bytes: spec.bytes,
            }
        })
        .collect()
}

/// Start downloading a model (`model` param, else the `stt_model` setting,
/// else the default) in a background thread. Progress streams as
/// `voice://stt-model-download` events (`progress` → `done`/`error`); one
/// download at a time (`download_active` otherwise). The resumed download
/// continues an interrupted attempt from its `.part` file.
#[tauri::command]
pub fn voice_download_model(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    model: Option<String>,
) -> Result<DownloadStartWire, CmdError> {
    let settings_model = app_settings::load(&state.data_dir).stt_model;
    let requested = model
        .as_deref()
        .map(str::to_owned)
        .unwrap_or(settings_model);
    let spec = voice_transcribe::parse_model(&requested).ok_or_else(|| {
        CmdError::new(
            codes::INVALID_VALUE,
            format!("unknown stt model: {requested}"),
        )
    })?;
    // The guard lives inside the spawned thread: the slot frees on
    // completion, failure or panic alike.
    let guard = state.whisper.claim_download()?;
    let dir = voice_transcribe::resolve_models_dir();
    let app = std::sync::Arc::new(app);
    let model_id = spec.id.to_owned();
    let expected_bytes = spec.bytes;
    std::thread::Builder::new()
        .name("stt-model-download".to_owned())
        .spawn(move || {
            let _guard = guard;
            let app = app;
            let emit = |event: voice_transcribe::DownloadEvent| {
                use tauri::Emitter;
                let _ = app.emit("voice://stt-model-download", event);
            };
            let mut throttle = Instant::now() - std::time::Duration::from_secs(1);
            let result = voice_transcribe::download_model(spec, &dir, &mut |downloaded, total| {
                // Throttle the webview to ~4 events/s; the final `done`
                // event below is always emitted.
                if total.is_some_and(|total| downloaded >= total)
                    || Instant::now().duration_since(throttle)
                        >= std::time::Duration::from_millis(250)
                {
                    throttle = Instant::now();
                    emit(voice_transcribe::DownloadEvent {
                        model: model_id.clone(),
                        downloaded_bytes: downloaded,
                        total_bytes: total,
                        state: "progress".to_owned(),
                        error: None,
                    });
                }
            });
            match result {
                Ok(size) => emit(voice_transcribe::DownloadEvent {
                    model: model_id,
                    downloaded_bytes: size,
                    total_bytes: Some(size),
                    state: "done".to_owned(),
                    error: None,
                }),
                Err(err) => emit(voice_transcribe::DownloadEvent {
                    model: model_id,
                    downloaded_bytes: 0,
                    total_bytes: None,
                    state: "error".to_owned(),
                    error: Some(err.to_string()),
                }),
            }
        })
        .map_err(|err| CmdError::new(codes::FAILED, format!("download thread failed: {err}")))?;
    Ok(DownloadStartWire {
        model: spec.id.to_owned(),
        expected_bytes,
    })
}
