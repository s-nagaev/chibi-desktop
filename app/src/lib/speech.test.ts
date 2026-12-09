import { describe, expect, it, vi } from 'vitest';

import { extractPlainText, groupVoicesByLanguage, previewPhraseFor } from './speech';
import { SpeechService } from './speech.svelte';
import { playback } from '../stores/playback.svelte';

/** Fake voice shape: real voices always carry `lang`, the fakes may omit it. */
interface FakeVoice {
  name: string;
  voiceURI: string;
  lang?: string;
}

/**
 * jsdom has no speechSynthesis; a minimal fake covers the service surface
 * the tests exercise (voice enumeration, speak, cancel, the voiceschanged
 * listener registry).
 */
class FakeUtterance {
  text: string;
  rate = 1;
  voice: { name: string; voiceURI: string } | null = null;
  lang: string | null = null;
  onend: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(text: string) {
    this.text = text;
  }
}

interface FakeSynth {
  getVoices: ReturnType<typeof vi.fn>;
  addEventListener: ReturnType<typeof vi.fn>;
  cancel: ReturnType<typeof vi.fn>;
  speak: ReturnType<typeof vi.fn>;
  emit: (type: string) => void;
  setVoices: (next: FakeVoice[]) => void;
}

function installSynth(initialVoices: FakeVoice[] = []): FakeSynth {
  const listeners = new Map<string, () => void>();
  let voices: FakeVoice[] = initialVoices;
  const synth = {
    getVoices: vi.fn(() => voices),
    addEventListener: vi.fn((type: string, fn: () => void) => {
      listeners.set(type, fn);
    }),
    cancel: vi.fn(),
    speak: vi.fn(),
    emit(type: string): void {
      listeners.get(type)?.();
    },
    setVoices(next: { name: string; voiceURI: string }[]): void {
      voices = next;
    },
  };
  Object.defineProperty(window, 'speechSynthesis', { value: synth, configurable: true });
  Object.defineProperty(window, 'SpeechSynthesisUtterance', {
    value: FakeUtterance,
    configurable: true,
  });
  return synth as FakeSynth;
}

/** The media scheduler defers speak/cancel past the flush: one macrotask. */
async function afterScheduler(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('extractPlainText', () => {
  it('drops fenced code blocks with their body', () => {
    const md = 'Before\n```python\nprint("hi")\n```\nAfter';
    expect(extractPlainText(md)).toBe('Before\nAfter');
  });

  it('keeps inline code content without the backticks', () => {
    expect(extractPlainText('Run `pnpm test` now.')).toBe('Run pnpm test now.');
  });

  it('keeps the link label and drops the URL', () => {
    expect(extractPlainText('See [the docs](https://example.com) for details.')).toBe(
      'See the docs for details.',
    );
  });

  it('keeps image alt text and drops the URL', () => {
    expect(extractPlainText('Photo: ![a red bike](https://example.com/bike.png)')).toBe(
      'Photo: a red bike',
    );
  });

  it('strips bullet and ordered list markers', () => {
    const md = '- first\n- second\n1. third\n2) fourth';
    expect(extractPlainText(md)).toBe('first\nsecond\nthird\nfourth');
  });

  it('strips emphasis, bold and strike-through markers', () => {
    const md = '**bold** and *italic* and _under_ and ~~gone~~';
    expect(extractPlainText(md)).toBe('bold and italic and under and gone');
  });

  it('keeps snake_case identifiers intact', () => {
    expect(extractPlainText('the app_settings module')).toBe('the app_settings module');
  });

  it('handles a mixed message in one pass', () => {
    const md = [
      '## Summary',
      '',
      'The `deploy` script **failed**:',
      '',
      '```bash',
      'deploy --force',
      '```',
      '',
      '- Check [the log](https://example.com/log)',
      '- ![screenshot](https://example.com/shot.png) shows the _traceback_',
    ].join('\n');
    expect(extractPlainText(md)).toBe(
      'Summary\n\nThe deploy script failed:\n\nCheck the log\nscreenshot shows the traceback',
    );
  });
});

describe('SpeechService', () => {
  it('caches the voice list on voiceschanged and never clears it on a transient count=0', () => {
    const synth = installSynth();
    const service = new SpeechService();
    service.init();
    expect(synth.getVoices).toHaveBeenCalled();
    expect(service.voices).toHaveLength(0);

    synth.setVoices([
      { name: 'Samantha', voiceURI: 'com.apple.speech.synthesis.voice.Samantha' },
      { name: 'Fred', voiceURI: 'com.apple.speech.synthesis.voice.Fred' },
    ]);
    synth.emit('voiceschanged');
    expect(service.voices).toHaveLength(2);

    // The spike quirk: voiceschanged re-fires with an empty list while
    // synthesis starts; the cache must survive it.
    synth.setVoices([]);
    synth.emit('voiceschanged');
    expect(service.voices).toHaveLength(2);
  });

  it('cancel before any speak is a no-op: nothing spoken, state stays idle', async () => {
    const synth = installSynth();
    const service = new SpeechService();
    service.init();

    service.cancel();
    await afterScheduler();

    expect(service.speaking).toBe(false);
    expect(service.activeId).toBeNull();
    expect(synth.speak).not.toHaveBeenCalled();
  });

  it('a cancel before the scheduled start leaves the utterance unspoken', async () => {
    const synth = installSynth();
    const service = new SpeechService();
    service.init();

    service.speak('hello there', {}, 'm1');
    expect(service.speaking).toBe(true);
    service.cancel();
    await afterScheduler();

    expect(synth.speak).not.toHaveBeenCalled();
    expect(service.speaking).toBe(false);
  });

  it('speaks the extracted plain text and resets on end', async () => {
    const synth = installSynth();
    const service = new SpeechService();
    service.init();

    service.speak('Read **this** line.', {}, 'm1');
    await afterScheduler();

    expect(synth.speak).toHaveBeenCalledTimes(1);
    const utterance = synth.speak.mock.calls[0][0] as FakeUtterance;
    expect(utterance.text).toBe('Read this line.');
    expect(service.speaking).toBe(true);

    utterance.onend?.();
    expect(service.speaking).toBe(false);
    expect(service.activeId).toBeNull();
  });

  it('sets the selected voice and leaves utterance.voice unset for the system default', async () => {
    const samantha = { name: 'Samantha', voiceURI: 'com.apple.speech.synthesis.voice.Samantha' };
    const synth = installSynth([samantha]);
    const service = new SpeechService();
    service.init();

    service.speak('explicit voice', { voice: 'Samantha', rate: 1.5 }, 'm1');
    await afterScheduler();
    // A second speak replaces the finished first one (each utterance is
    // awaited so both starts actually run).
    service.speak('system default', { voice: '', rate: 1 }, 'm2');
    await afterScheduler();

    expect(synth.speak).toHaveBeenCalledTimes(2);
    const explicit = synth.speak.mock.calls[0][0] as FakeUtterance;
    const fallback = synth.speak.mock.calls[1][0] as FakeUtterance;
    expect(explicit.voice).toEqual(samantha);
    expect(explicit.rate).toBe(1.5);
    expect(fallback.voice).toBeNull();
    expect(fallback.rate).toBe(1);
  });

  it('a playback.play takes the channel: active speech is cancelled', async () => {
    const synth = installSynth();
    const service = new SpeechService();
    service.init();

    service.speak('being read aloud', {}, 'm1');
    await afterScheduler();
    expect(service.speaking).toBe(true);
    expect(synth.speak).toHaveBeenCalledTimes(1);

    playback.play('file:///audio.mp3', {
      kind: 'audio',
      label: 'track',
      ownerChatId: 'c1',
    });
    // The watcher effect flushes on the microtask queue, then the cancel
    // itself rides the scheduler's macrotask: poll until it landed.
    await vi.waitFor(() => {
      expect(synth.cancel).toHaveBeenCalled();
    });
    await afterScheduler();

    expect(service.speaking).toBe(false);
    expect(service.activeId).toBeNull();
  });
});

describe('voice picker helpers', () => {
  it('previewPhraseFor picks the phrase by base language', () => {
    expect(previewPhraseFor('ru-RU')).toBe('Привет, вот так я звучу.');
    expect(previewPhraseFor('pl')).toBe('Cześć, tak brzmi mój głos.');
    expect(previewPhraseFor('de_DE')).toBe('Hallo, so klinge ich.');
  });

  it('previewPhraseFor covers every LANGUAGE_LABELS language', () => {
    expect(previewPhraseFor('es')).toBe('Hola, esta es mi voz.');
    expect(previewPhraseFor('fr-FR')).toBe('Bonjour, voici ma voix.');
    expect(previewPhraseFor('it')).toBe('Ciao, questa è la mia voce.');
    expect(previewPhraseFor('pt-BR')).toBe('Olá, esta é a minha voz.');
    expect(previewPhraseFor('nl')).toBe('Hallo, dit is hoe ik klink.');
    expect(previewPhraseFor('cs-CZ')).toBe('Ahoj, takhle zním.');
    expect(previewPhraseFor('ja')).toBe('こんにちは、これが私の声です。');
    expect(previewPhraseFor('zh-CN')).toBe('你好，这就是我的声音。');
    expect(previewPhraseFor('ko')).toBe('안녕하세요, 제 목소리입니다.');
  });

  it('previewPhraseFor falls back to English for unknown or empty languages', () => {
    expect(previewPhraseFor('xx-XX')).toBe('Hello, this is how I sound.');
    expect(previewPhraseFor('')).toBe('Hello, this is how I sound.');
  });

  it('groups voices by base language with native labels, sorted by code', () => {
    const groups = groupVoicesByLanguage([
      { name: 'Milena', voiceURI: 'milena', lang: 'ru-RU' },
      { name: 'Samantha', voiceURI: 'samantha', lang: 'en-US' },
      { name: 'Yuri', voiceURI: 'yuri', lang: 'ru-RU' },
      { name: 'Zosia', voiceURI: 'zosia', lang: 'pl-PL' },
    ]);

    expect(groups.map((g) => g.lang)).toEqual(['en', 'pl', 'ru']);
    expect(groups.map((g) => g.label)).toEqual(['English (en)', 'Polski (pl)', 'Русский (ru)']);
    expect(groups[2]!.voices.map((v) => v.name)).toEqual(['Milena', 'Yuri']);
  });

  it('keeps each voice full tag available for the row label', () => {
    const [group] = groupVoicesByLanguage([{ name: 'Milena', voiceURI: 'milena', lang: 'ru-RU' }]);
    expect(group!.voices[0]!.lang).toBe('ru-RU');
  });
});

describe('voice preview', () => {
  it('speaks the sample phrase in the selected voice language', async () => {
    const synth = installSynth([{ name: 'Milena', voiceURI: 'milena', lang: 'ru-RU' }]);
    const service = new SpeechService();
    service.init();

    service.previewVoice('Milena', 1.2);
    await afterScheduler();

    const utterance = synth.speak.mock.calls[0][0] as FakeUtterance;
    expect(utterance.text).toBe('Привет, вот так я звучу.');
    expect(utterance.voice?.name).toBe('Milena');
    expect(utterance.voice?.voiceURI).toBe('milena');
    // The voice's own tag lands on the utterance: WebKit must not fall back
    // to the English default voice.
    expect(utterance.lang).toBe('ru-RU');
    expect(utterance.rate).toBe(1.2);
  });

  it('a langOverride picks the phrase without a name lookup', async () => {
    // No voices enumerated at all: the name lookup cannot resolve anything,
    // the UI-provided language drives both the phrase and the utterance.
    const synth = installSynth([]);
    const service = new SpeechService();
    service.init();

    service.previewVoice('Milena', 1.2, 'ru-RU');
    await afterScheduler();

    const utterance = synth.speak.mock.calls[0][0] as FakeUtterance;
    expect(utterance.text).toBe('Привет, вот так я звучу.');
    expect(utterance.voice).toBeNull();
    expect(utterance.lang).toBe('ru-RU');
    expect(utterance.rate).toBe(1.2);
  });

  it('a langOverride wins for the phrase even when the voice is found', async () => {
    const synth = installSynth([{ name: 'Milena', voiceURI: 'milena', lang: 'ru-RU' }]);
    const service = new SpeechService();
    service.init();

    service.previewVoice('Milena', undefined, 'pl');
    await afterScheduler();

    const utterance = synth.speak.mock.calls[0][0] as FakeUtterance;
    expect(utterance.text).toBe('Cześć, tak brzmi mój głos.');
    expect(utterance.voice?.name).toBe('Milena');
    // The attached voice still pins the utterance lang.
    expect(utterance.lang).toBe('ru-RU');
  });

  it('speak without a voice lands SpeakOptions.lang on the utterance', async () => {
    const synth = installSynth();
    const service = new SpeechService();
    service.init();

    service.speak('system default', { voice: '', lang: 'pl-PL' }, 'm1');
    await afterScheduler();

    const utterance = synth.speak.mock.calls[0][0] as FakeUtterance;
    expect(utterance.voice).toBeNull();
    expect(utterance.lang).toBe('pl-PL');
  });

  it('an unknown voice name previews the system default in English', async () => {
    const synth = installSynth([{ name: 'Milena', voiceURI: 'milena', lang: 'ru-RU' }]);
    const service = new SpeechService();
    service.init();

    service.previewVoice('NoSuchVoice');
    await afterScheduler();

    const utterance = synth.speak.mock.calls[0][0] as FakeUtterance;
    expect(utterance.text).toBe('Hello, this is how I sound.');
    expect(utterance.voice).toBeNull();
  });

  it('an empty name (System default) previews in English without an explicit voice', async () => {
    const synth = installSynth();
    const service = new SpeechService();
    service.init();

    service.previewVoice('');
    await afterScheduler();

    const utterance = synth.speak.mock.calls[0][0] as FakeUtterance;
    expect(utterance.text).toBe('Hello, this is how I sound.');
    expect(utterance.voice).toBeNull();
  });

  it('a video start outside the channel (noteVideoStart) cancels active speech', async () => {
    const synth = installSynth();
    const service = new SpeechService();
    service.init();

    service.speak('being read aloud', {}, 'm1');
    await afterScheduler();
    expect(service.speaking).toBe(true);

    // The lightbox pane and the posters play outside the playback channel;
    // their play event bumps the same collision counter a play() would.
    playback.noteVideoStart();
    await vi.waitFor(() => {
      expect(synth.cancel).toHaveBeenCalled();
    });
    await afterScheduler();

    expect(service.speaking).toBe(false);
    expect(service.activeId).toBeNull();
  });
});
