import { afterEach, describe, expect, it, vi } from 'vitest';

import type { MockTransport } from '../transport/mock';
import type { AppSettings } from '../transport/types';
import { FONT_SIZE_MAX, FONT_SIZE_MIN } from './settings.svelte';

const SETTINGS: AppSettings = {
  theme: 'tokyo-night',
  fontSize: 15,
  fontFamily: 'system',
  backendBin: null,
  ttsEnabled: true,
  ttsRate: 1,
  ttsVoice: '',
  sttLanguage: 'auto',
  sttModel: 'base',
  window: { width: 1280, height: 800, maximized: false },
};

/** Fresh transport + store registry per test (the store inits once per module). */
async function fresh(): Promise<{
  transport: MockTransport;
  store: (typeof import('./settings.svelte'))['appSettings'];
  theme: typeof import('../lib/theme');
}> {
  vi.resetModules();
  const [transportMod, storeMod, themeMod] = await Promise.all([
    import('../transport'),
    import('./settings.svelte'),
    import('../lib/theme'),
  ]);
  return {
    transport: transportMod.transport as MockTransport,
    store: storeMod.appSettings,
    theme: themeMod,
  };
}

describe('SettingsStore', () => {
  afterEach(() => {
    localStorage.removeItem('chibi-theme');
    document.documentElement.removeAttribute('data-theme');
    document.documentElement.style.removeProperty('--chibi-font-size');
  });

  it('loads the authoritative settings and applies their theme before anything else paints', async () => {
    const { transport, store, theme } = await fresh();
    transport.respond('get_app_settings', SETTINGS);

    await store.init();
    expect(store.settings?.theme).toBe('tokyo-night');
    expect(document.documentElement.getAttribute('data-theme')).toBe('tokyo-night');
    expect(theme.cachedTheme()).toBe('tokyo-night');
  });

  it('falls back to defaults when the command fails', async () => {
    const { transport, store } = await fresh();
    transport.respond('get_app_settings', new Error('no shell'));
    await store.init();
    expect(store.settings).toEqual({
      theme: 'claude',
      fontSize: 14,
      fontFamily: 'system',
      backendBin: null,
      ttsEnabled: true,
      ttsRate: 1,
      ttsVoice: '',
      sttLanguage: 'auto',
      sttModel: 'base',
      window: { width: 1280, height: 800, maximized: false },
    });
    expect(document.documentElement.getAttribute('data-theme')).toBe('claude');
  });

  it('persists through set_app_settings and re-applies the stored document', async () => {
    const { transport, store, theme } = await fresh();
    transport.respond('get_app_settings', SETTINGS);
    await store.init();

    transport.respond('set_app_settings', { ...SETTINGS, theme: 'dracula', fontSize: 18 });
    const stored = await store.save({ ...SETTINGS, theme: 'dracula', fontSize: 18 });

    expect(stored.theme).toBe('dracula');
    expect(store.settings?.fontSize).toBe(18);
    expect(document.documentElement.getAttribute('data-theme')).toBe('dracula');
    expect(document.documentElement.style.getPropertyValue('--chibi-font-size')).toBe('18px');
    expect(theme.cachedTheme()).toBe('dracula');
    expect(transport.invocations.some((c) => c.cmd === 'set_app_settings')).toBe(true);
  });

  it('keeps the theme vocabulary and bounds in one place', async () => {
    const { theme } = await fresh();
    expect(FONT_SIZE_MIN).toBe(12);
    expect(FONT_SIZE_MAX).toBe(18);
    expect(theme.applyTheme('not-a-theme')).toBe('claude');
    expect(theme.applyTheme('dracula')).toBe('dracula');
  });
});
