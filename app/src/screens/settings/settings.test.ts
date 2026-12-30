/**
 * Settings screen tests (design-doc §12.4): every scenario drives the screen
 * through the transport interface with a scripted `MockTransport` — load,
 * dirty bar, validation block, conflict banner, save, restart modal, provider
 * filter, conditional reveal. No backend installed, no Tauri shell.
 */
import { flushSync, mount, tick, unmount } from 'svelte';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import SettingsScreen from '../SettingsScreen.svelte';
import MessageActions from '../chat/MessageActions.svelte';
import type { ChatMessage } from '../chat/state.svelte';
import { APP_ROWS, BACKEND_ROWS, SECTIONS, TOTAL_ROWS, sectionById } from './registry';
import { transport } from '../../transport';
import { appSettings } from '../../stores/settings.svelte';
import type { MockTransport } from '../../transport/mock';
import type { KeyValueWire, SettingsSnapshot } from '../../transport/types';

const mock = () => transport as MockTransport;

function target(): HTMLElement {
  document.body.innerHTML = '';
  const div = document.createElement('div');
  document.body.appendChild(div);
  return div;
}

const APP_SETTINGS = {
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
};

function kv(state: 'active' | 'commented' | 'absent', value: string | null, known = true): KeyValueWire {
  return { state, value, known };
}

function snapshot(values: [string, KeyValueWire][], path = '/Users/tester/chibi-bot/settings'): SettingsSnapshot {
  return {
    path,
    existed: true,
    meta: { mtimeMs: 1000, len: 42 },
    values,
    unknownKeys: [],
    missingKeys: [],
    appliedDefaults: [],
  };
}

function seedBase(): void {
  mock()
    .respond('get_connection_state', { state: 'connected', mock: true })
    .respond('get_ready_info', { protocolVersion: 1, commands: [], models: false })
    .respond('get_app_settings', APP_SETTINGS)
    .respond('app_version', '0.1.0')
    .respond('get_backend_info', { mock: true, resolvedProgram: '/usr/bin/chibi-bot', protocolVersion: 1, serverVersion: '0.9.2' })
    .respond('backend_settings_check_conflict', { changed: false, meta: { mtimeMs: 1000, len: 42 } })
    .respond('backend_settings_reload', snapshot([['TEMPERATURE', kv('active', '0.7')]]))
    .respond('reconnect', undefined)
    .respond('shutdown_backend', undefined)
    .respond('set_app_settings', APP_SETTINGS)
    .respond('voice_model_status', [
      { id: 'tiny', path: '/models/ggml-tiny.bin', present: true, size: 1, expectedBytes: 1 },
      { id: 'base', path: '/models/ggml-base.bin', present: true, size: 1, expectedBytes: 1 },
      { id: 'small', path: '/models/ggml-small.bin', present: true, size: 1, expectedBytes: 1 },
    ]);
}

function seedSnapshot(values: [string, KeyValueWire][]): void {
  mock().respond('backend_settings_read', snapshot(values));
}

interface Mounted {
  instance: ReturnType<typeof mount>;
  el: HTMLElement;
}

function mountScreen(): Mounted {
  const el = target();
  const instance = mount(SettingsScreen, { target: el });
  return { instance, el };
}

function q(el: HTMLElement, selector: string): HTMLElement | null {
  return el.querySelector(selector);
}

async function settle(): Promise<void> {
  await vi.waitFor(() => {
    expect(q(document.body, '[data-testid="settings-path"]')?.textContent).toContain('chibi-bot/settings');
  });
  flushSync();
}

beforeEach(() => {
  mock().reset();
  seedBase();
  seedSnapshot([]);
});

describe('SettingsScreen (UI-level, over MockTransport)', () => {
  it('loads the snapshot and renders the 11 backend sections with counts and app cards', async () => {
    seedSnapshot([
      ['OPENAI_API_KEY', kv('active', 'sk-test')],
      ['TEMPERATURE', kv('active', '1.0')],
    ]);
    const { instance, el } = mountScreen();
    await settle();

    for (const id of [
      'providers',
      'compat',
      'routing',
      'behavior',
      'capabilities',
      'memory',
      'storage',
      'search',
      'imagegen',
      'scheduler',
      'advanced',
    ]) {
      expect(q(el, `[data-testid="section-${id}"]`)).not.toBeNull();
      // The compat chip follows the mockup's instance format, not "keys ·".
      if (id !== 'compat') expect(q(el, `[data-testid="count-${id}"]`)?.textContent).toContain('keys ·');
    }
    // The compat section sits at the mockup position: right after Providers,
    // not appended last.
    expect(q(el, '[data-testid="section-compat"]')?.previousElementSibling).toBe(
      q(el, '[data-testid="section-providers"]'),
    );
    // Sidebar nav carries the 11 backend sections plus 4 app-level links.
    expect(el.querySelectorAll('.settings-nav .nav-link').length).toBe(15);
    // Provenance parity with the mockup (design/ui-mockup/settings.html):
    // the compat group placeholder stays out of the row counts, so the
    // constants pin at 106 backend keys + 2 app-level controls = 108 rows.
    expect(BACKEND_ROWS).toBe(106);
    expect(APP_ROWS).toBe(2);
    expect(TOTAL_ROWS).toBe(108);
    // The compat nav chip counts instances, not registry rows.
    const navLinks = [...el.querySelectorAll('.settings-nav .nav-link')];
    const compatNav = navLinks.find((b) => b.textContent?.includes('Compatible providers'));
    expect(compatNav?.querySelector('.nav-count')?.textContent).toBe('0');
    // Empty draft: the section header chip shows the mockup's zero state.
    expect(q(el, '[data-testid="count-compat"]')?.textContent).toContain('0 instances · 0 configured');

    // The seeded key is marked "set"; TEMPERATURE at its default is not.
    const openaiRow = q(el, '[data-testid="row-OPENAI_API_KEY"]');
    expect(openaiRow?.classList.contains('is-set')).toBe(true);
    expect(openaiRow?.querySelector('.set-chip')).not.toBeNull();
    const tempRow = q(el, '[data-testid="row-TEMPERATURE"]');
    expect(tempRow?.classList.contains('is-set')).toBe(false);

    unmount(instance);
  });

  it('registers the backend StepFun key in the providers section', () => {
    const providers = sectionById('providers');
    expect(providers).toBeDefined();
    const stepfun = providers?.keys.find((d) => d.k === 'STEPFUN_API_KEY');
    expect(stepfun).toBeDefined();
    expect(stepfun?.kind).toBe('secret');
    // The mockup SECTIONS mirror stays key-for-key with the registry.
    expect(SECTIONS.find((s) => s.id === 'providers')?.keys.some((d) => d.k === 'STEPFUN_API_KEY')).toBe(true);
  });

  it('never shows retired keys and never transmits them on save', async () => {
    seedSnapshot([
      ['MAX_CONVERSATION_AGE_MINUTES', kv('active', '99999', false)],
      ['TELEGRAM_BOT_TOKEN', kv('active', 'tok', false)],
      // Telegram section 13 key, still generated by the first-run template.
      ['BOT_NAME', kv('active', 'Chibi', false)],
      // Telegram-era UI keys the owner removed from the mockup entirely; the
      // vendored template emits them on every first run (template lines
      // 269/272/275/516), so each must stay out of the "Other keys" card.
      ['PUBLIC_MODE', kv('active', 'false', false)],
      ['HIDE_MODELS', kv('active', 'false', false)],
      ['HIDE_IMAGINE', kv('active', 'false', false)],
      ['IMAGE_GENERATIONS_WHITELIST', kv('active', '', false)],
      ['SOME_LEGACY_KEY', kv('active', 'legacy', false)],
      ['OPENAI_API_KEY', kv('active', 'sk-test')],
    ]);
    mock().respond('backend_settings_save', snapshot([['TEMPERATURE', kv('active', '0.9')]]));
    const { instance, el } = mountScreen();
    await settle();

    const retired = [
      'MAX_CONVERSATION_AGE_MINUTES',
      'TELEGRAM_BOT_TOKEN',
      'BOT_NAME',
      'PUBLIC_MODE',
      'HIDE_MODELS',
      'HIDE_IMAGINE',
      'IMAGE_GENERATIONS_WHITELIST',
    ];
    for (const key of retired) {
      expect(el.querySelector(`[data-testid="row-${key}"]`)).toBeNull();
    }
    // The retired keys never render anywhere on the screen, including the
    // read-only "other keys" card (the lossless engine preserves them Rust-side).
    for (const key of retired) {
      expect(document.body.textContent).not.toContain(key);
    }
    // The card still surfaces genuinely unknown, non-retired keys.
    const other = q(el, '[data-testid="other-keys"]');
    expect(other).not.toBeNull();
    expect(other?.textContent).toContain('SOME_LEGACY_KEY');
    for (const key of retired) {
      expect(other?.textContent).not.toContain(key);
    }

    // Saving a registry edit passes only registry keys through: the retired
    // key is not transmitted anywhere (preservation is engine-side).
    const tempInput = q(el, '[data-testid="control-TEMPERATURE"]') as HTMLInputElement;
    tempInput.value = '0.9';
    tempInput.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    (q(el, '[data-testid="save-btn"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      const saves = mock().invocations.filter((c) => c.cmd === 'backend_settings_save');
      expect(saves.length).toBeGreaterThanOrEqual(1);
      const edits = (saves[saves.length - 1].args as { request: { edits: { key: string }[] } }).request.edits;
      expect(edits.map((e) => e.key)).toEqual(['TEMPERATURE']);
    });

    unmount(instance);
  });

  it('honors the owner-fixed defaults (filesystem/MCP on, local/redis-only storage)', async () => {
    const { instance, el } = mountScreen();
    await settle();

    for (const key of ['FILESYSTEM_ACCESS', 'ENABLE_MCP_SSE', 'ENABLE_MCP_STDIO', 'ENABLE_MCP_REST']) {
      const box = q(el, `[data-testid="control-${key}"]`) as HTMLInputElement;
      expect(box?.checked).toBe(true);
    }
    const storageSelect = q(el, '[data-testid="control-STORAGE_MODE"]') as HTMLSelectElement;
    expect(storageSelect).not.toBeNull();
    const storageOptions = Array.from(storageSelect.options).map((o) => o.value);
    expect(storageOptions).toEqual(['local', 'redis']);
    expect(storageOptions).not.toContain('dynamodb');

    unmount(instance);
  });

  it('marks the screen dirty on edit, saves the changed key and offers restart', async () => {
    seedSnapshot([['TEMPERATURE', kv('active', '1.0')]]);
    mock().respond('backend_settings_save', snapshot([['TEMPERATURE', kv('active', '0.7')]]));
    const { instance, el } = mountScreen();
    await settle();

    expect(q(el, '[data-testid="save-bar"]')?.classList.contains('visible')).toBe(false);

    const tempInput = q(el, '[data-testid="control-TEMPERATURE"]') as HTMLInputElement;
    tempInput.value = '0.7';
    tempInput.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();

    expect(q(el, '[data-testid="save-bar"]')?.classList.contains('visible')).toBe(true);
    expect(q(el, '[data-testid="dirty-count"]')?.textContent).toContain('1 changed');

    (q(el, '[data-testid="save-btn"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(q(el, '[data-testid="restart-modal"]')).not.toBeNull();
    });

    const saves = mock().invocations.filter((c) => c.cmd === 'backend_settings_save');
    expect(saves.length).toBeGreaterThanOrEqual(1);
    expect(saves[saves.length - 1].args).toEqual({
      request: { edits: [{ key: 'TEMPERATURE', value: '0.7' }], force: false },
    });

    const reconnectsBefore = mock().invocations.filter((c) => c.cmd === 'reconnect').length;
    (q(el, '[data-testid="restart-now"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(mock().invocations.filter((c) => c.cmd === 'reconnect').length).toBe(reconnectsBefore + 1);
    });
    expect(q(el, '[data-testid="restart-modal"]')).toBeNull();

    unmount(instance);
  });

  it('blocks the save while a value is invalid and shows the per-key error', async () => {
    seedSnapshot([['TEMPERATURE', kv('active', '1.0')]]);
    const { instance, el } = mountScreen();
    await settle();

    const tempInput = q(el, '[data-testid="control-TEMPERATURE"]') as HTMLInputElement;
    tempInput.value = 'abc';
    tempInput.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();

    expect(q(el, '[data-testid="err-TEMPERATURE"]')?.textContent).toContain('Must be a number');

    const savesBefore = mock().invocations.filter((c) => c.cmd === 'backend_settings_save').length;
    (q(el, '[data-testid="save-btn"]') as HTMLButtonElement).click();
    flushSync();
    expect(mock().invocations.filter((c) => c.cmd === 'backend_settings_save').length).toBe(savesBefore);
    expect(q(el, '[data-testid="restart-modal"]')).toBeNull();

    // Range violation on an int key.
    const retries = q(el, '[data-testid="control-RETRIES"]') as HTMLInputElement;
    retries.value = '99';
    retries.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    expect(q(el, '[data-testid="err-RETRIES"]')?.textContent).toContain('Maximum is 10');

    unmount(instance);
  });

  it('shows the disk-conflict banner on a changed_on_disk rejection and forces the retry after "Keep my changes"', async () => {
    seedSnapshot([['TEMPERATURE', kv('active', '1.0')]]);
    const { instance, el } = mountScreen();
    await settle();

    const err = Object.assign(new Error('conflict'), { code: 'changed_on_disk', message: 'settings changed on disk' });
    const savesBefore = mock().invocations.filter((c) => c.cmd === 'backend_settings_save').length;
    mock().respond('backend_settings_save', err);

    const tempInput = q(el, '[data-testid="control-TEMPERATURE"]') as HTMLInputElement;
    tempInput.value = '0.7';
    tempInput.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    (q(el, '[data-testid="save-btn"]') as HTMLButtonElement).click();

    await vi.waitFor(() => {
      expect(q(el, '[data-testid="disk-banner"]')).not.toBeNull();
    });
    expect(q(el, '[data-testid="restart-modal"]')).toBeNull();

    // Keep my changes: banner closes, the next save carries force: true.
    (q(el, '[data-testid="keep-mine"]') as HTMLButtonElement).click();
    flushSync();
    expect(q(el, '[data-testid="disk-banner"]')).toBeNull();

    mock().respond('backend_settings_save', snapshot([['TEMPERATURE', kv('active', '0.7')]]));
    (q(el, '[data-testid="save-btn"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      const saves = mock().invocations.filter((c) => c.cmd === 'backend_settings_save');
      expect(saves.length).toBe(savesBefore + 2);
      expect(saves[saves.length - 1].args).toEqual({
        request: { edits: [{ key: 'TEMPERATURE', value: '0.7' }], force: true },
      });
    });

    unmount(instance);
  });

  it('raises the banner from check_conflict and rebuilds the draft on "Reload from disk"', async () => {
    seedSnapshot([['TEMPERATURE', kv('active', '1.0')]]);
    mock().respond('backend_settings_check_conflict', { changed: true, meta: { mtimeMs: 2000, len: 43 } });
    const { instance, el } = mountScreen();
    await vi.waitFor(() => {
      expect(q(document.body, '[data-testid="disk-banner"]')).not.toBeNull();
    });

    const reloadsBefore = mock().invocations.filter((c) => c.cmd === 'backend_settings_reload').length;
    (q(el, '[data-testid="reload-disk"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      // Reload resolves to a fresh snapshot (scripted above with TEMPERATURE 0.7),
      // the banner closes and the new value is both draft and saved (clean bar).
      expect(q(el, '[data-testid="disk-banner"]')).toBeNull();
      expect(mock().invocations.filter((c) => c.cmd === 'backend_settings_reload').length).toBe(reloadsBefore + 1);
    });
    flushSync();
    expect(q(el, '[data-testid="save-bar"]')?.classList.contains('visible')).toBe(false);
    expect((q(el, '[data-testid="control-TEMPERATURE"]') as HTMLInputElement).value).toBe('0.7');

    unmount(instance);
  });

  it('keeps compatible-provider keys out of the other-keys card', async () => {
    seedSnapshot([
      ['OPENAICOMPATIBLE_LMSTUDIO_API_KEY', kv('active', 'sk-local', false)],
      ['OPENAICOMPATIBLE_LMSTUDIO_URL', kv('active', 'http://localhost:1234/v1', false)],
      ['ANTHROPICCOMPATIBLE_PROXY_API_KEY', kv('active', 'sk-ant', false)],
      // URL-only orphan: no card claims it, so it must surface as an
      // "Other keys" row instead of vanishing from the UI.
      ['OPENAICOMPATIBLE_ORPHAN_URL', kv('active', 'http://localhost:9999/v1', false)],
      ['SOME_LEGACY_KEY', kv('active', 'legacy', false)],
      ['OPENAI_API_KEY', kv('active', 'sk-test')],
    ]);
    const { instance, el } = mountScreen();
    await settle();

    // Every instance would otherwise appear twice (editable card + stale
    // read-only row); the compat keys belong to the compat section instead.
    const other = q(el, '[data-testid="other-keys"]');
    expect(other).not.toBeNull();
    expect(other?.textContent).toContain('SOME_LEGACY_KEY');
    // Orphan compat keys stay visible: no derived instance consumes them.
    expect(other?.textContent).toContain('OPENAICOMPATIBLE_ORPHAN_URL');
    // Consumed keys (name with a live API key) stay out of the card.
    expect(other?.textContent).not.toContain('OPENAICOMPATIBLE_LMSTUDIO_API_KEY');
    expect(other?.textContent).not.toContain('OPENAICOMPATIBLE_LMSTUDIO_URL');
    expect(other?.textContent).not.toContain('ANTHROPICCOMPATIBLE_PROXY_API_KEY');

    unmount(instance);
  });

  it('renders compatible-provider cards and blocks an invalid save (compat UI smoke)', async () => {
    seedSnapshot([
      ['OPENAICOMPATIBLE_LMSTUDIO_API_KEY', kv('active', 'sk-local')],
      ['OPENAICOMPATIBLE_LMSTUDIO_URL', kv('active', 'http://localhost:1234/v1')],
    ]);
    mock().respond(
      'backend_settings_save',
      snapshot([
        ['OPENAICOMPATIBLE_LMSTUDIO_API_KEY', kv('active', 'sk-local')],
        ['OPENAICOMPATIBLE_LMSTUDIO_URL', kv('active', 'http://localhost:1234/v1')],
        ['ANTHROPICCOMPATIBLE_PROXY_API_KEY', kv('active', 'sk-ant')],
      ]),
    );
    const { instance, el } = mountScreen();
    await settle();

    // The standalone section renders the derived card with its env-key chips.
    expect(q(el, '[data-testid="section-compat"]')).not.toBeNull();
    expect(q(el, '[data-testid="count-compat"]')?.textContent).toContain('1 instances · 1 configured');
    expect((q(el, '[data-testid="compat-name-0"]') as HTMLInputElement).value).toBe('LMSTUDIO');
    expect(q(el, '[data-testid="compat-chip-0-apikey"]')?.textContent).toBe('OPENAICOMPATIBLE_LMSTUDIO_API_KEY');
    expect(q(el, '[data-testid="compat-chip-0-url"]')?.textContent).toBe('OPENAICOMPATIBLE_LMSTUDIO_URL');

    // The card filter works over name + URL + type.
    const filter = q(el, '[data-testid="compat-filter"]') as HTMLInputElement;
    filter.value = 'no-such-instance';
    filter.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    expect(q(el, '[data-testid="compat-card-0"]')).toBeNull();
    expect(q(el, '[data-testid="compat-no-match"]')).not.toBeNull();
    filter.value = '';
    filter.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();

    // "+ Add provider" appends a focused empty card; the bar counts the
    // instance list as one dirty unit.
    (q(el, '[data-testid="compat-add"]') as HTMLButtonElement).click();
    flushSync();
    expect(q(el, '[data-testid="compat-card-1"]')).not.toBeNull();
    // Regression (review issue 1): the new card is the last of a non-empty
    // list, so focus must land on compat-name-1, not stay on the add button.
    await tick();
    expect(document.activeElement).toBe(q(el, '[data-testid="compat-name-1"]'));
    expect(q(el, '[data-testid="save-bar"]')?.classList.contains('visible')).toBe(true);
    expect(q(el, '[data-testid="dirty-count"]')?.textContent).toContain('1 changed');

    // Name the new card (a named card with no key is no longer ignored).
    (q(el, '[data-testid="compat-name-1"]') as HTMLInputElement).value = 'PROXY';
    (q(el, '[data-testid="compat-name-1"]') as HTMLInputElement).dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();

    // The empty key blocks the save: no transport call, visible error.
    const savesBefore = mock().invocations.filter((c) => c.cmd === 'backend_settings_save').length;
    (q(el, '[data-testid="save-btn"]') as HTMLButtonElement).click();
    flushSync();
    expect(mock().invocations.filter((c) => c.cmd === 'backend_settings_save').length).toBe(savesBefore);
    expect(q(el, '[data-testid="compat-err-1-key"]')?.textContent).toContain('API key is required');

    // Finish the card as an anthropic instance; the save projects its keys.
    const type = q(el, '[data-testid="compat-type-1"]') as HTMLSelectElement;
    type.value = 'anthropic';
    type.dispatchEvent(new Event('change', { bubbles: true }));
    (q(el, '[data-testid="compat-apikey-1"]') as HTMLInputElement).value = 'sk-ant';
    (q(el, '[data-testid="compat-apikey-1"]') as HTMLInputElement).dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();

    (q(el, '[data-testid="save-btn"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(q(el, '[data-testid="restart-modal"]')).not.toBeNull();
    });
    const saves = mock().invocations.filter((c) => c.cmd === 'backend_settings_save');
    expect((saves[saves.length - 1].args as { request: { edits: { key: string; value: string }[] } }).request.edits).toEqual([
      { key: 'ANTHROPICCOMPATIBLE_PROXY_API_KEY', value: 'sk-ant' },
    ]);

    unmount(instance);
  });

  it('focuses the name field of the first card added to an empty compat list', async () => {
    seedSnapshot([]);
    const { instance, el } = mountScreen();
    await settle();

    expect(q(el, '[data-testid="compat-card-0"]')).toBeNull();

    // Regression (review issue 1): with the list empty, the appended card sits
    // at index 0 and its name field must receive the focus (the old code read
    // the list length after the model update and targeted a missing index 1).
    (q(el, '[data-testid="compat-add"]') as HTMLButtonElement).click();
    flushSync();
    expect(q(el, '[data-testid="compat-card-0"]')).not.toBeNull();
    await tick();
    expect(document.activeElement).toBe(q(el, '[data-testid="compat-name-0"]'));
    expect(document.activeElement).not.toBe(q(el, '[data-testid="compat-add"]'));

    unmount(instance);
  });

  it('jumps the focus to the offending compat field when a card blocks the save', async () => {
    seedSnapshot([['OPENAICOMPATIBLE_LMSTUDIO_API_KEY', kv('active', 'sk-local')]]);
    const { instance, el } = mountScreen();
    await settle();

    // A second card with an invalid name blocks the save on the name field.
    (q(el, '[data-testid="compat-add"]') as HTMLButtonElement).click();
    flushSync();
    const name = q(el, '[data-testid="compat-name-1"]') as HTMLInputElement;
    name.value = 'BAD NAME';
    name.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();

    const savesBefore = mock().invocations.filter((c) => c.cmd === 'backend_settings_save').length;
    (q(el, '[data-testid="save-btn"]') as HTMLButtonElement).click();
    flushSync();
    expect(mock().invocations.filter((c) => c.cmd === 'backend_settings_save').length).toBe(savesBefore);
    expect(q(el, '[data-testid="compat-err-1-name"]')?.textContent).toContain('Only letters, digits');
    await tick();
    expect(document.activeElement).toBe(q(el, '[data-testid="compat-name-1"]'));

    // Fixing the name moves the block to the empty API-key field of the same
    // card: the jump follows the first bad field in card order.
    name.value = 'PROXY';
    name.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    (q(el, '[data-testid="save-btn"]') as HTMLButtonElement).click();
    flushSync();
    await tick();
    expect(document.activeElement).toBe(q(el, '[data-testid="compat-apikey-1"]'));
    expect(q(el, '[data-testid="compat-err-1-key"]')?.textContent).toContain('API key is required');

    unmount(instance);
  });

  it('removes an instance card as one dirty unit and comments its keys out on save', async () => {
    seedSnapshot([
      ['OPENAICOMPATIBLE_LMSTUDIO_API_KEY', kv('active', 'sk-local')],
      ['OPENAICOMPATIBLE_LMSTUDIO_URL', kv('active', 'http://localhost:1234/v1')],
    ]);
    mock().respond('backend_settings_save', snapshot([]));
    const { instance, el } = mountScreen();
    await settle();

    expect(q(el, '[data-testid="compat-card-0"]')).not.toBeNull();
    (q(el, '[data-testid="compat-delete-0"]') as HTMLButtonElement).click();
    flushSync();

    expect(q(el, '[data-testid="compat-card-0"]')).toBeNull();
    expect(q(el, '[data-testid="save-bar"]')?.classList.contains('visible')).toBe(true);
    expect(q(el, '[data-testid="dirty-count"]')?.textContent).toContain('1 changed');
    // Zero instances: the header chip shows the mockup's empty state.
    expect(q(el, '[data-testid="count-compat"]')?.textContent).toContain('0 instances · 0 configured');

    (q(el, '[data-testid="save-btn"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(q(el, '[data-testid="restart-modal"]')).not.toBeNull();
    });
    const saves = mock().invocations.filter((c) => c.cmd === 'backend_settings_save');
    expect((saves[saves.length - 1].args as { request: { edits: { key: string; value: string | null }[] } }).request.edits).toEqual([
      { key: 'OPENAICOMPATIBLE_LMSTUDIO_API_KEY', value: null },
      { key: 'OPENAICOMPATIBLE_LMSTUDIO_URL', value: null },
    ]);

    unmount(instance);
  });

  it('refreshes the routing combo options on rename/type-switch/delete and saves a picked instance', async () => {
    seedSnapshot([
      ['DEFAULT_PROVIDER', kv('active', 'melious')],
      ['OPENAICOMPATIBLE_LMSTUDIO_API_KEY', kv('active', 'sk-local')],
    ]);
    mock().respond(
      'backend_settings_save',
      snapshot([
        ['DEFAULT_PROVIDER', kv('active', 'GATEWAY')],
        ['ANTHROPICCOMPATIBLE_GATEWAY_API_KEY', kv('active', 'sk-local')],
      ]),
    );
    const { instance, el } = mountScreen();
    await settle();

    const def = q(el, '[data-testid="control-DEFAULT_PROVIDER"]') as HTMLSelectElement;
    expect(Array.from(def.options).map((o) => o.value)).toContain('LMSTUDIO');
    expect(q(el, '[data-testid="save-bar"]')?.classList.contains('visible')).toBe(false);

    // Renaming the draft card moves the combo option live: the old name is
    // gone, the new one appears without a reload.
    const name = q(el, '[data-testid="compat-name-0"]') as HTMLInputElement;
    name.value = 'GATEWAY';
    name.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    let options = Array.from(def.options).map((o) => o.value);
    expect(options).toContain('GATEWAY');
    expect(options).not.toContain('LMSTUDIO');

    // A type-switch keeps the option (the name is unchanged) and re-derives
    // the env-key chip.
    const type = q(el, '[data-testid="compat-type-0"]') as HTMLSelectElement;
    type.value = 'anthropic';
    type.dispatchEvent(new Event('change', { bubbles: true }));
    flushSync();
    expect(Array.from(def.options).map((o) => o.value)).toContain('GATEWAY');
    expect(q(el, '[data-testid="compat-chip-0-apikey"]')?.textContent).toBe('ANTHROPICCOMPATIBLE_GATEWAY_API_KEY');

    // The cards are the only dirty unit so far; picking the instance option
    // adds the key as a second dirty source.
    expect(q(el, '[data-testid="dirty-count"]')?.textContent).toContain('1 changed');
    def.value = 'GATEWAY';
    def.dispatchEvent(new Event('change', { bubbles: true }));
    flushSync();
    expect(def.value).toBe('GATEWAY');
    expect(q(el, '[data-testid="dirty-count"]')?.textContent).toContain('2 changed');

    (q(el, '[data-testid="save-btn"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(q(el, '[data-testid="restart-modal"]')).not.toBeNull();
    });
    const saves = mock().invocations.filter((c) => c.cmd === 'backend_settings_save');
    const edits = (saves[saves.length - 1].args as { request: { edits: { key: string; value: string | null }[] } }).request.edits;
    expect(edits).toContainEqual({ key: 'DEFAULT_PROVIDER', value: 'GATEWAY' });
    expect(edits).toContainEqual({ key: 'ANTHROPICCOMPATIBLE_GATEWAY_API_KEY', value: 'sk-local' });
    expect(edits).toContainEqual({ key: 'OPENAICOMPATIBLE_LMSTUDIO_API_KEY', value: null });

    unmount(instance);
  });

  it('falls back to the custom reveal when the selected instance option is deleted', async () => {
    seedSnapshot([
      ['DEFAULT_PROVIDER', kv('active', 'LMSTUDIO')],
      ['OPENAICOMPATIBLE_LMSTUDIO_API_KEY', kv('active', 'sk-local')],
    ]);
    const { instance, el } = mountScreen();
    await settle();

    const def = q(el, '[data-testid="control-DEFAULT_PROVIDER"]') as HTMLSelectElement;
    expect(def.value).toBe('LMSTUDIO');
    expect(q(el, '[data-testid="custom-DEFAULT_PROVIDER"]')).toBeNull();

    (q(el, '[data-testid="compat-delete-0"]') as HTMLButtonElement).click();
    flushSync();

    // The bare name survives: the combo drops into the custom reveal with the
    // deleted instance prefilled instead of losing the value.
    expect(def.value).toBe('__custom__');
    expect((q(el, '[data-testid="custom-DEFAULT_PROVIDER"]') as HTMLInputElement).value).toBe('LMSTUDIO');

    unmount(instance);
  });

  it('filters the provider keys live and shows the no-match note', async () => {
    seedSnapshot([
      ['OPENAI_API_KEY', kv('active', 'sk-test')],
      ['GEMINI_API_KEY', kv('active', 'AIza-test')],
    ]);
    const { instance, el } = mountScreen();
    await settle();

    const filter = q(el, '[data-testid="filter-providers"]') as HTMLInputElement;
    filter.value = 'gemini';
    filter.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();

    // Filtered-out rows leave the DOM entirely (hidden, not disabled).
    expect(q(el, '[data-testid="row-OPENAI_API_KEY"]')).toBeNull();
    expect(q(el, '[data-testid="row-GEMINI_API_KEY"]')).not.toBeNull();
    expect(q(el, '[data-testid="no-match-providers"]')).toBeNull();

    filter.value = 'no-such-key-xyz';
    filter.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    expect(q(el, '[data-testid="no-match-providers"]')).not.toBeNull();

    unmount(instance);
  });

  it('reveals storage connection fields on redis and clears them back on local', async () => {
    seedSnapshot([]);
    const { instance, el } = mountScreen();
    await settle();

    expect(q(el, '[data-testid="row-REDIS"]')).toBeNull();
    expect(q(el, '[data-testid="row-REDIS_PASSWORD"]')).toBeNull();

    const storage = q(el, '[data-testid="control-STORAGE_MODE"]') as HTMLSelectElement;
    storage.value = 'redis';
    storage.dispatchEvent(new Event('change', { bubbles: true }));
    flushSync();

    expect(q(el, '[data-testid="row-REDIS"]')).not.toBeNull();
    expect(q(el, '[data-testid="row-REDIS_PASSWORD"]')).not.toBeNull();
    // Remote mode prefills an example URL so the field is not a dead end.
    expect((q(el, '[data-testid="control-REDIS"]') as HTMLInputElement).value).toBe('redis://localhost:6379/0');

    storage.value = 'local';
    storage.dispatchEvent(new Event('change', { bubbles: true }));
    flushSync();

    expect(q(el, '[data-testid="row-REDIS"]')).toBeNull();
    expect((q(el, '[data-testid="control-REDIS"]') as HTMLInputElement | null)).toBeNull();

    unmount(instance);
  });

  it('reveals the Chroma server fields on remote and clears CHROMA_HOST back on local', async () => {
    seedSnapshot([]);
    const { instance, el } = mountScreen();
    await settle();

    expect(q(el, '[data-testid="row-CHROMA_HOST"]')).toBeNull();
    expect(q(el, '[data-testid="row-CHROMA_PORT"]')).toBeNull();

    const chroma = q(el, '[data-testid="control-CHROMA_LOCATION"]') as HTMLSelectElement;
    chroma.value = 'remote';
    chroma.dispatchEvent(new Event('change', { bubbles: true }));
    flushSync();

    expect(q(el, '[data-testid="row-CHROMA_HOST"]')).not.toBeNull();
    expect((q(el, '[data-testid="control-CHROMA_HOST"]') as HTMLInputElement).value).toBe('http://localhost:8000');

    chroma.value = 'local';
    chroma.dispatchEvent(new Event('change', { bubbles: true }));
    flushSync();

    expect(q(el, '[data-testid="row-CHROMA_HOST"]')).toBeNull();
    expect((q(el, '[data-testid="control-CHROMA_HOST"]') as HTMLInputElement | null)).toBeNull();
    // Round-trip local → remote → local restores the saved (empty) state:
    // the bar correctly reports no unsaved changes.
    expect(q(el, '[data-testid="save-bar"]')?.classList.contains('visible')).toBe(false);

    unmount(instance);
  });

  it('pins configured providers above the available ones with group dividers', async () => {
    seedSnapshot([
      ['ZHIPUAI_API_KEY', kv('active', 'zhip')],
      ['OPENAI_API_KEY', kv('active', 'sk-test')],
    ]);
    const { instance, el } = mountScreen();
    await settle();

    expect(q(el, '[data-testid="group-divider-set"]')?.textContent).toContain('Configured');
    expect(q(el, '[data-testid="group-divider-default"]')?.textContent).toContain('Available');

    const card = el.querySelector('[data-testid="section-providers"] .card') as HTMLElement;
    const order = Array.from(card.querySelectorAll('[data-rowkey]')).map(
      (r) => (r as HTMLElement).dataset.rowkey,
    );
    expect(order.indexOf('OPENAI_API_KEY')).toBeLessThan(order.indexOf('ZHIPUAI_API_KEY'));
    expect(order.indexOf('ZHIPUAI_API_KEY')).toBeLessThan(order.indexOf('ANTHROPIC_API_KEY'));

    unmount(instance);
  });

  it('resets unsaved edits back to the saved state', async () => {
    seedSnapshot([['TEMPERATURE', kv('active', '1.0')]]);
    const { instance, el } = mountScreen();
    await settle();

    const tempInput = q(el, '[data-testid="control-TEMPERATURE"]') as HTMLInputElement;
    tempInput.value = '0.7';
    tempInput.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    expect(q(el, '[data-testid="save-bar"]')?.classList.contains('visible')).toBe(true);

    (q(el, '[data-testid="reset-btn"]') as HTMLButtonElement).click();
    flushSync();

    expect(q(el, '[data-testid="save-bar"]')?.classList.contains('visible')).toBe(false);
    expect((q(el, '[data-testid="control-TEMPERATURE"]') as HTMLInputElement).value).toBe('1.0');

    unmount(instance);
  });

  it('treats commented-out keys as absent (a deleted key never resurfaces)', async () => {
    // Overnight bug 2 regression: the engine comments a deleted key out, the
    // draft must adopt the default instead of the retired value.
    seedSnapshot([
      ['CUSTOMOPENAI_API_KEY', kv('commented', 'sk-old')],
      ['CUSTOMOPENAI_URL', kv('commented', 'http://localhost:1234/v1')],
      ['SOME_LEGACY_KEY', kv('commented', 'legacy-secret', false)],
      ['OPENAI_API_KEY', kv('active', 'sk-test')],
    ]);
    const { instance, el } = mountScreen();
    await settle();

    // Registry fields render empty with no "set" chip, and the bar stays clean.
    for (const key of ['CUSTOMOPENAI_API_KEY', 'CUSTOMOPENAI_URL']) {
      const row = q(el, `[data-testid="row-${key}"]`);
      expect(row?.classList.contains('is-set')).toBe(false);
      expect(row?.querySelector('.set-chip')).toBeNull();
      expect((q(el, `[data-testid="control-${key}"]`) as HTMLInputElement).value).toBe('');
    }
    expect(q(el, '[data-testid="save-bar"]')?.classList.contains('visible')).toBe(false);

    // The other-keys card shows the commented unknown key's name, never its
    // stored value (null renders as "(commented out)").
    const other = q(el, '[data-testid="other-keys"]');
    expect(other?.textContent).toContain('SOME_LEGACY_KEY');
    expect(other?.textContent).not.toContain('legacy-secret');
    expect(other?.textContent).toContain('(commented out)');

    // A live key still adopts its value as before.
    const openaiRow = q(el, '[data-testid="row-OPENAI_API_KEY"]');
    expect(openaiRow?.classList.contains('is-set')).toBe(true);
    expect(openaiRow?.querySelector('.set-chip')).not.toBeNull();
    expect((q(el, '[data-testid="control-OPENAI_API_KEY"]') as HTMLInputElement).value).toBe('sk-test');

    unmount(instance);
  });

  it('renders typed editors: secret masking, failover custom chain, multiline text', async () => {
    seedSnapshot([
      ['OPENAI_API_KEY', kv('active', 'sk-test')],
      ['FAILOVER_CHAIN_MASTER', kv('active', 'melious/glm-5.3')],
      ['LLM_ROLE', kv('active', 'You are precise.')],
    ]);
    const { instance, el } = mountScreen();
    await settle();

    const secret = q(el, '[data-testid="control-OPENAI_API_KEY"]') as HTMLInputElement;
    expect(secret.type).toBe('password');
    (q(el, '[data-testid="reveal-OPENAI_API_KEY"]') as HTMLButtonElement).click();
    flushSync();
    expect((q(el, '[data-testid="control-OPENAI_API_KEY"]') as HTMLInputElement).type).toBe('text');

    const failover = q(el, '[data-testid="control-FAILOVER_CHAIN_MASTER"]') as HTMLSelectElement;
    expect(failover.value).toBe('custom');
    expect(q(el, '[data-testid="custom-FAILOVER_CHAIN_MASTER"]')).not.toBeNull();

    const role = q(el, '[data-testid="control-LLM_ROLE"]');
    expect(role?.tagName).toBe('TEXTAREA');
    expect((role as HTMLTextAreaElement).value).toBe('You are precise.');

    unmount(instance);
  });

  it('renders routing provider combos with live instance options and a custom reveal', async () => {
    seedSnapshot([
      ['DEFAULT_PROVIDER', kv('active', 'melious')],
      ['STT_PROVIDER', kv('active', 'my-gateway')],
      ['OPENAICOMPATIBLE_LMSTUDIO_API_KEY', kv('active', 'sk-local')],
    ]);
    const { instance, el } = mountScreen();
    await settle();

    // The free-text routing inputs became combo selects.
    const def = q(el, '[data-testid="control-DEFAULT_PROVIDER"]') as HTMLSelectElement;
    expect(def.tagName).toBe('SELECT');
    const defOptions = Array.from(def.options).map((o) => o.value);
    expect(defOptions).toContain('melious');
    expect(defOptions[defOptions.length - 1]).toBe('__custom__');
    expect(def.value).toBe('melious');
    expect(q(el, '[data-testid="custom-DEFAULT_PROVIDER"]')).toBeNull();

    // A saved value that is neither built-in nor instance keeps its value in
    // the custom reveal instead of being dropped.
    const stt = q(el, '[data-testid="control-STT_PROVIDER"]') as HTMLSelectElement;
    expect(stt.value).toBe('__custom__');
    expect((q(el, '[data-testid="custom-STT_PROVIDER"]') as HTMLInputElement).value).toBe('my-gateway');

    // Draft instances appear as "(custom)" options on every routing combo.
    const tts = q(el, '[data-testid="control-TTS_PROVIDER"]') as HTMLSelectElement;
    const ttsOptions = Array.from(tts.options);
    expect(ttsOptions.map((o) => o.value)).toContain('LMSTUDIO');
    expect(ttsOptions.find((o) => o.value === 'LMSTUDIO')?.textContent).toContain('(custom)');

    // Selecting "custom…" clears a previously picked named option, reveals
    // and focuses the input (mockup combo change handler).
    def.value = '__custom__';
    def.dispatchEvent(new Event('change', { bubbles: true }));
    await tick();
    expect((q(el, '[data-testid="custom-DEFAULT_PROVIDER"]') as HTMLInputElement).value).toBe('');
    expect(document.activeElement).toBe(q(el, '[data-testid="custom-DEFAULT_PROVIDER"]'));

    // Picking a named option writes it and hides the reveal again.
    def.value = 'openai';
    def.dispatchEvent(new Event('change', { bubbles: true }));
    flushSync();
    expect(def.value).toBe('openai');
    expect(q(el, '[data-testid="custom-DEFAULT_PROVIDER"]')).toBeNull();

    // The option list live-updates from the draft cards: a completed instance
    // card shows up on the routing combos without a reload.
    (q(el, '[data-testid="compat-add"]') as HTMLButtonElement).click();
    flushSync();
    (q(el, '[data-testid="compat-name-1"]') as HTMLInputElement).value = 'MYGATEWAY';
    (q(el, '[data-testid="compat-name-1"]') as HTMLInputElement).dispatchEvent(new Event('input', { bubbles: true }));
    (q(el, '[data-testid="compat-apikey-1"]') as HTMLInputElement).value = 'sk-x';
    (q(el, '[data-testid="compat-apikey-1"]') as HTMLInputElement).dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    expect(Array.from(tts.options).map((o) => o.value)).toContain('MYGATEWAY');

    unmount(instance);
  });
});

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
