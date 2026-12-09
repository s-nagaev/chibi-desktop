/**
 * Option lists for the dictation rows in the settings Voice section.
 *
 * The ids mirror the Rust engine: models are exactly the ids
 * `voice_transcribe::parse_model` accepts (fastest to largest), languages are
 * `auto` plus the two-letter codes `whisper_language` pins. The lists live
 * frontend-side (`transport/types.ts`) so a label or wording change never
 * needs a Rust rebuild; the Rust side keeps validating on save.
 */
import { STT_LANGUAGES, STT_MODELS, type SttLanguage, type SttModel } from '../../transport/types';

export interface SttLanguageOption {
  value: SttLanguage;
  label: string;
}

export interface SttModelOption {
  value: SttModel;
  label: string;
}

const LANGUAGE_LABELS: Record<SttLanguage, string> = {
  auto: 'Auto-detect',
  en: 'English',
  ru: 'Russian',
};

/** Download sizes follow the shipped whisper.cpp GGML files, largest is the
 * accuracy/latency trade-off the label hints at. */
const MODEL_LABELS: Record<SttModel, string> = {
  tiny: 'Tiny (75 MB, fastest)',
  base: 'Base (142 MB, default)',
  small: 'Small (466 MB, most accurate)',
};

/** Language picker rows, `auto` first (the Rust-side default). */
export function sttLanguageOptions(): SttLanguageOption[] {
  return STT_LANGUAGES.map((lang) => ({ value: lang, label: LANGUAGE_LABELS[lang] }));
}

/** Model picker rows, ordered fastest to most accurate, with the shipped
 * default marked in its label. */
export function sttModelOptions(): SttModelOption[] {
  return STT_MODELS.map((model) => ({ value: model, label: MODEL_LABELS[model] }));
}

/** Hint for the model row when the shell reports the selected model is not
 * on disk yet. Unknown status (or present) claims nothing. */
export function sttDownloadHint(present: boolean | undefined): string | null {
  return present === false ? 'Will download on first use.' : null;
}
