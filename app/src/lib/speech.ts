/**
 * Markdown → plain-text extraction for the read-aloud service. The chat
 * transcript stores raw markdown (`message.content`), but speech synthesis
 * must never read markup aloud: fences and their code bodies are dropped
 * (code is not prose), links keep only their label, images keep only their
 * alt text, and the visual-only markers (list bullets, emphasis, heading
 * hashes, quote marks) come off. Pure and framework-free so the tests can
 * target it directly; the reactive speech service imports it.
 */
export function extractPlainText(markdown: string): string {
  const out: string[] = [];
  let inFence = false;
  for (const line of markdown.split(/\r?\n/)) {
    // Fenced code blocks (``` or ~~~): the fence line toggles, the body is
    // dropped entirely.
    if (/^\s{0,3}(```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;

    let text = line;
    // Images first (they are syntactically links with a leading `!`).
    text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');
    // Links keep the label, lose the URL.
    text = text.replace(/\[([^\]]*)\]\(([^)]*)\)/g, '$1');
    // Inline code keeps the content, loses the backticks.
    text = text.replace(/`([^`]*)`/g, '$1');
    // Emphasis: bold/italic/bold-italic, then strike-through. The `_` forms
    // only strip between word characters boundaries so snake_case survives.
    text = text.replace(/(\*\*\*|\*\*|__)(\S(?:[^*]*?\S)?)\1/g, '$2');
    text = text.replace(/\*(\S(?:[^*]*?\S)?)\*/g, '$1');
    text = text.replace(/(?<!\w)_(\S(?:[^_]*?\S)?)_(?!\w)/g, '$1');
    text = text.replace(/~~(\S(?:[^~]*?\S)?)~~/g, '$1');
    // Heading hashes and blockquote marks are visual only.
    text = text.replace(/^\s{0,3}#{1,6}\s+/, '');
    text = text.replace(/^\s{0,3}>\s?/, '');
    // List markers (bullets and ordered) come off, the item text stays.
    text = text.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, '');
    out.push(text);
  }
  // Collapse the gaps the removed blocks left behind, then trim.
  return out
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Native language names for the voice-picker group headers. The picker
 * groups the enumerated system voices by language so a specific language
 * (Russian, Polish, ...) is findable without scrolling the full list; a
 * language missing here degrades to its raw code as the header.
 */
const LANGUAGE_LABELS: Record<string, string> = {
  en: 'English',
  ru: 'Русский',
  pl: 'Polski',
  uk: 'Українська',
  de: 'Deutsch',
  fr: 'Français',
  es: 'Español',
  it: 'Italiano',
  pt: 'Português',
  nl: 'Nederlands',
  cs: 'Čeština',
  ja: '日本語',
  zh: '中文',
  ko: '한국어',
};

/** Base language code of a BCP-47 tag: `ru-RU` and `ru` both give `ru`. */
export function languageBase(lang: string): string {
  return lang.split(/[-_]/)[0]?.toLowerCase() ?? '';
}

/** Group header label: the native name plus the base code (`Русский (ru)`). */
export function voiceLanguageLabel(lang: string): string {
  const base = languageBase(lang);
  const name = LANGUAGE_LABELS[base];
  return name !== undefined ? `${name} (${base})` : base || lang;
}

/** One language group of the voice picker, voices in enumeration order. */
export interface VoiceGroup<V> {
  /** Base language code of every voice in the group (`en`, `ru`, ...). */
  lang: string;
  /** Human label for the optgroup header (`English (en)`). */
  label: string;
  voices: V[];
}

/**
 * Group system voices by their base language for the picker's optgroups.
 * Groups are sorted by language code (stable across enumerations); the
 * voices inside a group keep the system's enumeration order. Every voice
 * keeps its own full tag (`Milena (ru-RU)` renders it on the row).
 */
export function groupVoicesByLanguage<V extends { lang: string }>(voices: readonly V[]): VoiceGroup<V>[] {
  const groups = new Map<string, VoiceGroup<V>>();
  for (const voice of voices) {
    const base = languageBase(voice.lang);
    let group = groups.get(base);
    if (group === undefined) {
      group = { lang: base, label: voiceLanguageLabel(voice.lang), voices: [] };
      groups.set(base, group);
    }
    group.voices.push(voice);
  }
  return [...groups.values()].sort((a, b) => a.lang.localeCompare(b.lang));
}

/**
 * Short preview phrases for the voice picker, keyed by base language: a
 * voice change speaks the sample in the voice's own language so the user
 * hears how it actually sounds. Unknown languages fall back to English.
 */
const PREVIEW_PHRASES: Record<string, string> = {
  en: 'Hello, this is how I sound.',
  ru: 'Привет, вот так я звучу.',
  pl: 'Cześć, tak brzmi mój głos.',
  uk: 'Привіт, так я звучу.',
  de: 'Hallo, so klinge ich.',
  es: 'Hola, esta es mi voz.',
  fr: 'Bonjour, voici ma voix.',
  it: 'Ciao, questa è la mia voce.',
  pt: 'Olá, esta é a minha voz.',
  nl: 'Hallo, dit is hoe ik klink.',
  cs: 'Ahoj, takhle zním.',
  ja: 'こんにちは、これが私の声です。',
  zh: '你好，这就是我的声音。',
  ko: '안녕하세요, 제 목소리입니다.',
};

/** The preview sample phrase for a voice language (English fallback). */
export function previewPhraseFor(lang: string): string {
  const phrase = PREVIEW_PHRASES[languageBase(lang)];
  return phrase ?? PREVIEW_PHRASES.en!;
}
