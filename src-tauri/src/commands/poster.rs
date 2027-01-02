//! Tiered video poster capture (fix-4k-video R6): the Rust half of the
//! poster tiering. A heavy (true 4K) file must never mount a second WebKit
//! media session for its preview: the poster capture and the playback then
//! contend for decode resources and the playback freezes its picture a few
//! seconds in, which is the observed 4K bug. The command parses the pixel
//! dimensions straight from the mp4 header (a cheap box walk, no ffprobe
//! dependency) and answers `None` for everything under the threshold, which
//! sends the frontend down its existing WebKit seek+capture path unchanged.
//! A heavy file gets its preview frame from the system ffmpeg instead. ffmpeg
//! is deliberately not bundled (owner decision), so its absence is a distinct
//! expected outcome (`ffmpeg_missing`) the frontend answers with the
//! placeholder and a soft install hint.

use std::path::Path;
use std::time::Duration;

use base64::Engine as _;

use super::{CmdError, codes};

/// The second the WebKit path captures at (`videoFrame.ts`
/// DEFAULT_FRAME_TIME): the preview frame is taken this many seconds in, so
/// the ffmpeg path lands on the same frame for files that are long enough.
const DEFAULT_FRAME_TIME_S: f64 = 10.0;

/// Whole-command budget of one ffmpeg capture. The WebKit path caps its
/// whole capture at 20 s (`CAPTURE_TOTAL_MAX_MS`); the ffmpeg path decodes
/// far less (one frame, no browser pipeline), so the same ceiling is
/// generous and a stuck decode can never hang the answer.
const FFMPEG_CAPTURE_TIMEOUT: Duration = Duration::from_secs(20);

/// Heavy-file threshold, the single place (plan R6): true 4K only. 1440p
/// files decode fine in WebKit and must stay on the WebKit path; the height
/// half of the condition covers a portrait 4K video. Deliberately not
/// 2560/1440.
fn is_heavy_video(width: f64, height: f64) -> bool {
    width >= 3840.0 || height >= 2160.0
}

/// What the header walk learned about a video file.
struct VideoProbe {
    /// Track width in pixels (tkhd, 16.16 fixed point unpacked).
    width: f64,
    /// Track height in pixels.
    height: f64,
    /// Movie duration in seconds, when the `mvhd` box carries one.
    duration: Option<f64>,
}

/// One mp4 box: its four-byte type plus where its content sits in the file.
struct BoxHeader {
    box_type: [u8; 4],
    /// Absolute offset of the box content (header included in the size math).
    content_offset: u64,
    /// Size of the content (header excluded).
    content_size: u64,
}

/// Reads the box header at the current position. Answers `None` at EOF
/// (a clean end of the walk); a declared box size of 1 reads the 64-bit
/// largesize, 0 means "extends to EOF". A header that would run past the
/// file end is a corrupt file, answered as `None` by the caller.
fn read_box_header(
    file: &mut std::fs::File,
    remaining: u64,
) -> std::io::Result<Option<(u64, BoxHeader)>> {
    use std::io::Read;

    if remaining < 8 {
        return Ok(None);
    }
    let mut head = [0u8; 8];
    file.read_exact(&mut head)?;
    let size = u32::from_be_bytes([head[0], head[1], head[2], head[3]]) as u64;
    let box_type = [head[4], head[5], head[6], head[7]];
    if size == 1 {
        if remaining < 16 {
            return Ok(None);
        }
        let mut large = [0u8; 8];
        file.read_exact(&mut large)?;
        let large_size = u64::from_be_bytes(large);
        if large_size < 16 {
            return Ok(None);
        }
        return Ok(Some((
            16,
            BoxHeader {
                box_type,
                content_offset: 16,
                content_size: large_size - 16,
            },
        )));
    }
    if size == 0 {
        // The box extends to EOF (the common trailing-mdat form). Its content
        // is "everything that is left"; the walk skips it without reading.
        return Ok(Some((
            8,
            BoxHeader {
                box_type,
                content_offset: 8,
                content_size: remaining - 8,
            },
        )));
    }
    if size < 8 || size > remaining {
        return Ok(None);
    }
    Ok(Some((
        8,
        BoxHeader {
            box_type,
            content_offset: 8,
            content_size: size - 8,
        },
    )))
}

/// Parses the width/height pair out of the last eight bytes of a `tkhd`
/// payload (16.16 fixed point in every version of the box).
fn tkhd_dimensions(payload: &[u8]) -> Option<(f64, f64)> {
    if payload.len() < 8 {
        return None;
    }
    let tail = &payload[payload.len() - 8..];
    let width = u32::from_be_bytes([tail[0], tail[1], tail[2], tail[3]]) as f64 / 65536.0;
    let height = u32::from_be_bytes([tail[4], tail[5], tail[6], tail[7]]) as f64 / 65536.0;
    Some((width, height))
}

/// Parses the timescale/duration pair out of an `mvhd` payload (versions 0
/// and 1 differ only in the 64-bit timestamps of version 1).
fn mvhd_duration(payload: &[u8]) -> Option<f64> {
    if payload.len() < 20 {
        return None;
    }
    let version = payload[0];
    let (timescale, duration): (u32, u64) = if version == 1 {
        if payload.len() < 32 {
            return None;
        }
        let timescale = u32::from_be_bytes([payload[20], payload[21], payload[22], payload[23]]);
        let duration = u64::from_be_bytes([
            payload[24],
            payload[25],
            payload[26],
            payload[27],
            payload[28],
            payload[29],
            payload[30],
            payload[31],
        ]);
        (timescale, duration)
    } else {
        let timescale = u32::from_be_bytes([payload[12], payload[13], payload[14], payload[15]]);
        let duration =
            u32::from_be_bytes([payload[16], payload[17], payload[18], payload[19]]) as u64;
        (timescale, duration)
    };
    if timescale == 0 {
        return None;
    }
    Some(duration as f64 / timescale as f64)
}

/// Reads the movie header of an mp4/mov file without decoding anything:
/// walks the top-level boxes (which handles moov at the end, the layout the
/// 4K files the bug was observed on are written) and then walks the `moov`
/// children for the duration (`mvhd`) and the first track with nonzero
/// pixel dimensions (`tkhd`; audio tracks carry zeros there). `None` when
/// the file is not a recognizable mp4/mov or carries no dimensions: the
/// frontend then keeps its existing WebKit path, the old behavior.
fn probe_video_header(path: &Path) -> Option<VideoProbe> {
    use std::io::{Read, Seek, SeekFrom};

    let mut file = std::fs::File::open(path).ok()?;
    let file_len = file.metadata().ok()?.len();

    // Top-level walk. `remaining` counts the bytes from the current position
    // to EOF so a declared size can never point past the file end.
    let mut moov: Option<BoxHeader> = None;
    let mut remaining = file_len;
    while remaining >= 8 {
        let offset = file_len - remaining;
        let (header_size, header) = read_box_header(&mut file, remaining).ok()??;
        let total = header_size + header.content_size;
        if header.box_type == *b"moov" {
            moov = Some(BoxHeader {
                content_offset: offset + header_size,
                ..header
            });
            break;
        }
        remaining = remaining.checked_sub(total)?;
        // Seek forward instead of reading: an mdat between ftyp and moov can
        // be gigabytes, and the walk must never touch those bytes.
        file.seek(SeekFrom::Start(offset + total)).ok()?;
    }
    let moov = moov?;

    // The moov children: every declared size is clamped to what the moov
    // actually holds, so a corrupt child cannot walk out of the box.
    let mut duration: Option<f64> = None;
    let mut dims: Option<(f64, f64)> = None;
    let mut child_offset = moov.content_offset;
    let mut child_remaining = moov.content_size;
    while child_remaining >= 8 && (dims.is_none() || duration.is_none()) {
        file.seek(SeekFrom::Start(child_offset)).ok()?;
        let (header_size, header) = read_box_header(&mut file, child_remaining).ok()??;
        let payload_len = header.content_size.min(child_remaining - header_size) as usize;
        let mut payload = vec![0u8; payload_len];
        file.read_exact(&mut payload).ok()?;
        if header.box_type == *b"mvhd" && duration.is_none() {
            duration = mvhd_duration(&payload);
        } else if header.box_type == *b"tkhd" && dims.is_none() {
            let (width, height) = tkhd_dimensions(&payload)?;
            // A video track carries nonzero dimensions; an audio track's
            // tkhd has zeros and the walk keeps looking.
            if width > 0.0 && height > 0.0 {
                dims = Some((width, height));
            }
        }
        let total = header_size + header.content_size;
        child_offset += total;
        child_remaining = child_remaining.checked_sub(total)?;
    }
    let (width, height) = dims?;
    Some(VideoProbe {
        width,
        height,
        duration,
    })
}

/// The frame time for the capture, the same rule the WebKit path follows
/// (`resolveFrameTime` in videoFrame.ts): the default second when it lies
/// inside the video, half of the duration when the video is shorter, and the
/// default when the duration is unknown.
fn poster_frame_time(duration: Option<f64>) -> f64 {
    match duration {
        Some(d) if d > 0.0 && d <= DEFAULT_FRAME_TIME_S => d / 2.0,
        Some(d) if d > DEFAULT_FRAME_TIME_S => DEFAULT_FRAME_TIME_S,
        _ => DEFAULT_FRAME_TIME_S,
    }
}

/// Test seam: the ffmpeg binary the capture runs. Production never sets the
/// variable and the plain `ffmpeg` from the user's PATH runs; the tests point
/// it at stub scripts.
const FFMPEG_ENV: &str = "CHIBI_POSTER_FFMPEG";

fn ffmpeg_program() -> String {
    std::env::var(FFMPEG_ENV).unwrap_or_else(|_| "ffmpeg".to_owned())
}

/// Runs the system ffmpeg to grab one frame as JPEG bytes: `-ss` seeks before
/// the input is opened (fast, close enough for a preview), `image2pipe` +
/// `mjpeg` keep the frame on stdout with no temp file. `ffmpeg_missing` when
/// the binary is not on the machine (the expected graceful case), `io` for a
/// failed spawn, `failed` for an empty frame or a timeout, and the whole run
/// is bounded by [`FFMPEG_CAPTURE_TIMEOUT`].
async fn capture_frame_with_ffmpeg(path: &Path, time_s: f64) -> Result<Vec<u8>, CmdError> {
    let args = [
        "-hide_banner",
        "-loglevel",
        "error",
        "-ss",
        &format!("{time_s}"),
        "-i",
        &path.to_string_lossy(),
        "-frames:v",
        "1",
        "-f",
        "image2pipe",
        "-vcodec",
        "mjpeg",
        "pipe:1",
    ];
    let spawn = tokio::process::Command::new(ffmpeg_program())
        .args(args)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true)
        .spawn();
    let child = match spawn {
        Ok(child) => child,
        // The expected graceful case: ffmpeg is deliberately not bundled, so
        // a machine without it is a distinct outcome, not a crash.
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Err(CmdError::new(
                codes::FFMPEG_MISSING,
                "ffmpeg is not installed; install it to preview 4K videos",
            ));
        }
        Err(e) => {
            return Err(CmdError::new(
                codes::IO,
                format!("ffmpeg spawn failed: {e}"),
            ));
        }
    };
    let output = tokio::time::timeout(FFMPEG_CAPTURE_TIMEOUT, child.wait_with_output())
        .await
        .map_err(|_| CmdError::new(codes::FAILED, "ffmpeg capture timed out"))?
        .map_err(|e| CmdError::new(codes::IO, format!("ffmpeg run failed: {e}")))?;
    if !output.status.success() || output.stdout.is_empty() {
        return Err(CmdError::new(
            codes::FAILED,
            format!("ffmpeg produced no frame (exit {:?})", output.status.code()),
        ));
    }
    Ok(output.stdout)
}

/// The captured frame as a jpeg data URL, the same shape the WebKit capture
/// pipeline puts into the poster cache.
fn jpeg_data_url(bytes: &[u8]) -> String {
    format!(
        "data:image/jpeg;base64,{}",
        base64::engine::general_purpose::STANDARD.encode(bytes)
    )
}

/// The command body behind `capture_video_poster`, separated from the Tauri
/// plumbing for tests (same shape as the other command pairs): probe, then
/// either hand the file back to the frontend (`None`) or grab the frame.
pub(crate) async fn capture_video_poster_impl(path: &Path) -> Result<Option<String>, CmdError> {
    let probe_path = path.to_path_buf();
    let probe = tokio::task::spawn_blocking(move || probe_video_header(&probe_path))
        .await
        .map_err(|e| CmdError::new(codes::FAILED, format!("header probe failed: {e}")))?;
    let Some(probe) = probe else {
        // Not a recognizable mp4/mov (or a file without track dimensions):
        // the frontend keeps its existing WebKit capture path.
        return Ok(None);
    };
    if !is_heavy_video(probe.width, probe.height) {
        return Ok(None);
    }
    let time_s = poster_frame_time(probe.duration);
    let frame = capture_frame_with_ffmpeg(path, time_s).await?;
    Ok(Some(jpeg_data_url(&frame)))
}

/// Tiered poster capture for a video attachment: `None` means a light file
/// (or an unrecognized header) and the frontend uses its existing WebKit
/// seek+capture path; `Some` carries the captured frame as a data URL. A
/// heavy file whose system ffmpeg is absent fails with `ffmpeg_missing` and
/// the frontend answers with the placeholder plus a soft install hint. The
/// path is untrusted input and goes through the attachment-storage gate,
/// same as every other attachment command.
#[tauri::command(rename_all = "camelCase")]
pub async fn capture_video_poster(path: String) -> Result<Option<String>, CmdError> {
    let validated = super::attachments::validate_attachment_path(Path::new(&path))?;
    capture_video_poster_impl(&validated).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Seek, Write};
    use std::path::{Path, PathBuf};

    /// Serializes every test that touches the process-global env seam. A
    /// tokio mutex on purpose: the async tests hold the guard across their
    /// awaits (clippy would reject a std guard held over an await).
    static ENV_GUARD: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

    async fn lock_env() -> tokio::sync::MutexGuard<'static, ()> {
        ENV_GUARD.lock().await
    }

    fn set_ffmpeg(value: &str) {
        // SAFETY: process-global env mutation, serialized by `ENV_GUARD` and
        // restored by the caller before the guard drops.
        unsafe { std::env::set_var(FFMPEG_ENV, value) };
    }

    fn box_bytes(box_type: &[u8; 4], payload: &[u8]) -> Vec<u8> {
        let mut out = Vec::with_capacity(8 + payload.len());
        out.extend_from_slice(&((8 + payload.len()) as u32).to_be_bytes());
        out.extend_from_slice(box_type);
        out.extend_from_slice(payload);
        out
    }

    fn mvhd_payload(timescale: u32, duration: u32) -> Vec<u8> {
        let mut p = vec![0u8; 4];
        p.extend_from_slice(&0u32.to_be_bytes()); // creation
        p.extend_from_slice(&0u32.to_be_bytes()); // modification
        p.extend_from_slice(&timescale.to_be_bytes());
        p.extend_from_slice(&duration.to_be_bytes());
        p
    }

    fn tkhd_payload(width: f64, height: f64) -> Vec<u8> {
        let mut p = vec![0u8; 4]; // version 0 + flags
        p.extend_from_slice(&0u32.to_be_bytes()); // creation
        p.extend_from_slice(&0u32.to_be_bytes()); // modification
        p.extend_from_slice(&1u32.to_be_bytes()); // track id
        p.extend_from_slice(&0u32.to_be_bytes()); // reserved
        p.extend_from_slice(&0u32.to_be_bytes()); // duration
        p.extend_from_slice(&[0u8; 8]); // reserved
        p.extend_from_slice(&[0u8; 2]); // layer
        p.extend_from_slice(&[0u8; 2]); // alternate group
        p.extend_from_slice(&[0u8; 2]); // volume
        p.extend_from_slice(&[0u8; 2]); // reserved
        p.extend_from_slice(&[0u8; 36]); // matrix
        p.extend_from_slice(&((width * 65536.0) as u32).to_be_bytes());
        p.extend_from_slice(&((height * 65536.0) as u32).to_be_bytes());
        p
    }

    /// Writes an ftyp + free + mdat + moov{mvhd, tkhd} file, moov at the end,
    /// the layout the 4K files were observed in.
    fn write_mp4(path: &Path, width: f64, height: f64, timescale: u32, duration: u32) {
        let mut bytes = Vec::new();
        bytes.extend_from_slice(&box_bytes(b"ftyp", b"isom\x00\x00\x02\x00mp41"));
        bytes.extend_from_slice(&box_bytes(b"free", &[0u8; 16]));
        bytes.extend_from_slice(&box_bytes(b"mdat", &[0u8; 64]));
        bytes.extend_from_slice(&box_bytes(
            b"moov",
            &box_bytes(b"mvhd", &mvhd_payload(timescale, duration))
                .iter()
                .chain(box_bytes(b"tkhd", &tkhd_payload(width, height)).iter())
                .copied()
                .collect::<Vec<u8>>(),
        ));
        std::fs::write(path, bytes).unwrap();
    }

    fn temp_file(name: &str) -> PathBuf {
        std::env::temp_dir().join(format!(
            "chibi-poster-{}-{name}",
            uuid::Uuid::new_v4().simple()
        ))
    }

    #[test]
    fn probe_reads_dimensions_and_duration_with_moov_at_the_end() {
        let path = temp_file("probe.mp4");
        write_mp4(&path, 1920.0, 1080.0, 1000, 200_000);
        let probe = probe_video_header(&path).expect("probe");
        assert_eq!(probe.width, 1920.0);
        assert_eq!(probe.height, 1080.0);
        assert_eq!(probe.duration, Some(200.0));
        std::fs::remove_file(&path).unwrap();
    }

    #[test]
    fn probe_skips_a_declared_huge_box_without_reading_it() {
        // A free box declaring 5 GB (sparse: only its header is written)
        // between ftyp and the moov at the end. The walk must seek over it.
        let path = temp_file("sparse.mp4");
        let mut file = std::fs::File::create(&path).unwrap();
        file.write_all(&box_bytes(b"ftyp", b"isom")).unwrap();
        // A 64-bit largesize box header (size == 1) declaring 5 GB of free
        // space, none of it actually written (sparse file).
        file.write_all(&1u32.to_be_bytes()).unwrap();
        file.write_all(b"free").unwrap();
        file.write_all(&5_000_000_000u64.to_be_bytes()).unwrap();
        let moov_offset = 12 + 5_000_000_000u64;
        file.seek(std::io::SeekFrom::Start(moov_offset)).unwrap();
        file.write_all(&box_bytes(
            b"moov",
            &box_bytes(b"tkhd", &tkhd_payload(3840.0, 2160.0)),
        ))
        .unwrap();
        drop(file);
        let probe = probe_video_header(&path).expect("probe");
        assert_eq!(probe.width, 3840.0);
        assert_eq!(probe.height, 2160.0);
        std::fs::remove_file(&path).unwrap();
    }

    #[test]
    fn probe_answers_none_for_a_file_without_a_movie_header() {
        let path = temp_file("plain.bin");
        std::fs::write(&path, b"definitely not an mp4 header").unwrap();
        assert!(probe_video_header(&path).is_none());
        std::fs::remove_file(&path).unwrap();
    }

    #[test]
    fn probe_answers_none_when_only_audio_tracks_are_present() {
        // A tkhd with zero dimensions is an audio track: no video dims, so
        // the file stays on the WebKit path.
        let path = temp_file("audio.mp4");
        write_mp4(&path, 0.0, 0.0, 1000, 200_000);
        assert!(probe_video_header(&path).is_none());
        std::fs::remove_file(&path).unwrap();
    }

    #[test]
    fn heavy_threshold_is_true_4k_only_and_covers_portrait() {
        assert!(!is_heavy_video(1920.0, 1080.0));
        assert!(!is_heavy_video(2560.0, 1440.0));
        assert!(!is_heavy_video(3839.0, 1080.0));
        assert!(is_heavy_video(3840.0, 2160.0));
        assert!(is_heavy_video(3840.0, 1080.0));
        assert!(is_heavy_video(1080.0, 2160.0));
        assert!(is_heavy_video(1080.0, 3840.0));
    }

    #[test]
    fn frame_time_mirrors_the_webkit_rule() {
        assert_eq!(poster_frame_time(Some(200.0)), 10.0);
        assert_eq!(poster_frame_time(Some(8.0)), 4.0);
        assert_eq!(poster_frame_time(Some(10.0)), 5.0);
        assert_eq!(poster_frame_time(None), 10.0);
        assert_eq!(poster_frame_time(Some(0.0)), 10.0);
    }

    #[tokio::test]
    async fn light_file_answers_none_without_running_ffmpeg() {
        let _guard = lock_env().await;
        // The stub points at a path that cannot run: if the light path ever
        // spawned it, the command would fail instead of answering None.
        set_ffmpeg("/nonexistent/ffmpeg-definitely-absent");
        let path = temp_file("light.mp4");
        write_mp4(&path, 1920.0, 1080.0, 1000, 200_000);
        let answer = capture_video_poster_impl(&path).await.unwrap();
        assert_eq!(answer, None);
        std::fs::remove_file(&path).unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn heavy_file_captures_its_frame_through_system_ffmpeg() {
        use std::os::unix::fs::PermissionsExt;

        let _guard = lock_env().await;
        let stub = temp_file("fake-ffmpeg.sh");
        std::fs::write(&stub, "#!/bin/sh\nprintf 'JPEGBYTES'").unwrap();
        std::fs::set_permissions(&stub, std::fs::Permissions::from_mode(0o755)).unwrap();
        set_ffmpeg(stub.to_str().unwrap());

        let path = temp_file("heavy.mp4");
        write_mp4(&path, 3840.0, 2160.0, 1000, 200_000);
        let answer = capture_video_poster_impl(&path).await.unwrap();
        assert_eq!(
            answer.as_deref(),
            Some(
                format!(
                    "data:image/jpeg;base64,{}",
                    base64::engine::general_purpose::STANDARD.encode(b"JPEGBYTES")
                )
                .as_str()
            )
        );
        std::fs::remove_file(&path).unwrap();
        std::fs::remove_file(&stub).unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn heavy_file_with_failing_ffmpeg_fails_with_a_plain_error() {
        use std::os::unix::fs::PermissionsExt;

        let _guard = lock_env().await;
        let stub = temp_file("failing-ffmpeg.sh");
        std::fs::write(&stub, "#!/bin/sh\nexit 1").unwrap();
        std::fs::set_permissions(&stub, std::fs::Permissions::from_mode(0o755)).unwrap();
        set_ffmpeg(stub.to_str().unwrap());

        let path = temp_file("heavy-fail.mp4");
        write_mp4(&path, 3840.0, 2160.0, 1000, 200_000);
        let err = capture_video_poster_impl(&path).await.unwrap_err();
        assert_eq!(err.code, codes::FAILED);
        std::fs::remove_file(&path).unwrap();
        std::fs::remove_file(&stub).unwrap();
    }

    #[tokio::test]
    async fn heavy_file_without_ffmpeg_answers_ffmpeg_missing() {
        let _guard = lock_env().await;
        set_ffmpeg("/nonexistent/ffmpeg-definitely-absent");
        let path = temp_file("heavy-noffmpeg.mp4");
        write_mp4(&path, 3840.0, 2160.0, 1000, 200_000);
        let err = capture_video_poster_impl(&path).await.unwrap_err();
        assert_eq!(err.code, codes::FFMPEG_MISSING);
        std::fs::remove_file(&path).unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn short_heavy_file_seeks_to_half_the_duration() {
        use std::os::unix::fs::PermissionsExt;

        let _guard = lock_env().await;
        // The stub records its argv: a 4 s file must be captured at 2 s, the
        // same clamped time the WebKit path would seek to.
        let argv_file = temp_file("ffmpeg-argv.txt");
        let stub = temp_file("argv-ffmpeg.sh");
        let script = format!(
            "#!/bin/sh\nprintf '%s\\n' \"$@\" > {}\nprintf 'JPEGBYTES'",
            argv_file.display()
        );
        std::fs::write(&stub, script).unwrap();
        std::fs::set_permissions(&stub, std::fs::Permissions::from_mode(0o755)).unwrap();
        set_ffmpeg(stub.to_str().unwrap());

        let path = temp_file("short-heavy.mp4");
        write_mp4(&path, 3840.0, 2160.0, 1000, 4_000);
        capture_video_poster_impl(&path).await.unwrap();
        let argv = std::fs::read_to_string(&argv_file).unwrap();
        assert!(argv.lines().any(|arg| arg == "-ss"));
        assert!(argv.lines().any(|arg| arg == "2"));
        std::fs::remove_file(&path).unwrap();
        std::fs::remove_file(&stub).unwrap();
        std::fs::remove_file(&argv_file).unwrap();
    }
}
