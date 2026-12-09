//! Microphone capture spike (STT chain, task 5): a minimal capture path
//! proving that the desktop shell can record from the mic into a 16 kHz mono
//! i16 WAV, with the macOS TCC permission flow firing on command invocation.
//!
//! Shape of the spike:
//!
//! * [`CaptureManager`] holds the single live session; the Tauri commands
//!   `voice_start_capture`/`voice_stop_capture` (commands.rs) are thin
//!   wrappers over it.
//! * The stream requests 16 kHz mono from CoreAudio directly (AUHAL converts);
//!   if the device rejects that request the native config is used instead and
//!   the callback converts + resamples down to 16 kHz mono.
//! * Every failure is a typed [`CaptureError`] (TCC denial, no device,
//!   already capturing, IO): no panics reach the webview.
//!
//! Nothing here runs at startup: the host, the device and the stream are all
//! touched only when `voice_start_capture` is invoked, which is what keeps
//! the TCC prompt strictly click-triggered.

use std::fs::File;
use std::io::BufWriter;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use hound::{SampleFormat, WavSpec, WavWriter};
use uuid::Uuid;

/// The capture contract of the whole STT chain: 16 kHz, mono, 16-bit PCM.
pub const TARGET_RATE: u32 = 16_000;

/// How long `start` waits for the first samples (or the first stream error)
/// before declaring the capture path broken. Generous enough for the TCC
/// prompt round trip and AUHAL spin-up, short enough that a denial answers
/// fast.
const START_PROBE_BUDGET: Duration = Duration::from_secs(3);

/// Typed capture failure. `code()` is the `CmdError::code` the frontend
/// branches on.
#[derive(Debug, thiserror::Error)]
pub enum CaptureError {
    /// `voice_start_capture` while a session is live.
    #[error("a microphone capture session is already running")]
    AlreadyCapturing,
    /// No input device on the host (or the default one is unusable / busy).
    #[error("no microphone device found")]
    DeviceNotFound,
    /// The OS refused the microphone access (macOS TCC denial).
    #[error("microphone access denied: {0}")]
    PermissionDenied(String),
    /// The stream could not be built, refused to start or died mid-flight.
    #[error("microphone capture failed: {0}")]
    CaptureFailed(String),
    /// Temp WAV bookkeeping failure.
    #[error("capture file error: {0}")]
    Io(#[from] std::io::Error),
    /// The WAV container itself failed (header, finalize, write).
    #[error("capture wav error: {0}")]
    Wav(#[from] hound::Error),
}

impl CaptureError {
    /// Machine-readable failure code (the `CmdError::code` contract).
    pub fn code(&self) -> &'static str {
        match self {
            Self::AlreadyCapturing => "capture_active",
            Self::DeviceNotFound => "no_microphone",
            Self::PermissionDenied(_) => "permission_denied",
            Self::CaptureFailed(_) => "capture_failed",
            Self::Io(_) | Self::Wav(_) => "io",
        }
    }
}

/// Map a cpal stream error to its typed failure code. TCC denials and a
/// vanished/busy device each get their own code; everything else is a plain
/// capture failure.
fn code_for_kind(kind: cpal::ErrorKind) -> &'static str {
    use cpal::ErrorKind;
    match kind {
        ErrorKind::PermissionDenied | ErrorKind::RealtimeDenied => "permission_denied",
        ErrorKind::DeviceNotAvailable | ErrorKind::DeviceBusy | ErrorKind::DeviceChanged => {
            "no_microphone"
        }
        _ => "capture_failed",
    }
}

/// Turn the recorded `(code, message)` slot of a dead stream into the typed
/// error the command surfaces.
fn stream_failure(error: &(String, String)) -> CaptureError {
    let (code, message) = error;
    match code.as_str() {
        "permission_denied" => CaptureError::PermissionDenied(message.clone()),
        "no_microphone" => CaptureError::DeviceNotFound,
        _ => CaptureError::CaptureFailed(message.clone()),
    }
}

/// Linear-interpolation resampler from the device's native rate down to
/// [`TARGET_RATE`]. Good enough for the spike (and for speech at 16 kHz);
/// whisper-time resampling, if ever needed, replaces this wholesale.
pub struct Resampler {
    /// Input samples consumed per output sample (native_rate / TARGET_RATE).
    step: f64,
    /// Position inside the `prev..next` span of the next output sample.
    phase: f64,
    prev: f32,
    primed: bool,
}

impl Resampler {
    pub fn new(native_rate: u32) -> Self {
        Self {
            step: f64::from(native_rate) / f64::from(TARGET_RATE),
            phase: 0.0,
            prev: 0.0,
            primed: false,
        }
    }

    /// Push the next mono samples, get the interpolated 16 kHz outputs.
    pub fn push(&mut self, input: &[f32]) -> Vec<f32> {
        let mut out = Vec::with_capacity(input.len());
        for &sample in input {
            if !self.primed {
                self.prev = sample;
                self.primed = true;
                continue;
            }
            while self.phase < 1.0 {
                out.push(self.prev + (sample - self.prev) * self.phase as f32);
                self.phase += self.step;
            }
            self.phase -= 1.0;
            self.prev = sample;
        }
        out
    }
}

/// f32 [-1.0, 1.0] to i16 PCM with saturation.
pub fn to_i16(value: f32) -> i16 {
    (value * 32_767.0).clamp(-32_768.0, 32_767.0) as i16
}

/// Shared writer the audio callback feeds. `None` once the session stopped
/// (the callback must never resurrect a finalized file).
type SharedWriter = Arc<Mutex<Option<WavWriter<BufWriter<File>>>>>;

/// Recorded stream failure: typed code + the backend message.
type RecordedError = Arc<Mutex<Option<(String, String)>>>;

/// One live capture: the cpal stream (dropped = stopped), the WAV it writes
/// and the counters the stop answer reports.
struct CaptureSession {
    session_id: String,
    path: PathBuf,
    /// Keeping the stream alive IS the capture; dropping it stops the device.
    _stream: cpal::Stream,
    writer: SharedWriter,
    samples: Arc<AtomicU64>,
    stream_error: RecordedError,
}

/// Start/stop answers (`voice_start_capture` / `voice_stop_capture`).
pub struct CaptureStart {
    pub session_id: String,
    pub path: PathBuf,
}

pub struct CaptureStop {
    pub session_id: String,
    pub path: PathBuf,
    pub duration_seconds: f64,
    pub sample_count: u64,
}

/// Managed state behind the two capture commands. Construction touches no
/// audio API, so the app startup never triggers the TCC prompt.
#[derive(Default)]
pub struct CaptureManager {
    session: Mutex<Option<CaptureSession>>,
}

impl CaptureManager {
    /// Open the mic and start writing a 16 kHz mono i16 WAV under `dir`.
    /// Returns once the first samples flowed (or with a typed error): by the
    /// time the command answers, the capture is real.
    pub fn start(&self, dir: PathBuf) -> Result<CaptureStart, CaptureError> {
        let mut guard = self.session.lock().expect("capture state poisoned");
        if guard.is_some() {
            return Err(CaptureError::AlreadyCapturing);
        }
        let session_id = Uuid::new_v4().to_string();

        let host = cpal::default_host();
        let device = host
            .default_input_device()
            .ok_or(CaptureError::DeviceNotFound)?;
        let native_config = device
            .default_input_config()
            .map_err(|e| CaptureError::CaptureFailed(format!("input config failed: {e}")))?;

        std::fs::create_dir_all(&dir)?;
        let path = dir.join(format!("capture-{session_id}.wav"));
        let spec = WavSpec {
            channels: 1,
            sample_rate: TARGET_RATE,
            bits_per_sample: 16,
            sample_format: SampleFormat::Int,
        };
        let writer: SharedWriter = Arc::new(Mutex::new(Some(WavWriter::create(&path, spec)?)));

        let samples = Arc::new(AtomicU64::new(0));
        let stream_error: RecordedError = Arc::new(Mutex::new(None));

        // Preferred path: ask CoreAudio for 16 kHz mono directly (AUHAL
        // converts). Fallback: native rate + in-callback resampling.
        let mut request = native_config.config();
        request.channels = 1;
        request.sample_rate = TARGET_RATE;
        let format = native_config.sample_format();
        let built = open_stream(
            &device,
            format,
            &request,
            None,
            &writer,
            &samples,
            &stream_error,
        )
        .or_else(|request_error| {
            let native = native_config.config();
            open_stream(
                &device,
                format,
                &native,
                Some(native_config.sample_rate()),
                &writer,
                &samples,
                &stream_error,
            )
            .map_err(|fallback_error| {
                CaptureError::CaptureFailed(format!(
                    "16 kHz stream refused ({request_error}) and native-rate fallback failed \
                         too ({fallback_error})"
                ))
            })
        })?;

        built
            .play()
            .map_err(|e| CaptureError::CaptureFailed(format!("stream play failed: {e}")))?;

        // The TCC prompt (first run) fires right about now. Wait for proof
        // of life: first samples in, or the first stream error. A denial
        // surfaces as a stream error, not as a build/play failure.
        let probe = Instant::now();
        loop {
            if let Some(recorded) = stream_error.lock().expect("error slot").as_ref() {
                let failure = stream_failure(recorded);
                drop(built);
                writer.lock().expect("writer").take(); // header never finalized; not a valid WAV
                return Err(failure);
            }
            if samples.load(Ordering::Relaxed) > 0 {
                break;
            }
            if probe.elapsed() >= START_PROBE_BUDGET {
                drop(built);
                writer.lock().expect("writer").take();
                return Err(CaptureError::CaptureFailed(
                    "the input stream produced no samples (device silent or blocked)".to_owned(),
                ));
            }
            std::thread::sleep(Duration::from_millis(50));
        }

        *guard = Some(CaptureSession {
            session_id: session_id.clone(),
            path: path.clone(),
            _stream: built,
            writer,
            samples: Arc::clone(&samples),
            stream_error,
        });
        Ok(CaptureStart { session_id, path })
    }

    /// Stop the live session, finalize the WAV and report what it holds.
    pub fn stop(&self) -> Result<CaptureStop, CaptureError> {
        let mut guard = self.session.lock().expect("capture state poisoned");
        let session = guard.take().ok_or_else(|| {
            CaptureError::CaptureFailed("no microphone capture session is running".to_owned())
        })?;
        // Dropping the stream first: the callback must be dead before the
        // writer is finalized (it takes the shared slot, so even a racing
        // final callback cannot resurrect the file).
        drop(session._stream);
        let sample_count = session.samples.load(Ordering::Relaxed);
        if let Some(recorded) = session.stream_error.lock().expect("error slot").take() {
            session.writer.lock().expect("writer").take();
            return Err(stream_failure(&recorded));
        }
        if let Some(writer) = session.writer.lock().expect("writer").take() {
            writer.finalize()?;
        }
        Ok(CaptureStop {
            session_id: session.session_id,
            path: session.path,
            duration_seconds: sample_count as f64 / f64::from(TARGET_RATE),
            sample_count,
        })
    }
}

/// Pin the concrete sample type the device reports, then build the stream.
/// Formats the conversion path does not cover fail with a typed error instead
/// of a guess.
#[allow(clippy::too_many_arguments)]
fn open_stream(
    device: &cpal::Device,
    format: cpal::SampleFormat,
    config: &cpal::StreamConfig,
    native_rate: Option<u32>,
    writer: &SharedWriter,
    samples: &Arc<AtomicU64>,
    stream_error: &RecordedError,
) -> Result<cpal::Stream, CaptureError> {
    macro_rules! typed {
        ($ty:ty) => {
            build_stream::<$ty>(
                device,
                config,
                Arc::clone(writer),
                Arc::clone(samples),
                Arc::clone(stream_error),
                native_rate,
            )
        };
    }
    match format {
        cpal::SampleFormat::F32 => typed!(f32),
        cpal::SampleFormat::I16 => typed!(i16),
        cpal::SampleFormat::U16 => typed!(u16),
        cpal::SampleFormat::I32 => typed!(i32),
        cpal::SampleFormat::U32 => typed!(u32),
        cpal::SampleFormat::I8 => typed!(i8),
        cpal::SampleFormat::U8 => typed!(u8),
        other => Err(CaptureError::CaptureFailed(format!(
            "unsupported input sample format: {other:?}"
        ))),
    }
}

/// Build one input stream converting whatever the device hands out into the
/// 16 kHz mono i16 the writer expects. `native_rate` is set when the stream
/// runs at the device's own rate (fallback path): the callback then resamples
/// down; `None` means the stream itself already delivers [`TARGET_RATE`].
#[allow(clippy::too_many_arguments)]
fn build_stream<T>(
    device: &cpal::Device,
    config: &cpal::StreamConfig,
    writer: SharedWriter,
    samples: Arc<AtomicU64>,
    stream_error: RecordedError,
    native_rate: Option<u32>,
) -> Result<cpal::Stream, CaptureError>
where
    T: cpal::SizedSample + Send + Sync + 'static,
    f32: cpal::FromSample<T>,
{
    let mut resampler = native_rate.map(Resampler::new);
    let channels = usize::from(config.channels).max(1);
    let mut carry: Vec<f32> = Vec::new();
    let data_callback = move |data: &[T], _info: &cpal::InputCallbackInfo| {
        let Ok(mut slot) = writer.lock() else {
            return;
        };
        let Some(writer) = slot.as_mut() else {
            return;
        };
        carry.clear();
        carry.reserve(data.len() / channels);
        for frame in data.chunks(channels) {
            let mono: f32 = frame
                .iter()
                .map(|sample| sample.to_sample::<f32>())
                .sum::<f32>()
                / frame.len() as f32;
            carry.push(mono);
        }
        let targets: Vec<f32> = match resampler.as_mut() {
            Some(resampler) => resampler.push(&carry),
            None => std::mem::take(&mut carry),
        };
        for value in targets {
            if writer.write_sample(to_i16(value)).is_err() {
                return; // disk trouble: the stop answer reports the file error
            }
            samples.fetch_add(1, Ordering::Relaxed);
        }
    };
    let error_callback = {
        let stream_error = Arc::clone(&stream_error);
        move |error: cpal::Error| {
            let code = code_for_kind(error.kind());
            if let Ok(mut slot) = stream_error.lock() {
                *slot = Some((code.to_owned(), error.to_string()));
            }
        }
    };
    device
        .build_input_stream(*config, data_callback, error_callback, None)
        .map_err(|e| CaptureError::CaptureFailed(format!("stream build failed: {e}")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resampler_at_target_rate_passes_through_1_to_1() {
        let mut resampler = Resampler::new(TARGET_RATE);
        let input: Vec<f32> = (0..100).map(|i| i as f32 / 100.0).collect();
        let out = resampler.push(&input);
        // One output per input minus the priming sample; each output is the
        // previous input sample (the interpolation point at phase 0), so the
        // stream is the input delayed by one sample.
        assert_eq!(out.len(), input.len() - 1, "the priming sample is dropped");
        for (expected, actual) in input.iter().take(out.len()).zip(&out) {
            assert!((expected - actual).abs() < 1e-6);
        }
    }

    #[test]
    fn resampler_downsamples_48k_to_16k_at_the_right_ratio() {
        let mut resampler = Resampler::new(48_000);
        // 48 000 input samples = 1 second at 48 kHz.
        let input: Vec<f32> = (0..48_000).map(|i| (i as f32 * 0.001).sin()).collect();
        let out = resampler.push(&input);
        // One second in, minus the priming sample and the interpolation tail:
        // ~16 000 outputs, within a few samples.
        assert!(
            (15_995..=16_000).contains(&out.len()),
            "unexpected output length {}",
            out.len()
        );
    }

    #[test]
    fn to_i16_saturates_both_ways() {
        assert_eq!(to_i16(0.0), 0);
        assert_eq!(to_i16(1.0), 32_767);
        assert_eq!(to_i16(-1.5), -32_768);
    }

    #[test]
    fn error_kinds_map_to_typed_codes() {
        use cpal::ErrorKind;
        assert_eq!(
            code_for_kind(ErrorKind::PermissionDenied),
            "permission_denied"
        );
        assert_eq!(
            code_for_kind(ErrorKind::DeviceNotAvailable),
            "no_microphone"
        );
        assert_eq!(code_for_kind(ErrorKind::BackendError), "capture_failed");
    }

    #[test]
    fn recorded_stream_failures_map_back_to_typed_errors() {
        let denied = stream_failure(&(
            "permission_denied".to_owned(),
            "microphone blocked".to_owned(),
        ));
        assert!(matches!(denied, CaptureError::PermissionDenied(_)));
        assert_eq!(denied.code(), "permission_denied");

        let gone = stream_failure(&("no_microphone".to_owned(), "gone".to_owned()));
        assert!(matches!(gone, CaptureError::DeviceNotFound));

        let other = stream_failure(&("capture_failed".to_owned(), "boom".to_owned()));
        assert!(matches!(other, CaptureError::CaptureFailed(_)));
    }
}
