/**
 * Settings screen voice block tests: the app-level Local read-aloud and
 * dictation controls, their immediate persistence through `set_app_settings`,
 * the message speaker reaction and the About card project links. Same harness
 * as settings.test.ts, over MockTransport.
 */
import { flushSync, mount, unmount } from 'svelte';
import { describe, expect, it, vi } from 'vitest';

import MessageActions from '../chat/MessageActions.svelte';
import type { ChatMessage } from '../chat/state.svelte';
import { appSettings } from '../../stores/settings.svelte';
import {
  APP_SETTINGS,
  mock,
  mountScreen,
  q,
  settle,
  target,
} from './settingsTestSupport';

describe('SettingsScreen voice block (app-level, over MockTransport)', () => {
  /** The settings document of the last `set_app_settings` invocation. */
  function lastSavedVoice(): typeof APP_SETTINGS {
    const saved = mock().invocations.filter((i) => i.cmd === 'set_app_settings').pop();
    expect(saved).toBeDefined();
    return (saved!.args as { settings: typeof APP_SETTINGS }).settings;
  }

  it('renders the Voice block with the Local-prefixed rows and five controls', async () => {
    const { instance, el } = mountScreen();
    await settle();

    const voice = q(el, '[data-testid="section-voice"]');
    expect(voice).not.toBeNull();
    // Theme-style block: app-level card between Appearance and the backend
    // dotenv sections.
    expect(voice?.previousElementSibling).toBe(q(el, '[data-testid="section-appearance"]'));

    const labels = [...voice!.querySelectorAll('.row h3')].map((h) => h.textContent?.trim());
    expect(labels).toEqual([
      'Local read aloud',
      'Local read aloud rate',
      'Local read aloud voice',
      'Local dictation language',
      'Local dictation model',
    ]);

    // Toggle defaults to on (the store's serde-defaulted document).
    const toggle = q(el, '[data-testid="control-tts-enabled"]') as HTMLInputElement;
    expect(toggle.checked).toBe(true);

    // Slider bounds and the live rate label.
    const slider = q(el, '[data-testid="control-tts-rate"]') as HTMLInputElement;
    expect(slider.min).toBe('0.5');
    expect(slider.max).toBe('2');
    expect(slider.step).toBe('0.1');
    expect(q(el, '[data-testid="tts-rate-value"]')?.textContent).toContain('1.0');

    // Voice picker leads with System default.
    const voiceSelect = q(el, '[data-testid="control-tts-voice"]') as HTMLSelectElement;
    expect(voiceSelect.value).toBe('');
    expect(voiceSelect.options[0].textContent).toBe('System default');

    // Dictation pickers: language options and model labels with trade-offs.
    const langSelect = q(el, '[data-testid="control-stt-language"]') as HTMLSelectElement;
    expect(Array.from(langSelect.options).map((o) => o.value)).toEqual(['auto', 'en', 'ru']);
    expect(Array.from(langSelect.options).map((o) => o.textContent)).toEqual([
      'Auto-detect',
      'English',
      'Russian',
    ]);
    const modelSelect = q(el, '[data-testid="control-stt-model"]') as HTMLSelectElement;
    expect(modelSelect.value).toBe('base');
    expect(Array.from(modelSelect.options).map((o) => o.textContent)).toEqual([
      'Tiny (75 MB, fastest)',
      'Base (142 MB, default)',
      'Small (466 MB, most accurate)',
    ]);

    // No collision with the cloud dotenv rows: the registry keys stay bare
    // and only the app-level rows carry the Local prefix.
    expect(q(el, '[data-rowkey="TTS_MODEL"]')).not.toBeNull();
    expect(q(el, '[data-rowkey="STT_MODEL"]')).not.toBeNull();
    for (const key of ['TTS_MODEL', 'TTS_VOICE', 'STT_MODEL']) {
      const label = q(el, `[data-rowkey="${key}"]`)?.querySelector('.kkey')?.textContent;
      expect(label).toBe(key);
    }

    unmount(instance);
  });

  it('persists read-aloud changes immediately and toggles the message speaker button without a restart', async () => {
    mock()
      .respondWith('set_app_settings', (args) => (args as { settings: typeof APP_SETTINGS }).settings);
    const { instance, el } = mountScreen();
    await settle();

    const toggle = q(el, '[data-testid="control-tts-enabled"]') as HTMLInputElement;
    toggle.click();
    flushSync();
    const saved = mock().invocations.filter((i) => i.cmd === 'set_app_settings').pop();
    expect((saved?.args as { settings: { ttsEnabled: boolean } }).settings.ttsEnabled).toBe(false);
    await vi.waitFor(() => {
      expect(appSettings.settings?.ttsEnabled).toBe(false);
    });
    flushSync(); // settle the store-driven re-render before the next toggle

    // The action-row speaker reacts to the store without any remount or app
    // restart (same store read as the message action row).
    const message: ChatMessage = {
      id: 'm1',
      role: 'assistant',
      content: 'hello',
      createdAt: 0,
      streaming: false,
      lost: false,
    };
    const actionsEl = target();
    const actions = mount(MessageActions, {
      target: actionsEl,
      props: { message, onhide: () => {}, onforward: () => {} },
    });
    flushSync();
    expect(actionsEl.querySelector('[data-testid="msg-action-speak"]')).toBeNull();

    // Back on: the button reappears live, still no restart. Re-query the
    // toggle: the store-driven re-render may have replaced the input.
    const toggle2 = q(el, '[data-testid="control-tts-enabled"]') as HTMLInputElement;
    toggle2.checked = true;
    toggle2.dispatchEvent(new Event('change', { bubbles: true }));
    flushSync();
    await vi.waitFor(() => {
      expect(appSettings.settings?.ttsEnabled).toBe(true);
    });
    flushSync();
    expect(actionsEl.querySelector('[data-testid="msg-action-speak"]')).not.toBeNull();

    unmount(actions);
    unmount(instance);
  });

  it('persists the rate slider and the dictation pickers on change', async () => {
    mock()
      .respondWith('set_app_settings', (args) => (args as { settings: typeof APP_SETTINGS }).settings);
    const { instance, el } = mountScreen();
    await settle();

    const slider = q(el, '[data-testid="control-tts-rate"]') as HTMLInputElement;
    slider.value = '1.5';
    slider.dispatchEvent(new Event('input', { bubbles: true }));
    slider.dispatchEvent(new Event('change', { bubbles: true }));
    flushSync();
    expect(q(el, '[data-testid="tts-rate-value"]')?.textContent).toContain('1.5');
    expect((lastSavedVoice().ttsRate)).toBe(1.5);

    const langSelect = q(el, '[data-testid="control-stt-language"]') as HTMLSelectElement;
    langSelect.value = 'ru';
    langSelect.dispatchEvent(new Event('change', { bubbles: true }));
    flushSync();
    expect(lastSavedVoice().sttLanguage).toBe('ru');

    const modelSelect = q(el, '[data-testid="control-stt-model"]') as HTMLSelectElement;
    modelSelect.value = 'tiny';
    modelSelect.dispatchEvent(new Event('change', { bubbles: true }));
    flushSync();
    expect(lastSavedVoice().sttModel).toBe('tiny');

    const voiceSelect = q(el, '[data-testid="control-tts-voice"]') as HTMLSelectElement;
    voiceSelect.value = '';
    voiceSelect.dispatchEvent(new Event('change', { bubbles: true }));
    flushSync();
    expect(lastSavedVoice().ttsVoice).toBe('');

    unmount(instance);
  });

  it('hints "will download on first use" only while the picked model is missing on disk', async () => {
    mock()
      .respondWith('set_app_settings', (args) => (args as { settings: typeof APP_SETTINGS }).settings)
      .respond('voice_model_status', [
        { id: 'tiny', path: '/models/ggml-tiny.bin', present: true, size: 1, expectedBytes: 1 },
        { id: 'base', path: '/models/ggml-base.bin', present: false, size: 0, expectedBytes: 1 },
        { id: 'small', path: '/models/ggml-small.bin', present: true, size: 1, expectedBytes: 1 },
      ]);
    const { instance, el } = mountScreen();
    await settle();

    await vi.waitFor(() => {
      expect(q(el, '[data-testid="stt-download-hint"]')?.textContent).toContain('Will download on first use');
    });

    // Switch to a model that is on disk: the hint claims nothing.
    const modelSelect = q(el, '[data-testid="control-stt-model"]') as HTMLSelectElement;
    modelSelect.value = 'tiny';
    modelSelect.dispatchEvent(new Event('change', { bubbles: true }));
    flushSync();
    await vi.waitFor(() => {
      expect(q(el, '[data-testid="stt-download-hint"]')).toBeNull();
    });

    unmount(instance);
  });

  it('opens the About card project links in the system browser', async () => {
    mock().respond('open_external', undefined);
    const { instance, el } = mountScreen();
    await settle();

    const expected = [
      ['settings-link-repository', 'https://github.com/sergio/chibi-desktop'],
      ['settings-link-documentation', 'https://github.com/sergio/chibi-desktop#readme'],
      ['settings-link-issues', 'https://github.com/sergio/chibi-desktop/issues'],
    ] as const;
    for (const [testid, url] of expected) {
      const link = q(el, `[data-testid="${testid}"]`) as HTMLAnchorElement;
      expect(link).not.toBeNull();
      const event = new MouseEvent('click', { bubbles: true, cancelable: true });
      link.dispatchEvent(event);
      flushSync();

      expect(event.defaultPrevented).toBe(true);
      expect(mock().invocations.at(-1)).toEqual({ cmd: 'open_external', args: { url } });
    }

    unmount(instance);
  });

  it('shows no download hint when the model status is unavailable', async () => {
    mock().respond('voice_model_status', new Error('voice_model_status failed'));
    const { instance, el } = mountScreen();
    await settle();

    expect(q(el, '[data-testid="stt-download-hint"]')).toBeNull();

    unmount(instance);
  });
});
