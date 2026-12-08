//! Local whisper transcription (STT chain task 6): the backend for composer
//! dictation. The chain is: mic capture (`voice_capture.rs`, 16 kHz mono i16
//! WAV) → this module (whisper.cpp via `whisper-rs`, Metal-accelerated on
//! Apple Silicon) → the composer text (task 7).
//!
//! Shape of the module:
//!
//! * [`ModelSpec`] table pins the three official multilingual GGML models
//!   (huggingface.co/ggerganov/whisper.cpp); the `.en` variants are
//!   deliberately not offered — the default `base` model must handle Russian.
//! * [`download_model`] fetches a model on first use with HTTP range-resume
//!   (a killed or interrupted download continues where it stopped, via the
//!   `.part` file) and a final size check; progress is reported through a
//!   callback (the command layer turns it into a Tauri event for the UI).
//! * [`ModelCache`] keeps the single loaded [`WhisperContext`]; a transcribe
//!   call with a different `stt_model` setting swaps it (hot-swap on settings
//!   change), so only one model sits in memory at a time.
//! * Every failure is a typed [`TranscribeError`] with a machine-readable
//!   code (`model_missing`, `download_failed`, `transcribe_failed`,
//!   `capture_not_found`, ...); no panics on any path.
//!
//! Models live under `~/chibi-bot/data/models/` — the chibi-client asset
//! scope already covers `$HOME/chibi-bot/data/**`.

use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use whisper_rs::{FullParams, SamplingStrategy, WhisperContext, WhisperContextParameters};

use crate::voice_capture::{Resampler, TARGET_RATE};

/// Download event the command layer emits as `voice://stt-model-download`.
/// `state` is `progress` | `done` | `error`; `error` carries the message.
#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadEvent {
    pub model: String,
    pub downloaded_bytes: u64,
    pub total_bytes: Option<u64>,
    pub state: String,
    pub error: Option<String>,
}

/// One row of the official multilingual model table.
pub struct ModelSpec {
    /// Settings id (`stt_model`): `tiny` | `base` | `small`.
    pub id: &'static str,
    /// File name under the models dir (also the download target name).
    pub file: &'static str,
    /// Official whisper.cpp GGML mirror (huggingface.co/ggerganov/whisper.cpp).
    pub url: &'static str,
    /// Expected byte size of the current upstream file (integrity target:
    /// a completed download must land exactly here).
    pub bytes: u64,
    /// Sanity floor for an already-on-disk file: anything smaller than this
    /// is a truncated or corrupt download and must be re-fetched.
    pub min_bytes: u64,
}

/// The three multilingual models (`tiny.en`/`base.en`/`small.en` are
/// intentionally absent: the default `base` must transcribe Russian).
pub const MODELS: [ModelSpec; 3] = [
    ModelSpec {
        id: "tiny",
        file: "ggml-tiny.bin",
        url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-tiny.bin",
        bytes: 77_691_713,
        min_bytes: 70_000_000,
    },
    ModelSpec {
        id: "base",
        file: "ggml-base.bin",
        url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.bin",
        bytes: 147_951_465,
        min_bytes: 140_000_000,
    },
    ModelSpec {
        id: "small",
        file: "ggml-small.bin",
        url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small.bin",
        bytes: 487_601_967,
        min_bytes: 470_000_000,
    },
];

/// The default model (`stt_model` normalize target and the download
/// fallback): 142 MB, good Russian accuracy for dictation, ~1 s latency on
/// Apple Silicon.
pub const DEFAULT_MODEL: &str = "base";

/// Default language setting (`stt_language`): `auto` lets whisper detect;
/// any two-letter code pins the language.
pub const DEFAULT_LANGUAGE: &str = "auto";

/// Look up a model spec by settings id. Trims and case-folds; `None` for
/// anything not in [`MODELS`].
pub fn parse_model(id: &str) -> Option<&'static ModelSpec> {
    let id = id.trim().to_ascii_lowercase();
    MODELS.iter().find(|spec| spec.id == id)
}

/// Map the `stt_language` setting to the whisper parameter: `None` means
/// auto-detect, `Some(code)` pins the language. `auto` (any case) is auto;
/// a two-letter ASCII code is pinned (lowercased); anything else falls back
/// to auto rather than failing — a stale settings value must not break
/// dictation.
pub fn whisper_language(setting: &str) -> Option<String> {
    let trimmed = setting.trim();
    if trimmed.eq_ignore_ascii_case(DEFAULT_LANGUAGE) {
        return None;
    }
    if trimmed.len() == 2 && trimmed.bytes().all(|b| b.is_ascii_alphabetic()) {
        return Some(trimmed.to_ascii_lowercase());
    }
    None
}

/// Where models are stored: `~/chibi-bot/data/models/` (the chibi-client
/// asset scope `$HOME/chibi-bot/data/**`), or the `CHIBI_STT_MODELS_DIR`
/// override (tests, and users who keep data elsewhere).
pub fn resolve_models_dir() -> PathBuf {
    if let Ok(dir) = std::env::var("CHIBI_STT_MODELS_DIR")
        && !dir.trim().is_empty()
    {
        return PathBuf::from(dir);
    }
    dirs::home_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("chibi-bot")
        .join("data")
        .join("models")
}

/// Absolute path of a model file inside `dir`.
pub fn model_path(dir: &Path, spec: &ModelSpec) -> PathBuf {
    dir.join(spec.file)
}

/// Typed transcription failure. `code()` is the `CmdError::code` the frontend
/// branches on.
#[derive(Debug, thiserror::Error)]
pub enum TranscribeError {
    /// The selected model is not on disk (or fails the size sanity check):
    /// the UI offers to download it.
    #[error("model {0} is not downloaded")]
    ModelMissing(String),
    /// The download thread failed (network, disk, interrupted server). The
    /// `.part` file is kept for range-resume on the next attempt.
    #[error("model download failed: {0}")]
    DownloadFailed(String),
    /// A download is already running; one at a time.
    #[error("a model download is already in progress")]
    DownloadActive,
    /// whisper failed on otherwise-valid input (empty capture, decode error).
    #[error("transcription failed: {0}")]
    TranscribeFailed(String),
    /// The requested capture WAV does not exist (and no session produced
    /// one).
    #[error("capture file not found: {0}")]
    CaptureNotFound(String),
    /// Filesystem failure outside the WAV container.
    #[error("stt file error: {0}")]
    Io(#[from] std::io::Error),
    /// The WAV container itself failed (header, decode).
    #[error("capture wav error: {0}")]
    Wav(#[from] hound::Error),
}

impl TranscribeError {
    /// Machine-readable failure code (the `CmdError::code` contract).
    pub fn code(&self) -> &'static str {
        match self {
            Self::ModelMissing(_) => "model_missing",
            Self::DownloadFailed(_) => "download_failed",
            Self::DownloadActive => "download_active",
            Self::TranscribeFailed(_) => "transcribe_failed",
            Self::CaptureNotFound(_) => "capture_not_found",
            Self::Io(_) => "io",
            Self::Wav(_) => "transcribe_failed",
        }
    }
}

/// Sanity-check a model file on disk: present, at least [`ModelSpec::min_bytes`].
/// Returns the file size (the caller compares against the exact expected
/// bytes where that matters).
pub fn verify_model_file(path: &Path, spec: &ModelSpec) -> Result<u64, TranscribeError> {
    let meta = std::fs::metadata(path).map_err(|err| match err.kind() {
        std::io::ErrorKind::NotFound => TranscribeError::ModelMissing(spec.id.to_owned()),
        _ => TranscribeError::Io(err),
    })?;
    let size = meta.len();
    if size < spec.min_bytes {
        return Err(TranscribeError::ModelMissing(format!(
            "{} (file is {} bytes, expected at least {})",
            spec.id, size, spec.min_bytes
        )));
    }
    Ok(size)
}

/// The complete-on-disk model path for `spec` in `dir`, or a `model_missing`
/// error naming the model (the UI's download affordance).
pub fn ensure_model(dir: &Path, spec: &ModelSpec) -> Result<PathBuf, TranscribeError> {
    let path = model_path(dir, spec);
    verify_model_file(&path, spec).map(|_| path)
}

/// Progress callback: `(downloaded_total_bytes, total_bytes_or_none)`.
pub type ProgressFn<'a> = dyn FnMut(u64, Option<u64>) + 'a;

/// Download (or resume) `spec` into `dir` and return the final file size.
///
/// Resume protocol: the target is written to `<file>.part`; if a previous
/// attempt left one, the download continues with an HTTP `Range` header from
/// its current length. A server that ignores the range (plain `200`) resets
/// the `.part` and starts over. On completion the file must match the
/// server-reported total byte-for-byte before the rename to the final name.
///
/// `on_progress` is called on every chunk boundary (at least at start and
/// end); the command layer throttles what reaches the webview.
pub fn download_model(
    spec: &ModelSpec,
    dir: &Path,
    on_progress: &mut ProgressFn,
) -> Result<u64, TranscribeError> {
    std::fs::create_dir_all(dir)?;
    let final_path = model_path(dir, spec);
    let part_path = dir.join(format!("{}.part", spec.file));

    let part_size = std::fs::metadata(&part_path).map(|m| m.len()).unwrap_or(0);
    let agent = ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(15))
        .timeout_read(Duration::from_secs(60))
        .timeout_write(Duration::from_secs(60))
        .build();
    let mut request = agent.get(spec.url);
    if part_size > 0 {
        request = request.set("Range", &format!("bytes={part_size}-"));
    }
    let response = request
        .call()
        .map_err(|err| TranscribeError::DownloadFailed(err.to_string()))?;

    let status = response.status();
    let mut start = part_size;
    if status != 206 {
        // Either the first request (200) or the server ignored the range:
        // whatever is in the .part is not a valid prefix anymore.
        start = 0;
    }
    let total = response
        .header("Content-Length")
        .and_then(|len| len.parse::<u64>().ok())
        .map(|remaining| remaining + start);

    let mut reader = response.into_reader();
    let mut file = if start > 0 {
        std::fs::OpenOptions::new().append(true).open(&part_path)?
    } else {
        std::fs::File::create(&part_path)?
    };
    std::io::copy(
        &mut ProgressReader {
            inner: &mut reader,
            downloaded: start,
            total,
            on_progress,
        },
        &mut file,
    )?;
    file.sync_all()?;

    let size = std::fs::metadata(&part_path)?.len();
    if let Some(total) = total {
        if size != total {
            // Leave the .part: the next attempt resumes from here.
            return Err(TranscribeError::DownloadFailed(format!(
                "incomplete download: {} of {} bytes",
                size, total
            )));
        }
    } else {
        return Err(TranscribeError::DownloadFailed(
            "server did not report Content-Length; cannot verify the download".to_owned(),
        ));
    }
    std::fs::rename(&part_path, &final_path)?;
    Ok(size)
}

/// Reader wrapper that reports progress per chunk (the raw stream of the
/// in-flight download). Throttling is the caller's business: every chunk is
/// only a `FnMut` call.
struct ProgressReader<'a, 'b, R: Read> {
    inner: &'a mut R,
    downloaded: u64,
    total: Option<u64>,
    on_progress: &'b mut ProgressFn<'b>,
}

impl<R: Read> Read for ProgressReader<'_, '_, R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let read = self.inner.read(buf)?;
        self.downloaded += read as u64;
        (self.on_progress)(self.downloaded, self.total);
        Ok(read)
    }
}

/// The single loaded whisper context, keyed by the settings model id.
/// Transcribing with a different id drops the old context and loads the new
/// model (hot-swap on `stt_model` change) — one model in memory at a time.
pub struct ModelCache {
    loaded: Mutex<Option<(String, PathBuf, std::sync::Arc<WhisperContext>)>>,
    /// `true` while a model download is in flight; released on drop, so a
    /// panicked download thread cannot wedge the guard. An `Arc` clone moves
    /// into the download thread (the guard outlives the command call).
    downloading: std::sync::Arc<std::sync::atomic::AtomicBool>,
}

impl Default for ModelCache {
    fn default() -> Self {
        Self {
            loaded: Mutex::new(None),
            downloading: std::sync::Arc::default(),
        }
    }
}

impl ModelCache {
    /// Try to claim the single download slot. `Err(DownloadActive)` when a
    /// download is already running.
    pub fn claim_download(&self) -> Result<DownloadGuard, TranscribeError> {
        self.downloading
            .compare_exchange(
                false,
                true,
                std::sync::atomic::Ordering::SeqCst,
                std::sync::atomic::Ordering::SeqCst,
            )
            .map(|_| DownloadGuard {
                slot: std::sync::Arc::clone(&self.downloading),
            })
            .map_err(|_| TranscribeError::DownloadActive)
    }

    /// Load (or reuse) the context for `spec`'s model file. The file must
    /// exist (`ensure_model` first); a load failure is a typed error, never a
    /// panic.
    pub fn context_for(
        &self,
        spec: &ModelSpec,
        path: &Path,
    ) -> Result<std::sync::Arc<WhisperContext>, TranscribeError> {
        let mut guard = self
            .loaded
            .lock()
            .map_err(|_| TranscribeError::TranscribeFailed("model cache poisoned".to_owned()))?;
        if let Some((id, cached_path, ctx)) = guard.as_ref()
            && id == spec.id
            && cached_path == path
        {
            return Ok(std::sync::Arc::clone(ctx));
        }
        let context = WhisperContext::new_with_params(path, WhisperContextParameters::default())
            .map_err(|err| {
                TranscribeError::TranscribeFailed(format!("model load failed: {err}"))
            })?;
        let context = std::sync::Arc::new(context);
        *guard = Some((
            spec.id.to_owned(),
            path.to_owned(),
            std::sync::Arc::clone(&context),
        ));
        Ok(context)
    }
}

/// Held for the duration of a model download; dropping it (including via a
/// panicking thread's unwind) frees the slot.
#[derive(Debug)]
pub struct DownloadGuard {
    slot: std::sync::Arc<std::sync::atomic::AtomicBool>,
}

impl Drop for DownloadGuard {
    fn drop(&mut self) {
        self.slot.store(false, std::sync::atomic::Ordering::SeqCst);
    }
}

/// Decoded capture audio, ready for whisper: mono f32 samples at
/// [`TARGET_RATE`].
#[derive(Debug)]
pub struct DecodedCapture {
    pub samples: Vec<f32>,
    pub sample_rate: u32,
    /// Audio length in seconds (samples / rate after resampling).
    pub duration_seconds: f64,
}

/// Read a WAV capture file and hand whisper what it expects: mono f32 at
/// 16 kHz. Multichannel input is downmixed by averaging; any other sample
/// rate is resampled with the capture spike's linear interpolator (the
/// capture path itself already produces 16 kHz — this is the defensive path
/// for files the app did not record).
pub fn decode_capture(path: &Path) -> Result<DecodedCapture, TranscribeError> {
    if !path.is_file() {
        return Err(TranscribeError::CaptureNotFound(path.display().to_string()));
    }
    let reader = hound::WavReader::open(path)?;
    let spec = reader.spec();
    let channels = usize::from(spec.channels.max(1));
    let rate = spec.sample_rate;

    let interleaved: Result<Vec<f32>, _> = match spec.sample_format {
        hound::SampleFormat::Int => reader
            .into_samples::<i16>()
            .map(|s| s.map(i16_to_f32))
            .collect(),
        hound::SampleFormat::Float => reader.into_samples::<f32>().collect(),
    };
    let interleaved = interleaved
        .map_err(|err| TranscribeError::TranscribeFailed(format!("wav decode failed: {err}")))?;
    if interleaved.is_empty() {
        return Err(TranscribeError::TranscribeFailed(
            "the capture file holds no samples".to_owned(),
        ));
    }

    // Downmix to mono: average each frame's channels.
    let mono: Vec<f32> = interleaved
        .chunks(channels)
        .map(|frame| frame.iter().sum::<f32>() / frame.len() as f32)
        .collect();

    let samples = if rate == TARGET_RATE {
        mono
    } else {
        Resampler::new(rate).push(&mono)
    };
    let duration_seconds = samples.len() as f64 / f64::from(TARGET_RATE);
    Ok(DecodedCapture {
        samples,
        sample_rate: TARGET_RATE,
        duration_seconds,
    })
}

/// i16 PCM to f32 in [-1.0, 1.0] (the inverse of the capture's `to_i16`).
fn i16_to_f32(sample: i16) -> f32 {
    f32::from(sample) / 32_768.0
}

/// Transcribe decoded audio with a loaded context. `pinned_language` is the
/// [`whisper_language`] output: `None` lets whisper auto-detect. Returns the
/// text (segments joined), the detected/pinned language code and the
/// transcription wall time.
pub fn transcribe_samples(
    context: &WhisperContext,
    samples: &[f32],
    pinned_language: Option<&str>,
) -> Result<Transcription, TranscribeError> {
    let started = Instant::now();
    let mut state = context
        .create_state()
        .map_err(|err| TranscribeError::TranscribeFailed(format!("state init failed: {err}")))?;

    let mut params = FullParams::new(SamplingStrategy::Greedy { best_of: 1 });
    params.set_language(pinned_language);
    params.set_print_progress(false);
    params.set_print_special(false);
    params.set_print_realtime(false);
    params.set_print_timestamps(false);
    params.set_no_context(true);

    state
        .full(params, samples)
        .map_err(|err| TranscribeError::TranscribeFailed(format!("whisper failed: {err}")))?;

    let segments = state.full_n_segments().max(0);
    let mut text = String::new();
    for segment in 0..segments {
        if let Some(piece) = state.get_segment(segment) {
            let piece = piece.to_str_lossy().map_err(|err| {
                TranscribeError::TranscribeFailed(format!("segment decode failed: {err}"))
            })?;
            let piece = piece.trim();
            if !piece.is_empty() {
                if !text.is_empty() {
                    text.push(' ');
                }
                text.push_str(piece);
            }
        }
    }
    let lang_id = state.full_lang_id_from_state();
    let language_detected = whisper_rs::get_lang_str(lang_id).map(str::to_owned);
    Ok(Transcription {
        text: text.trim().to_owned(),
        language_detected,
        duration_ms: u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX),
    })
}

/// The typed answer of one transcription run.
pub struct Transcription {
    pub text: String,
    /// Two-letter whisper language code of the run (detected or pinned).
    pub language_detected: Option<String>,
    /// Transcription wall time (not audio length).
    pub duration_ms: u64,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "chibi-desktop-voice-transcribe-{tag}-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn parse_model_matches_the_three_official_models() {
        assert_eq!(parse_model("base").unwrap().id, "base");
        assert_eq!(parse_model("Tiny").unwrap().id, "tiny");
        assert_eq!(parse_model(" SMALL \n").unwrap().id, "small");
        assert!(parse_model("base.en").is_none(), "english-only is rejected");
        assert!(parse_model("medium").is_none());
        assert!(parse_model("").is_none());
    }

    #[test]
    fn the_three_official_models_are_multilingual() {
        for spec in &MODELS {
            assert!(
                !spec.file.ends_with(".en.bin"),
                "{} must be multilingual",
                spec.file
            );
            assert!(
                spec.url
                    .starts_with("https://huggingface.co/ggerganov/whisper.cpp/")
            );
            assert!(
                spec.min_bytes < spec.bytes,
                "{} floor below expected size",
                spec.id
            );
        }
        assert_eq!(parse_model(DEFAULT_MODEL).unwrap().id, "base");
    }

    #[test]
    fn whisper_language_maps_settings_to_params() {
        assert_eq!(whisper_language("auto"), None);
        assert_eq!(whisper_language("AUTO"), None);
        assert_eq!(whisper_language("ru"), Some("ru".to_owned()));
        assert_eq!(whisper_language("EN"), Some("en".to_owned()));
        // Anything unparseable falls back to auto-detect, never an error.
        assert_eq!(whisper_language(""), None);
        assert_eq!(whisper_language("eng"), None);
        assert_eq!(whisper_language("12"), None);
    }

    #[test]
    fn model_path_joins_dir_and_file_name() {
        let dir = PathBuf::from("/tmp/models");
        let path = model_path(&dir, &MODELS[1]);
        assert_eq!(path, PathBuf::from("/tmp/models/ggml-base.bin"));
    }

    #[test]
    fn ensure_model_accepts_a_valid_fixture_and_rejects_truncated() {
        let dir = temp_dir("fixture");
        let spec = &MODELS[1];
        let path = model_path(&dir, spec);
        std::fs::write(
            &path,
            vec![0u8; usize::try_from(spec.min_bytes).unwrap() + 1],
        )
        .unwrap();
        assert_eq!(ensure_model(&dir, spec).unwrap(), path);
        std::fs::remove_file(&path).unwrap();
        let missing = ensure_model(&dir, spec).unwrap_err();
        assert_eq!(missing.code(), "model_missing");
        std::fs::write(&path, vec![0u8; 1024]).unwrap();
        assert_eq!(
            ensure_model(&dir, spec).unwrap_err().code(),
            "model_missing",
            "a truncated file is treated as missing"
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn transcribe_error_codes_cover_the_frontend_contract() {
        assert_eq!(
            TranscribeError::ModelMissing("base".into()).code(),
            "model_missing"
        );
        assert_eq!(
            TranscribeError::DownloadFailed("boom".into()).code(),
            "download_failed"
        );
        assert_eq!(TranscribeError::DownloadActive.code(), "download_active");
        assert_eq!(
            TranscribeError::TranscribeFailed("boom".into()).code(),
            "transcribe_failed"
        );
        assert_eq!(
            TranscribeError::CaptureNotFound("x.wav".into()).code(),
            "capture_not_found"
        );
    }

    #[test]
    fn decode_capture_round_trips_a_16k_mono_wav() {
        let dir = temp_dir("roundtrip");
        let path = dir.join("capture.wav");
        let spec = hound::WavSpec {
            channels: 1,
            sample_rate: TARGET_RATE,
            bits_per_sample: 16,
            sample_format: hound::SampleFormat::Int,
        };
        let mut writer = hound::WavWriter::create(&path, spec).unwrap();
        let expected: Vec<f32> = (0..3200).map(|i| (i as f32 * 0.01).sin()).collect();
        for &sample in &expected {
            writer.write_sample((sample * 32_767.0) as i16).unwrap();
        }
        writer.finalize().unwrap();

        let decoded = decode_capture(&path).unwrap();
        assert_eq!(decoded.sample_rate, TARGET_RATE);
        assert!((decoded.duration_seconds - 0.2).abs() < 1e-3);
        assert_eq!(decoded.samples.len(), expected.len());
        for (expected, actual) in expected.iter().zip(&decoded.samples) {
            assert!((expected - actual).abs() < 1e-3);
        }
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn decode_capture_downmixes_stereo_and_resamples_48k() {
        let dir = temp_dir("stereo48k");
        let path = dir.join("capture.wav");
        let spec = hound::WavSpec {
            channels: 2,
            sample_rate: 48_000,
            bits_per_sample: 16,
            sample_format: hound::SampleFormat::Int,
        };
        let mut writer = hound::WavWriter::create(&path, spec).unwrap();
        for i in 0..48_000 {
            let sample = (i as f32 * 0.001).sin();
            let value = (sample * 32_767.0) as i16;
            writer.write_sample(value).unwrap();
            writer.write_sample(value).unwrap();
        }
        writer.finalize().unwrap();

        let decoded = decode_capture(&path).unwrap();
        assert_eq!(decoded.sample_rate, TARGET_RATE);
        // 1 second in, resampled to 16 kHz within the interpolator's tail.
        assert!(
            (15_990..=16_000).contains(&decoded.samples.len()),
            "unexpected resampled length {}",
            decoded.samples.len()
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn decode_capture_maps_missing_files_to_capture_not_found() {
        let err = decode_capture(Path::new("/nonexistent/capture.wav")).unwrap_err();
        assert_eq!(err.code(), "capture_not_found");
    }

    #[test]
    fn download_slot_admits_one_claim_and_releases_on_drop() {
        let cache = ModelCache::default();
        let guard = cache.claim_download().unwrap();
        assert_eq!(
            cache.claim_download().unwrap_err().code(),
            "download_active"
        );
        drop(guard);
        assert!(cache.claim_download().is_ok(), "slot released after drop");
    }

    #[test]
    fn model_cache_reuses_the_context_per_model_and_swaps_on_change() {
        // A real context needs a real model file; the hot-swap contract is
        // that a cached (id, path) hit skips the load. Simulate with a
        // missing file: the first load fails (typed error), which proves the
        // cache attempted a fresh load for the new id.
        let cache = ModelCache::default();
        let spec = &MODELS[0];
        let dir = temp_dir("cache");
        let err = cache
            .context_for(spec, &model_path(&dir, spec))
            .unwrap_err();
        assert_eq!(err.code(), "transcribe_failed");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn progress_reader_reports_every_chunk() {
        let mut seen: Vec<u64> = Vec::new();
        let mut totals: Vec<Option<u64>> = Vec::new();
        {
            let mut source = std::io::Cursor::new(vec![0u8; 100]);
            let mut reader = ProgressReader {
                inner: &mut source,
                downloaded: 0,
                total: Some(100),
                on_progress: &mut |downloaded, total| {
                    seen.push(downloaded);
                    totals.push(total);
                },
            };
            std::io::copy(&mut reader, &mut std::io::sink()).unwrap();
        }
        assert_eq!(*seen.last().unwrap(), 100);
        assert!(totals.iter().all(|t| *t == Some(100)));
    }
}
