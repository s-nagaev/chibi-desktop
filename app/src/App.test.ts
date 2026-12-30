import { flushSync, mount, unmount } from 'svelte';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import App from './App.svelte';
import ModelSelectorHarness from './components/ModelSelectorHarness.svelte';
import { router } from './lib/router.svelte';
import { transport } from './transport';
import type { MockTransport } from './transport/mock';
import { connection } from './stores/connection.svelte';
import { errors } from './stores/errors.svelte';

// NOTE: no vi.resetModules() here — the Svelte runtime must stay a single
// instance across component mounts. The store singletons are shared too, so
// every test scripts the full seed set it depends on.

const mock = () => transport as MockTransport;
beforeEach(() => {
  mock().reset();
  // The store singletons outlive the transport reset: re-attach their
  // transport listeners so this test's emitted events reach them.
  connection.init();
  errors.init();
});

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
  ttsEnabled: true,
  ttsRate: 1,
  ttsVoice: '',
  sttLanguage: 'auto',
  sttModel: 'base',
  window: { width: 1280, height: 800, maximized: false },
};


function resetRoute(): void {
  window.location.hash = '#/chat';
  window.dispatchEvent(new HashChangeEvent('hashchange'));
  flushSync();
}

/** Let pending hashchange tasks (from earlier navigations) settle. */
async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('ModelSelector', () => {
  it('renders provider groups as optgroup sections and reports the selected model id back', () => {
    const seen: (string | undefined)[] = [];
    const instance = mount(ModelSelectorHarness, {
      target: target(),
      props: {
        groups: {
          lead: [],
          groups: [
            {
              provider: 'Melious',
              options: [
                { value: 'glm-5.3-flash', label: 'GLM 5.3 Flash' },
                { value: 'deepseek-v4.1-flash', label: 'DeepSeek 4.1 Flash' },
              ],
            },
            {
              provider: 'OpenAI',
              options: [{ value: 'gpt-5-mini', label: 'GPT-5 mini' }],
            },
          ],
        },
        onValue: (value: string | undefined) => seen.push(value),
      },
    });
    flushSync();

    const select = document.body.querySelector('select.model-select') as HTMLSelectElement;
    expect(select).not.toBeNull();
    // The wire value is the model id; the rendered text is the display name.
    expect(select.value).toBe('glm-5.3-flash');
    expect(select.options[0].textContent).toBe('GLM 5.3 Flash');
    expect(select.options.length).toBe(3);

    // Each provider renders as a non-selectable header over its models.
    const groups = select.querySelectorAll('optgroup');
    expect(groups.length).toBe(2);
    expect(groups[0].getAttribute('label')).toBe('Melious');
    expect(groups[0].querySelectorAll('option').length).toBe(2);
    expect(groups[1].getAttribute('label')).toBe('OpenAI');
    expect(groups[1].querySelectorAll('option').length).toBe(1);
    expect(select.selectedOptions[0]?.parentElement).toBe(groups[0]);
    expect(seen).toEqual(['glm-5.3-flash']);

    select.value = 'gpt-5-mini';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    flushSync();
    expect(seen[seen.length - 1]).toBe('gpt-5-mini');
    // Switching groups still lands the (provider, model) pick on the wire value.
    expect(select.selectedOptions[0]?.parentElement).toBe(groups[1]);

    unmount(instance);
  });
});

describe('Onboarding auto-show (UI-level, over MockTransport)', () => {
  it('walks the user to onboarding when the backend is disconnected at startup', async () => {
    resetRoute();
    await settle();
    // The startup seed reports a missing/unreachable backend: the shell must
    // open onboarding instead of the chat lane.
    mock()
      .respond('get_connection_state', { state: 'disconnected', detail: 'spawn failed' })
      .respond('get_ready_info', null)
      .respond('get_app_settings', SHELL_SETTINGS);

    const instance = mount(App, { target: target() });

    await vi.waitFor(() => {
      expect(document.body.querySelector('[data-testid="onboarding-screen"]')).not.toBeNull();
    });
    expect(document.body.querySelector('[data-testid="chat-screen"]')).toBeNull();
    expect(router.current).toBe('onboarding');

    unmount(instance);
  });

  it('does not yank the user off onboarding once the connection recovers', () => {
    mock().emit('backend://connection', { state: 'disconnected' });
    const instance = mount(App, { target: target() });
    flushSync();
    expect(router.current).toBe('onboarding');

    // The backend comes up later: onboarding stays where it is.
    mock().emit('backend://connection', { state: 'connected' });
    flushSync();

    expect(router.current).toBe('onboarding');
    expect(document.body.querySelector('[data-testid="onboarding-screen"]')).not.toBeNull();

    unmount(instance);
  });

  it('does not navigate to onboarding mid-session after a successful connect', async () => {
    await settle();
    resetRoute();
    await settle();
    // Connected first (the auto-show window closes), then a mid-session
    // drop must not auto-navigate: reconnection is the shell's job.
    mock().emit('backend://connection', { state: 'connected' });
    const instance = mount(App, { target: target() });
    flushSync();
    expect(router.current).toBe('chat');

    mock().emit('backend://connection', { state: 'disconnected' });
    flushSync();

    expect(router.current).toBe('chat');
    expect(document.body.querySelector('[data-testid="chat-screen"]')).not.toBeNull();

    unmount(instance);
  });
});

describe('App shell (UI-level, over MockTransport)', () => {
  it('navigates between the three stub screens over scripted bridge state', async () => {
    // The store singletons are shared across this file's tests: script the
    // live connection event and a clean route before mounting (the startup
    // seed only lands on the file's first init).
    await settle();
    resetRoute();
    await settle();
    mock()
      .respond('get_connection_state', { state: 'connected', mock: true })
      .respond('get_ready_info', { protocolVersion: 1, commands: [], models: false })
      .respond('get_app_settings', SHELL_SETTINGS)
      .emit('backend://connection', { state: 'connected', mock: true });

    const instance = mount(App, { target: target() });
    flushSync();

    // Mock bridge state painted in the sidebar status bar once the async
    // seed lands. The status bar is the single connection indicator; the
    // old top pill is gone.
    await vi.waitFor(() => {
      const status = document.body.querySelector('[data-testid="connection-status"]');
      expect(status?.textContent).toContain('connected');
      expect(status?.textContent).toContain('mock');
      expect(status?.textContent).toContain('stdio');
      expect(document.body.querySelector('[data-testid="connection-pill"]')).toBeNull();
    });

    // Chat is the landing screen and the model selector is the composer's;
    // the shell itself holds no model list.
    expect(document.body.querySelector('[data-testid="chat-screen"]')).not.toBeNull();
    expect(document.body.querySelector('select#composer-model-select')).not.toBeNull();

    // Hash navigation to settings.
    window.location.hash = '#/settings';
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    flushSync();
    expect(document.body.querySelector('[data-testid="settings-screen"]')).not.toBeNull();
    expect(document.body.querySelector('[data-testid="chat-screen"]')).toBeNull();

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
