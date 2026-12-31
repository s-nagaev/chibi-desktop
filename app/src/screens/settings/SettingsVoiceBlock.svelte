<script lang="ts">
  /**
   * Voice block of the settings screen (app-level): local read-aloud on the
   * system voices and on-device dictation. Every pref persists immediately
   * through the `appSettings` store (`set_app_settings`), same contract as
   * the theme; the dictation model row hints when the picked model is not on
   * disk yet (`voice_model_status`).
   */
  import { speech } from '../../lib/speech.svelte';
  import { groupVoicesByLanguage } from '../../lib/speech';
  import { appSettings } from '../../stores/settings.svelte';
  import { transport } from '../../transport';
  import type { AppSettings } from '../../transport/types';
  import { sttDownloadHint, sttLanguageOptions, sttModelOptions } from './dictation';

  // Dictation pickers: option lists mirror the Rust engine (settings/dictation.ts).
  const sttLanguageRows = sttLanguageOptions();
  const sttModelRows = sttModelOptions();

  // Voice block (app-level, applied immediately like the theme).
  const ttsEnabled = $derived(appSettings.settings?.ttsEnabled ?? true);
  const ttsRate = $derived(appSettings.settings?.ttsRate ?? 1);
  const ttsVoice = $derived(appSettings.settings?.ttsVoice ?? '');
  const sttLanguage = $derived(appSettings.settings?.sttLanguage ?? 'auto');
  const sttModel = $derived(appSettings.settings?.sttModel ?? 'base');

  // Live download state per model id (`voice_model_status`): null = status
  // unavailable, the row then claims nothing. Refetched when the picked
  // model changes; never starts a download (the dictation pre-flight owns
  // that flow).
  let sttModelPresent = $state<Record<string, boolean> | null>(null);

  async function refreshModelStatus(): Promise<void> {
    try {
      const rows = await transport.invoke('voice_model_status');
      sttModelPresent = Object.fromEntries(rows.map((r) => [r.id, r.present]));
    } catch {
      sttModelPresent = null;
    }
  }

  $effect(() => {
    void sttModel;
    void refreshModelStatus();
  });
  const sttModelHint = $derived(sttDownloadHint(sttModelPresent?.[sttModel]));
  // Live mirror of the slider while dragging; persisted on release.
  let rateUi = $state(1);
  $effect(() => {
    rateUi = ttsRate;
  });
  // Voice picker groups: per-language optgroups so a language (Russian,
  // Polish, ...) is findable without scrolling the flat list; "System
  // default" stays the first option in the markup.
  const voiceGroups = $derived(groupVoicesByLanguage(speech.voices));
  // Voice name → its BCP-47 tag from the rendered groups: the preview then
  // speaks the right language even when the service's name lookup misses.
  const voiceLangByName = $derived.by(() => {
    const map = new Map<string, string>();
    for (const group of voiceGroups) {
      for (const v of group.voices) map.set(v.name, v.lang);
    }
    return map;
  });

  /** Persist one voice pref immediately (app-level prefs apply on the spot,
   * same contract as the theme). */
  async function saveVoicePref(patch: Partial<AppSettings>): Promise<void> {
    const s = appSettings.settings;
    if (!s) return;
    try {
      await appSettings.save({ ...s, ...patch });
    } catch {
      // Voice persistence failing must not block the rest of the screen.
    }
  }

  /** The saved voice name may not be in the current enumeration (voice list
   * loads asynchronously, or the system voice disappeared): keep it visible
   * so the select never silently shows a blank. */
  const savedVoiceMissing = $derived(ttsVoice !== '' && !speech.voices.some((v) => v.name === ttsVoice));
</script>

<section class="section" id="sec-voice" data-testid="section-voice">
  <div class="section-head">
    <div class="section-title-row">
      <span class="section-title">Voice</span>
      <span class="lvl-tag">app-level</span>
    </div>
    <p class="section-desc">Local speech features: read-aloud runs on the system voices (Web Speech API), dictation on an on-device model downloaded on first use. They apply immediately and are never part of the backend configuration.</p>
  </div>
  <div class="card app-card">
    <div class="app-note">Application preference — stored by the desktop app itself, same settings file as the theme. The "Local" prefix keeps these rows apart from the cloud dotenv keys (TTS_MODEL / TTS_VOICE / STT_MODEL).</div>

    <div class="row">
      <div class="label">
        <h3>Local read aloud</h3>
        <p>Speak assistant messages with the system voices. When off, the message speaker button is hidden.</p>
      </div>
      <div class="control">
        <label class="switch">
          <input
            type="checkbox"
            checked={ttsEnabled}
            aria-label="Local read aloud"
            data-testid="control-tts-enabled"
            onchange={(e) => void saveVoicePref({ ttsEnabled: e.currentTarget.checked })}
          />
          <span class="track"></span>
          <span class="thumb"></span>
        </label>
      </div>
    </div>

    <div class="row">
      <div class="label">
        <h3>Local read aloud rate</h3>
        <p>Utterance rate for read-aloud speech (0.5 to 2.0).</p>
      </div>
      <div class="control">
        <div class="rate-control">
          <input
            class="rate-slider"
            type="range"
            min="0.5"
            max="2"
            step="0.1"
            value={ttsRate}
            aria-label="Local read aloud rate"
            data-testid="control-tts-rate"
            oninput={(e) => (rateUi = Number(e.currentTarget.value))}
            onchange={(e) => void saveVoicePref({ ttsRate: Number(e.currentTarget.value) })}
          />
          <span class="rate-value" data-testid="tts-rate-value">{rateUi.toFixed(1)}×</span>
        </div>
      </div>
    </div>

    <div class="row">
      <div class="label">
        <h3>Local read aloud voice</h3>
        <p>System voice for read-aloud; empty picks the system default. Changing the voice plays a short preview in its own language.</p>
      </div>
      <div class="control">
        <select
          class="select"
          aria-label="Local read aloud voice"
          data-testid="control-tts-voice"
          value={ttsVoice}
          onchange={(e) => {
            const name = e.currentTarget.value;
            void saveVoicePref({ ttsVoice: name });
            speech.previewVoice(name, ttsRate, voiceLangByName.get(name));
          }}
        >
          <option value="">System default</option>
          {#if savedVoiceMissing}
            <option value={ttsVoice}>{ttsVoice}</option>
          {/if}
          {#each voiceGroups as group (group.lang)}
            <optgroup label={group.label}>
              {#each group.voices as v (v.voiceURI)}
                <option value={v.name}>{v.name} ({v.lang})</option>
              {/each}
            </optgroup>
          {/each}
        </select>
      </div>
    </div>

    <div class="row">
      <div class="label">
        <h3>Local dictation language</h3>
        <p>Language hint for on-device dictation.</p>
      </div>
      <div class="control">
        <select
          class="select"
          aria-label="Local dictation language"
          data-testid="control-stt-language"
          value={sttLanguage}
          onchange={(e) => void saveVoicePref({ sttLanguage: e.currentTarget.value })}
        >
          {#each sttLanguageRows as opt (opt.value)}
            <option value={opt.value}>{opt.label}</option>
          {/each}
        </select>
      </div>
    </div>

    <div class="row">
      <div class="label">
        <h3>Local dictation model</h3>
        <p>On-device whisper model; downloaded on first use, larger is more accurate.</p>
      </div>
      <div class="control">
        <select
          class="select"
          aria-label="Local dictation model"
          data-testid="control-stt-model"
          value={sttModel}
          onchange={(e) => void saveVoicePref({ sttModel: e.currentTarget.value })}
        >
          {#each sttModelRows as opt (opt.value)}
            <option value={opt.value}>{opt.label}</option>
          {/each}
        </select>
        {#if sttModelHint}
          <p class="stt-hint" data-testid="stt-download-hint">{sttModelHint}</p>
        {/if}
      </div>
    </div>
  </div>
</section>

<style>
  .section {
    margin-bottom: var(--sp-6);
    scroll-margin-top: calc(var(--topbar-h) + var(--sp-4));
  }
  .section-head {
    margin-bottom: var(--sp-3);
  }
  .section-title-row {
    display: flex;
    align-items: baseline;
    gap: var(--sp-3);
    flex-wrap: wrap;
  }
  .section-title {
    font-size: var(--fs-xs);
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.09em;
    color: var(--text-faint);
  }
  .section-desc {
    font-size: var(--fs-xs);
    color: var(--text-secondary);
    line-height: 1.5;
    margin-top: 3px;
  }
  .card {
    background: var(--bg-panel);
    border: 1px solid var(--border);
    border-radius: var(--r-lg);
    overflow: hidden;
  }
  .card.app-card {
    border-style: dashed;
    border-color: var(--border-strong);
  }
  .lvl-tag {
    font-size: 9.5px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.07em;
    padding: 2px 8px;
    border-radius: var(--r-full);
    border: 1px solid var(--accent-ring);
    color: var(--accent-text);
    background: var(--accent-dim);
    white-space: nowrap;
  }
  .app-note {
    font-size: var(--fs-xs);
    color: var(--text-secondary);
    font-style: italic;
    padding: 10px var(--sp-4);
    border-bottom: 1px solid var(--border);
    background: var(--bg-elevated);
  }
  .stt-hint {
    font-size: var(--fs-xs);
    color: var(--text-secondary);
    font-style: italic;
    margin-top: 6px;
  }
  .row {
    display: flex;
    align-items: center;
    gap: var(--sp-4);
    padding: var(--sp-4);
  }
  .row + .row {
    border-top: 1px solid var(--border);
  }
  .row .label {
    min-width: 0;
  }
  .row .label h3 {
    font-size: var(--fs-md);
    font-weight: 550;
    margin-bottom: 2px;
  }
  .row .label p {
    font-size: 11px;
    color: var(--text-secondary);
    line-height: 1.5;
  }
  .row .control {
    margin-left: auto;
    flex: none;
    display: flex;
    gap: var(--sp-2);
    align-items: center;
    flex-wrap: wrap;
  }
  .select {
    appearance: none;
    -webkit-appearance: none;
    padding: 7px 30px 7px 12px;
    /* Chevron drawn as a conic-gradient wedge so it follows theme tokens
       (no color literals in the stylesheet per design-doc §7). */
    background-color: var(--bg-input);
    background-image: conic-gradient(from 135deg at 50% 33%, var(--text-faint) 90deg, transparent 0deg);
    background-repeat: no-repeat;
    background-position: right 12px center;
    background-size: 10px 6px;
    border: 1px solid var(--border-strong);
    border-radius: var(--r-md);
    font-family: var(--font-sans);
    font-size: var(--fs-sm);
    color: var(--text-primary);
    cursor: pointer;
    max-width: 100%;
  }
  .select:hover {
    border-color: var(--text-faint);
  }
  .rate-control {
    display: inline-flex;
    align-items: center;
    gap: var(--sp-3);
  }
  .rate-slider {
    width: 180px;
    accent-color: var(--accent);
    cursor: pointer;
  }
  .rate-value {
    font-family: var(--font-mono);
    font-size: var(--fs-sm);
    color: var(--text-primary);
    min-width: 44px;
    text-align: right;
  }
</style>
