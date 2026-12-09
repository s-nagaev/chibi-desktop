/**
 * Read-aloud service on top of the Web Speech API (spike verdict: the
 * WKWebView enumerates voices, fires `onboundary` and cancels cleanly).
 * The reactive singleton (runes demand the `.svelte.ts` module) exposes the
 * `speaking` / `activeId` state the message action row toggles on; the pure
 * markdown extraction lives in `speech.ts`.
 *
 * Two invariants from the spike report shape the implementation:
 * - Voice enumeration is asynchronous and `voiceschanged` intermittently
 *   re-fires with an empty list while synthesis starts, so the first
 *   non-empty enumeration wins and a transient count=0 never clears it.
 * - Every speechSynthesis entry point is routed through the media
 *   scheduler's macrotask (same pattern as the lightbox video and the
 *   playback channel): a synchronous call from a reactive flush can wedge
 *   the WebKit UI thread.
 */
import { playback } from '../stores/playback.svelte';
import { createMediaScheduler } from './mediaScheduler';
import { extractPlainText, previewPhraseFor } from './speech';

const MIN_RATE = 0.5;
const MAX_RATE = 2.0;

export interface SpeakOptions {
  /** Voice name (or voiceURI) from `AppSettings.ttsVoice`; '' = system default. */
  voice?: string;
  /** Speech rate from `AppSettings.ttsRate`, clamped to [0.5, 2.0]. */
  rate?: number;
  /**
   * BCP-47 tag for the utterance when no voice is attached. Without it
   * WebKit defaults a lang-less utterance to en-US and can silently
   * substitute the English system default voice.
   */
  lang?: string;
}

export class SpeechService {
  /** True while an utterance is queued or being spoken. */
  speaking = $state(false);
  /** Message id of the active utterance, null when idle. */
  activeId = $state<string | null>(null);
  /** Cached system voices; only a non-empty enumeration ever fills it. */
  voices = $state<SpeechSynthesisVoice[]>([]);

  #scheduler = createMediaScheduler();
  #started = false;
  #generation = 0;

  /**
   * Idempotent startup: voice-list caching plus the playback collision
   * watcher (any `playback.play()` cancels active speech — one audio owner
   * at a time).
   */
  init(): void {
    if (this.#started) return;
    this.#started = true;
    const synth = window.speechSynthesis;
    if (!synth) return;
    const cacheVoices = (): void => {
      const list = synth.getVoices();
      // First call is empty (async enumeration); a later `voiceschanged`
      // re-emission with count=0 is transient noise during synthesis and
      // must never clear the cache.
      if (list.length > 0) this.voices = list;
    };
    cacheVoices();
    synth.addEventListener('voiceschanged', cacheVoices);
    $effect.root(() => {
      // The first run only records the counter's baseline: a play counted
      // before init must not cancel speech that starts afterwards, only a
      // NEW bump takes the channel away from an active utterance.
      let last = playback.playSeq;
      $effect(() => {
        const seq = playback.playSeq;
        if (seq !== last) {
          last = seq;
          if (seq > 0) this.cancel();
        }
      });
    });
  }

  /**
   * Speak a message: markdown is flattened to plain text first, then the
   * synthesis start is scheduled past the current flush. An utterance
   * already active is replaced (latest wins); a pending schedule is
   * superseded the same way.
   */
  speak(text: string, opts: SpeakOptions = {}, id?: string): void {
    const plain = extractPlainText(text);
    if (!plain) return;
    this.#generation += 1;
    const gen = this.#generation;
    this.speaking = true;
    this.activeId = id ?? null;
    this.#scheduler.schedule(() => this.#start(plain, opts, gen));
  }

  /** Stop speaking and drop any still-pending start (a no-op when idle). */
  cancel(): void {
    this.#generation += 1;
    const gen = this.#generation;
    this.speaking = false;
    this.activeId = null;
    this.#scheduler.schedule(() => {
      if (gen !== this.#generation) return;
      window.speechSynthesis?.cancel();
    });
  }

  /**
   * Voice-picker preview: speak a short sample phrase in the voice's own
   * language (a ru voice hears "Привет, ...", everything unknown falls back
   * to English). Routed through `speak`, so it replaces active read-aloud,
   * is cancelled by any playback start and honours the rate. An empty or
   * unknown name previews the system default.
   *
   * `langOverride` comes from the settings UI, which knows the picked
   * voice's language from the rendered groups: the phrase (and the
   * utterance lang) then never depend on the name lookup succeeding. The
   * lookup only attaches the voice itself.
   */
  previewVoice(voiceName: string, rate?: number, langOverride?: string): void {
    const wanted = voiceName.trim();
    const voice = wanted === '' ? undefined : this.voices.find((v) => v.name === wanted || v.voiceURI === wanted);
    const lang = langOverride ?? voice?.lang ?? 'en';
    this.speak(previewPhraseFor(lang), { voice: voice?.name ?? '', rate, lang });
  }

  #start(plain: string, opts: SpeakOptions, gen: number): void {
    const synth = window.speechSynthesis;
    if (!synth || gen !== this.#generation) return;
    // A fresh utterance replaces whatever the queue still held.
    synth.cancel();
    const utterance = new SpeechSynthesisUtterance(plain);
    utterance.rate = Math.min(MAX_RATE, Math.max(MIN_RATE, opts.rate ?? 1));
    const wanted = opts.voice?.trim() ?? '';
    if (wanted) {
      const voice = this.voices.find((v) => v.name === wanted || v.voiceURI === wanted);
      if (voice) {
        utterance.voice = voice;
        utterance.lang = voice.lang;
      }
    }
    // No voice attached (system default, or the name lookup missed): set
    // the lang explicitly so WebKit cannot silently substitute the English
    // default voice for a lang-less utterance.
    if (utterance.voice === null && opts.lang) utterance.lang = opts.lang;
    // An empty voice setting leaves `voice` unset on purpose: the system
    // default speaks (the spike's default-voice path stays untouched).
    utterance.onend = () => {
      if (gen === this.#generation) this.#finish();
    };
    utterance.onerror = () => {
      if (gen === this.#generation) this.#finish();
    };
    synth.speak(utterance);
  }

  #finish(): void {
    this.speaking = false;
    this.activeId = null;
  }
}

export const speech = new SpeechService();
