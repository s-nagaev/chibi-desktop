import { beforeEach, describe, expect, it, vi } from 'vitest';

import { transport } from '../../transport';
import type { MockTransport } from '../../transport/mock';
import { errors } from '../../stores/errors.svelte';
import type {
  SttModelDownloadEvent,
  TranscribeResult,
  VoiceModelStatus,
} from '../../transport/types';
import {
  MODEL_MISSING_NOTICE,
  DictationController,
  appendTranscript,
  downloadLabel,
  formatElapsed,
} from './dictation.svelte';

const mock = () => transport as MockTransport;

/** A `CmdError`-shaped rejection the transport can throw from a script. */
function cmdError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code, message });
}

/** Fresh controller with the happy-path command scripts pre-installed. */
function fresh(overrides: {
  status?: VoiceModelStatus[];
  transcript?: string;
} = {}): DictationController {
  const controller = new DictationController();
  mock()
    .respond('voice_model_status', overrides.status ?? [presentModel()])
    .respond('voice_start_capture', { sessionId: 's-1', path: '/tmp/capture.wav' })
    .respond('voice_stop_capture', {
      sessionId: 's-1',
      path: '/tmp/capture.wav',
      durationSeconds: 2,
      sampleCount: 32000,
    })
    .respond('voice_transcribe', {
      text: overrides.transcript ?? 'Hello there',
      languageDetected: 'en',
      durationMs: 90,
      audioSeconds: 2,
      model: 'base',
    })
    .respond('voice_download_model', { model: 'base', expectedBytes: 147951465 });
  return controller;
}

function presentModel(): VoiceModelStatus {
  return { id: 'base', path: '/models/ggml-base.bin', present: true, size: 1, expectedBytes: 2 };
}

function missingModel(): VoiceModelStatus {
  return { id: 'base', path: '/models/ggml-base.bin', present: false, size: 0, expectedBytes: 2 };
}

beforeEach(() => {
  mock().reset();
  // The transport (and with it the script table, the invocation log and the
  // error banner) is a per-file singleton: drop the leftovers every test.
  mock().invocations.length = 0;
  errors.current = null;
});

describe('appendTranscript', () => {
  it('inserts into an empty input as-is', () => {
    expect(appendTranscript('', 'Hello there')).toBe('Hello there');
  });

  it('appends with a single separating space after existing text', () => {
    expect(appendTranscript('Draft:', 'Hello there')).toBe('Draft: Hello there');
  });

  it('collapses trailing whitespace of the draft instead of stacking spaces', () => {
    expect(appendTranscript('Draft:  ', 'Hello')).toBe('Draft: Hello');
  });

  it('trims the transcript edges', () => {
    expect(appendTranscript('Draft:', '  Hello  ')).toBe('Draft: Hello');
  });

  it('keeps the draft untouched when nothing was recognized', () => {
    expect(appendTranscript('Draft:', '   ')).toBe('Draft:');
  });
});

describe('formatElapsed', () => {
  it('renders minutes and zero-padded seconds', () => {
    expect(formatElapsed(0)).toBe('0:00');
    expect(formatElapsed(7)).toBe('0:07');
    expect(formatElapsed(75)).toBe('1:15');
  });
});

describe('downloadLabel', () => {
  it('stays indeterminate without a total and reports percent with one', () => {
    expect(downloadLabel(null)).toBe('Downloading…');
    expect(downloadLabel({ downloadedBytes: 10, totalBytes: null })).toBe('Downloading…');
    expect(downloadLabel({ downloadedBytes: 50, totalBytes: 200 })).toBe('Downloading… 25%');
  });
});

describe('DictationController', () => {
  it('starts a recording on the first click and tracks the elapsed timer', async () => {
    vi.useFakeTimers();
    try {
      const controller = fresh();
      await controller.toggle(() => {});
      expect(controller.phase).toBe('recording');
      expect(mock().invocations.at(-1)?.cmd).toBe('voice_start_capture');
      // The live timer ticks once per second while recording.
      vi.advanceTimersByTime(3000);
      expect(controller.elapsedSeconds).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('opens at most one capture for concurrent clicks while idle', async () => {
    const controller = fresh();
    // Two clicks land before the first one finishes starting: the second
    // must be swallowed by the starting guard, not open a second session.
    await Promise.all([controller.toggle(() => {}), controller.toggle(() => {})]);
    expect(controller.phase).toBe('recording');
    expect(mock().invocations.filter((i) => i.cmd === 'voice_start_capture')).toHaveLength(1);
  });

  it('stops, transcribes and inserts the transcript into the composer', async () => {
    const controller = fresh();
    const inserted: string[] = [];
    await controller.toggle(() => {});
    await controller.toggle((text) => inserted.push(text));
    expect(controller.phase).toBe('idle');
    expect(inserted).toEqual(['Hello there']);
  });

  it('resets to idle even when transcription fails, and reports via the banner', async () => {
    const controller = fresh();
    mock().respond('voice_transcribe', cmdError('transcribe_failed', 'whisper blew up'));
    const inserted: string[] = [];
    await controller.toggle(() => {});
    await controller.toggle((text) => inserted.push(text));
    expect(controller.phase).toBe('idle');
    expect(inserted).toEqual([]);
    expect(errors.current?.code).toBe('transcribe_failed');
    expect(errors.current?.message).toBe('whisper blew up');
    expect(controller.notice).toBeNull();
  });

  it('resets to idle even when stopping the capture itself fails', async () => {
    const controller = fresh();
    mock().respond('voice_stop_capture', cmdError('capture_not_found', 'gone'));
    await controller.toggle(() => {});
    await controller.toggle(() => {});
    expect(controller.phase).toBe('idle');
    expect(errors.current?.code).toBe('capture_not_found');
  });

  it('shows a neutral notice and inserts nothing for an empty transcript', async () => {
    const controller = fresh({ transcript: '   ' });
    const inserted: string[] = [];
    await controller.toggle(() => {});
    await controller.toggle((text) => inserted.push(text));
    expect(controller.phase).toBe('idle');
    expect(inserted).toEqual([]);
    expect(controller.notice).toBe('Nothing recognized.');
    expect(errors.current).toBeNull();
  });

  it('offers the download instead of recording when no model is on disk', async () => {
    const controller = fresh({ status: [missingModel()] });
    await controller.toggle(() => {});
    expect(controller.phase).toBe('idle');
    expect(controller.offerDownload).toBe(true);
    expect(controller.notice).toBe(MODEL_MISSING_NOTICE);
    const cmds = mock().invocations.map((i) => i.cmd);
    expect(cmds).toEqual(['voice_model_status']);
  });

  it('records anyway when at least one model is present', async () => {
    const controller = fresh({ status: [missingModel(), presentModel()] });
    await controller.toggle(() => {});
    expect(controller.phase).toBe('recording');
  });

  it('offers the download when transcription reports model_missing', async () => {
    const controller = fresh();
    mock().respond('voice_transcribe', cmdError('model_missing', 'model file is missing'));
    await controller.toggle(() => {});
    await controller.toggle(() => {});
    expect(controller.phase).toBe('idle');
    expect(controller.offerDownload).toBe(true);
    expect(controller.notice).toBe(MODEL_MISSING_NOTICE);
    expect(errors.current).toBeNull();
  });

  it('runs the download flow from the offer and clears it on the done event', async () => {
    const controller = fresh({ status: [missingModel()] });
    await controller.toggle(() => {});
    await controller.download();
    expect(controller.downloading).toBe(true);
    expect(controller.downloadProgress).toEqual({ downloadedBytes: 0, totalBytes: 147951465 });
    controller.onDownloadEvent({
      model: 'base',
      downloadedBytes: 73975732,
      totalBytes: 147951465,
      state: 'progress',
      error: null,
    });
    expect(controller.downloadProgress?.downloadedBytes).toBe(73975732);
    controller.onDownloadEvent({
      model: 'base',
      downloadedBytes: 147951465,
      totalBytes: 147951465,
      state: 'done',
      error: null,
    });
    expect(controller.downloading).toBe(false);
    expect(controller.offerDownload).toBe(false);
    expect(controller.notice).toBe('Whisper model downloaded. Dictation is ready.');
  });

  it('surfaces a failed download as a notice and recovers the button', async () => {
    const controller = fresh({ status: [missingModel()] });
    await controller.toggle(() => {});
    await controller.download();
    controller.onDownloadEvent({
      model: 'base',
      downloadedBytes: 0,
      totalBytes: null,
      state: 'error',
      error: 'connection reset',
    });
    expect(controller.downloading).toBe(false);
    expect(controller.notice).toBe('Model download failed: connection reset');
    // A dismissed offer can be raised again: the next click re-offers.
    controller.notice = null;
    mock().respond('voice_model_status', [missingModel()]);
    await controller.toggle(() => {});
    expect(controller.offerDownload).toBe(true);
  });

  it('treats download_active as an already-running download', async () => {
    const controller = fresh({ status: [missingModel()] });
    await controller.toggle(() => {});
    mock().respond('voice_download_model', cmdError('download_active', 'busy'));
    await controller.download();
    expect(controller.downloading).toBe(true);
    expect(errors.current).toBeNull();
  });

  it('ignores clicks while transcribing', async () => {
    const controller = fresh();
    // Hold the transcription answer back so the busy phase is observable.
    let release: (value: TranscribeResult | PromiseLike<TranscribeResult>) => void = () => {};
    mock().respondWith(
      'voice_transcribe',
      () =>
        new Promise<TranscribeResult>((resolve) => {
          release = resolve;
        }),
    );
    await controller.toggle(() => {});
    const stopping = controller.toggle(() => {});
    expect(controller.phase).toBe('transcribing');
    // A click during the busy phase must not enqueue another capture round.
    await controller.toggle(() => {});
    // The transcription command runs a microtask after the stop lands; wait
    // for it before releasing the held answer.
    await vi.waitFor(() =>
      expect(mock().invocations.some((i) => i.cmd === 'voice_transcribe')).toBe(true),
    );
    release({
      text: 'late',
      languageDetected: null,
      durationMs: 1,
      audioSeconds: 1,
      model: 'base',
    });
    await stopping;
    expect(controller.phase).toBe('idle');
    expect(mock().invocations.filter((i) => i.cmd === 'voice_start_capture')).toHaveLength(1);
  });

  it('surfaces a failed capture start through the banner and stays idle', async () => {
    const controller = fresh();
    mock().respond(
      'voice_start_capture',
      cmdError('permission_denied', 'Microphone access was denied.'),
    );
    await controller.toggle(() => {});
    expect(controller.phase).toBe('idle');
    expect(errors.current?.code).toBe('permission_denied');
    expect(errors.current?.message).toBe('Microphone access was denied.');
  });

  it('dispose drops the timer without touching the phase', async () => {
    vi.useFakeTimers();
    try {
      const controller = fresh();
      await controller.toggle(() => {});
      controller.dispose();
      vi.advanceTimersByTime(5000);
      expect(controller.phase).toBe('recording');
      expect(controller.elapsedSeconds).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('SttModelDownloadEvent wiring', () => {
  it('type-checks the event payload the composer listens for', () => {
    const event: SttModelDownloadEvent = {
      model: 'base',
      downloadedBytes: 0,
      totalBytes: null,
      state: 'progress',
      error: null,
    };
    expect(event.state).toBe('progress');
  });
});
