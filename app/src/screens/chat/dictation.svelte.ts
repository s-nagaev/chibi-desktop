/**
 * Composer dictation controller (STT chain task 7): mic capture → whisper
 * transcription → composer input insertion. Pure frontend state machine over
 * the typed command surface (`voice_start_capture` / `voice_stop_capture` /
 * `voice_transcribe` / `voice_model_status` / `voice_download_model`): no
 * process, Tauri or file access here, exactly like every other UI module.
 *
 * Phases: idle → recording (live elapsed timer) → transcribing (spinner) →
 * idle. A stop always lands back in idle, errors included, so the button can
 * never wedge in a busy state. The missing-model case offers the existing
 * download flow instead of starting a recording that could never be
 * transcribed; download progress arrives as `voice://stt-model-download`
 * events (the Composer registers the single listener and fans it in here).
 */
import { transport } from '../../transport';
import { errors } from '../../stores/errors.svelte';
import { asCmdError } from '../../transport/types';
import type { SttModelDownloadEvent } from '../../transport/types';

export type DictationPhase = 'idle' | 'recording' | 'transcribing';

/** Human-readable offer the composer renders under the input. */
export const MODEL_MISSING_NOTICE =
  'Whisper model is not downloaded yet. Download it to enable dictation.';

/**
 * Append a transcript at the end of the composer input: whatever the user
 * already typed is preserved, joined with a single separating space; empty
 * (no speech) transcripts insert nothing.
 */
export function appendTranscript(existing: string, text: string): string {
  const transcript = text.trim();
  if (transcript.length === 0) return existing;
  const base = existing.trimEnd();
  return base.length === 0 ? transcript : `${base} ${transcript}`;
}

/** `0:07` style label for the live recording timer. */
export function formatElapsed(totalSeconds: number): string {
  const seconds = Math.max(0, Math.floor(totalSeconds));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

/** Download progress label: a percent once the total is known. */
export function downloadLabel(
  progress: { downloadedBytes: number; totalBytes: number | null } | null,
): string {
  if (!progress) return 'Downloading…';
  if (progress.totalBytes === null || progress.totalBytes <= 0) return 'Downloading…';
  const percent = Math.min(100, Math.floor((100 * progress.downloadedBytes) / progress.totalBytes));
  return `Downloading… ${percent}%`;
}

export class DictationController {
  /** idle → recording → transcribing → idle; `transcribing` swallows clicks. */
  phase = $state<DictationPhase>('idle');
  /** Seconds since the current recording started (live timer). */
  elapsedSeconds = $state(0);
  /** Status line under the composer: notices, never a console-only failure. */
  notice = $state<string | null>(null);
  /** The rendered notice carries a "Download model" action. */
  offerDownload = $state(false);
  /** A model download is running (command accepted or events observed). */
  downloading = $state(false);
  /** Latest observed download progress. */
  downloadProgress = $state<{ downloadedBytes: number; totalBytes: number | null } | null>(null);

  private timer: ReturnType<typeof setInterval> | null = null;
  /** A start is in flight (pre-flight probe + capture open): blocks a
   * concurrent second start that would race past the idle check. */
  private starting = false;

  get busy(): boolean {
    return this.phase !== 'idle';
  }

  /** Click handler: start, or stop + transcribe + insert. */
  async toggle(insert: (text: string) => void): Promise<void> {
    if (this.phase === 'transcribing') return;
    if (this.phase === 'recording') {
      await this.stopAndTranscribe(insert);
      return;
    }
    await this.start();
  }

  private async start(): Promise<void> {
    // No double-start: only idle may open a capture session, and only one
    // start may be in flight (two rapid clicks both observe idle).
    if (this.phase !== 'idle' || this.starting) return;
    this.starting = true;
    try {
      await this.runStart();
    } finally {
      this.starting = false;
    }
  }

  private async runStart(): Promise<void> {
    this.notice = null;
    this.offerDownload = false;
    // Pre-flight: with no model on disk the recording could never be
    // transcribed, so guide to the download instead of capturing a wasted
    // WAV (and skip the TCC prompt while at it). A probe failure must not
    // block capture: transcription reports `model_missing` itself when it
    // really cannot run.
    try {
      const rows = await transport.invoke('voice_model_status');
      if (rows.length > 0 && rows.every((row) => !row.present)) {
        this.offerDownload = true;
        this.notice = MODEL_MISSING_NOTICE;
        return;
      }
    } catch {
      // Fall through to capture; the typed error paths stay in charge.
    }
    try {
      await transport.invoke('voice_start_capture');
      this.phase = 'recording';
      this.elapsedSeconds = 0;
      this.timer = setInterval(() => {
        this.elapsedSeconds += 1;
      }, 1000);
    } catch (err) {
      this.fail('voice_start_capture', err);
    }
  }

  private async stopAndTranscribe(insert: (text: string) => void): Promise<void> {
    if (this.phase !== 'recording') return;
    this.stopTimer();
    this.phase = 'transcribing';
    try {
      const stopped = await transport.invoke('voice_stop_capture');
      const result = await transport.invoke('voice_transcribe', { path: stopped.path });
      const transcript = result.text.trim();
      if (transcript.length === 0) {
        this.notice = 'Nothing recognized.';
      } else {
        insert(transcript);
      }
    } catch (err) {
      const cmdError = asCmdError(err);
      if (cmdError?.code === 'model_missing') {
        // The capture was fine, the model vanished mid-flight (or the
        // pre-flight raced a settings change): offer the download.
        this.offerDownload = true;
        this.notice = MODEL_MISSING_NOTICE;
      } else {
        this.fail('voice_transcribe', err);
      }
    } finally {
      // Stop always resets, errors included: the next click starts a fresh
      // recording instead of a stuck spinner.
      this.phase = 'idle';
    }
  }

  /** Start the offered model download; progress arrives as events. */
  async download(): Promise<void> {
    if (this.downloading) return;
    try {
      const started = await transport.invoke('voice_download_model', {});
      this.downloading = true;
      this.downloadProgress = { downloadedBytes: 0, totalBytes: started.expectedBytes };
    } catch (err) {
      const cmdError = asCmdError(err);
      if (cmdError?.code === 'download_active') {
        // A download is already running; the events will keep us posted.
        this.downloading = true;
        this.downloadProgress = this.downloadProgress ?? { downloadedBytes: 0, totalBytes: null };
      } else {
        this.fail('voice_download_model', err);
      }
    }
  }

  /** `voice://stt-model-download` fan-in (the Composer owns the listener). */
  onDownloadEvent(event: SttModelDownloadEvent): void {
    if (event.state === 'progress') {
      this.downloading = true;
      this.downloadProgress = {
        downloadedBytes: event.downloadedBytes,
        totalBytes: event.totalBytes,
      };
    } else if (event.state === 'done') {
      this.downloading = false;
      this.downloadProgress = null;
      this.offerDownload = false;
      this.notice = 'Whisper model downloaded. Dictation is ready.';
    } else {
      this.downloading = false;
      this.downloadProgress = null;
      this.notice = `Model download failed: ${event.error ?? 'unknown error'}`;
    }
  }

  /** Drop the live timer (composer teardown); leaves the phase untouched. */
  dispose(): void {
    this.stopTimer();
  }

  private fail(cmd: string, err: unknown): void {
    // The typed command errors already carry human-readable messages; the
    // banner is the app-wide notification surface.
    if (!errors.catchCommandFailure(cmd, err)) {
      errors.push('failed', err instanceof Error ? err.message : String(err), cmd);
    }
  }

  private stopTimer(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
