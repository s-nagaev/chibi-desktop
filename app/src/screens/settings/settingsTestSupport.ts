/**
 * Shared harness for the settings suites: the MockTransport seam, the mount
 * target, the scripted seed set and the screen query helpers both test files
 * build on. Importing this module registers the file-level mock reset and the
 * per-test base seed (connection, ready info, app settings, conflict check,
 * reload snapshot, voice model status and an empty settings snapshot); it is
 * not a test file, the vite test include pattern counts only files ending in
 * .test.ts.
 */

import { flushSync, mount } from 'svelte';
import { beforeEach, expect, vi } from 'vitest';

import SettingsScreen from '../SettingsScreen.svelte';
import { transport } from '../../transport';
import type { MockTransport } from '../../transport/mock';
import type { KeyValueWire, SettingsSnapshot } from '../../transport/types';

export const mock = () => transport as MockTransport;

export function target(): HTMLElement {
  document.body.innerHTML = '';
  const div = document.createElement('div');
  document.body.appendChild(div);
  return div;
}

export const APP_SETTINGS = {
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

export function kv(state: 'active' | 'commented' | 'absent', value: string | null, known = true): KeyValueWire {
  return { state, value, known };
}

export function snapshot(values: [string, KeyValueWire][], path = '/Users/tester/chibi-bot/settings'): SettingsSnapshot {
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

export function seedBase(): void {
  mock()
    .respond('get_connection_state', { state: 'connected', mock: true })
    .respond('get_ready_info', { protocolVersion: 1, commands: [], models: false })
    .respond('get_app_settings', APP_SETTINGS)
    .respond('app_version', '0.1.0')
    .respond('get_backend_info', { mock: true, resolvedProgram: '/usr/bin/chibi-bot', protocolVersion: 1, serverVersion: '0.9.2' })
    .respond('check_backend_update', { latest: '0.9.2', error: null })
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

export function seedSnapshot(values: [string, KeyValueWire][]): void {
  mock().respond('backend_settings_read', snapshot(values));
}

interface Mounted {
  instance: ReturnType<typeof mount>;
  el: HTMLElement;
}

export function mountScreen(): Mounted {
  const el = target();
  const instance = mount(SettingsScreen, { target: el });
  return { instance, el };
}

export function q(el: HTMLElement, selector: string): HTMLElement | null {
  return el.querySelector(selector);
}

export async function settle(): Promise<void> {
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
