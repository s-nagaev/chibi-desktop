import { flushSync, mount, unmount } from 'svelte';
import { describe, expect, it, vi } from 'vitest';

import App from './App.svelte';
import ModelSelectorHarness from './components/ModelSelectorHarness.svelte';
import { transport } from './transport';
import type { MockTransport } from './transport/mock';

// NOTE: no vi.resetModules() here — the Svelte runtime must stay a single
// instance across component mounts. The store singletons are shared too, so
// every test scripts the full seed set it depends on.

const mock = () => transport as MockTransport;

function target(): HTMLElement {
  document.body.innerHTML = '';
  const div = document.createElement('div');
  document.body.appendChild(div);
  return div;
}

const SHELL_SETTINGS = {
  theme: 'claude',
  fontSize: 14,
  fontFamily: 'system',
  backendBin: null,
  window: { width: 1280, height: 800, maximized: false },
};

describe('ModelSelector', () => {
  it('renders the options and reports the selection back through $bindable', () => {
    const seen: string[] = [];
    const instance = mount(ModelSelectorHarness, {
      target: target(),
      props: {
        options: ['claude-haiku-4-5', 'glm-5.3 (melious)'],
        onValue: (value: string) => seen.push(value),
      },
    });
    flushSync();

    const select = document.body.querySelector('select.model-select') as HTMLSelectElement;
    expect(select).not.toBeNull();
    expect(select.value).toBe('claude-haiku-4-5');
    expect(select.options.length).toBe(2);
    expect(seen).toEqual(['claude-haiku-4-5']);

    select.value = 'glm-5.3 (melious)';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    flushSync();
    expect(seen[seen.length - 1]).toBe('glm-5.3 (melious)');

    unmount(instance);
  });
});

describe('App shell (UI-level, over MockTransport)', () => {
  it('navigates between the three stub screens over scripted bridge state', async () => {
    mock()
      .respond('get_connection_state', { state: 'connected', mock: true })
      .respond('get_ready_info', { protocolVersion: 1, commands: [] })
      .respond('get_app_settings', SHELL_SETTINGS);

    const instance = mount(App, { target: target() });
    flushSync();

    // Mock bridge state painted in the pill once the async seed lands.
    await vi.waitFor(() => {
      const pill = document.body.querySelector('[data-testid="connection-pill"]');
      expect(pill?.textContent).toContain('connected');
      expect(pill?.textContent).toContain('mock');
    });

    // Chat is the landing screen.
    expect(document.body.querySelector('[data-testid="chat-screen"]')).not.toBeNull();

    // Hash navigation to settings.
    window.location.hash = '#/settings';
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    flushSync();
    expect(document.body.querySelector('[data-testid="settings-screen"]')).not.toBeNull();
    expect(document.body.querySelector('[data-testid="chat-screen"]')).toBeNull();

    // The model selector is present in the shell footer.
    expect(document.body.querySelector('select.model-select')).not.toBeNull();

    unmount(instance);
  });

  it('paints the global error banner from backend_error broadcasts', () => {
    mock()
      .respond('get_connection_state', { state: 'connecting', mock: false })
      .respond('get_ready_info', null)
      .respond('get_app_settings', SHELL_SETTINGS);

    const instance = mount(App, { target: target() });
    flushSync();
    expect(document.body.querySelector('[data-testid="global-error"]')).toBeNull();

    mock().emit('backend://backend_error', { code: 'provider_failed', message: 'upstream 500' });
    flushSync();

    const banner = document.body.querySelector('[data-testid="global-error"]');
    expect(banner?.textContent).toContain('provider_failed');

    const dismiss = banner?.querySelector('button') as HTMLButtonElement;
    dismiss.click();
    flushSync();
    expect(document.body.querySelector('[data-testid="global-error"]')).toBeNull();

    unmount(instance);
  });
});
