/**
 * Dictation option mapping for the settings Voice section (dictation.ts):
 * option values mirror the Rust engine (`voice_transcribe.rs` `parse_model`
 * and `whisper_language`), labels are human-readable with the trade-off
 * hint, and the download hint only claims what the shell reported.
 */
import { describe, expect, it } from 'vitest';

import { STT_LANGUAGES, STT_MODELS } from '../../transport/types';
import { sttDownloadHint, sttLanguageOptions, sttModelOptions } from './dictation';

describe('sttLanguageOptions', () => {
  it('covers exactly the shipped language ids with auto first', () => {
    expect(sttLanguageOptions().map((o) => o.value)).toEqual([...STT_LANGUAGES]);
    expect(sttLanguageOptions()[0].value).toBe('auto');
  });

  it('maps ids to human-readable labels, auto-detect included', () => {
    expect(sttLanguageOptions().map((o) => o.label)).toEqual(['Auto-detect', 'English', 'Russian']);
  });
});

describe('sttModelOptions', () => {
  it('offers exactly the model ids parse_model accepts, fastest first', () => {
    // The accepted set lives in voice_transcribe.rs `MODELS`: tiny/base/small.
    expect(sttModelOptions().map((o) => o.value)).toEqual(['tiny', 'base', 'small']);
    expect(sttModelOptions().map((o) => o.value)).toEqual([...STT_MODELS]);
  });

  it('labels carry the size and trade-off, and mark the default', () => {
    const labels = sttModelOptions().map((o) => o.label);
    expect(labels).toEqual(['Tiny (75 MB, fastest)', 'Base (142 MB, default)', 'Small (466 MB, most accurate)']);
    expect(labels.filter((l) => l.includes('default'))).toEqual(['Base (142 MB, default)']);
  });
});

describe('sttDownloadHint', () => {
  it('hints only when the shell reports the model missing', () => {
    expect(sttDownloadHint(false)).toBe('Will download on first use.');
    expect(sttDownloadHint(true)).toBeNull();
    expect(sttDownloadHint(undefined)).toBeNull();
  });
});
