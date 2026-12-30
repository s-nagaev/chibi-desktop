import { flushSync, mount, unmount } from 'svelte';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import OnboardingScreen from '../OnboardingScreen.svelte';
import { transport } from '../../transport';
import type { MockTransport } from '../../transport/mock';
import type { InstallPlan, SettingsSnapshot } from '../../transport/types';

// The screen talks to the shared transport singleton; tests script the
// MockTransport exactly like App.test.ts does. No real installer is ever
// spawned: the install ladder is driven purely by scripted `install_*`
// command replies and `backend://install_progress` events.
const mock = () => transport as MockTransport;

function target(): HTMLElement {
  document.body.innerHTML = '';
  const div = document.createElement('div');
  document.body.appendChild(div);
  return div;
}

const PLAN: InstallPlan = {
  python: { program: '/usr/bin/python3', version: '3.12.1' },
  pipxOk: true,
  externallyManaged: false,
  rungs: [
    { id: 'pipx', label: 'pipx', applicable: true },
    { id: 'venv', label: 'app venv', applicable: true },
    { id: 'pipUser', label: 'pip --user', applicable: false },
    { id: 'breakSystemPackages', label: 'pip --user --break-system-packages', applicable: true },
  ],
  recommended: 'pipx',
};

const BACKEND_INFO = {
  envOverride: null,
  persistedPath: null,
  resolvedProgram: '/home/dev/.local/bin/chibi-bot',
  mock: true,
  protocolVersion: 1,
  serverVersion: null,
};

const CONNECTION_CONNECTED = { state: 'connected', mock: true };

const READY = {
  protocolVersion: 1,
  commands: Array.from({ length: 14 }, (_, i) => `cmd_${i}`),
  models: true,
};

/** The backend model catalog (T4 `list_models`), never a local list. */
const CATALOG = {
  models: [
    {
      name: 'glm-5.3-flash',
      provider: 'Melious',
      displayName: 'GLM 5.3 Flash',
      active: true,
      imageGeneration: false,
    },
    {
      name: 'deepseek-v4.1-flash',
      provider: 'Melious',
      displayName: 'DeepSeek 4.1 Flash',
      active: false,
      imageGeneration: false,
    },
  ],
  default: { provider: 'Melious', model: 'glm-5.3-flash' },
};

function settingsSnapshot(withKey: boolean): SettingsSnapshot {
  return {
    path: '/home/dev/chibi-bot/settings',
    existed: true,
    meta: null,
    values: [
      ['OPENAI_API_KEY', { state: withKey ? 'active' : 'absent', value: withKey ? 'sk-test' : null, known: true }],
      ['ANTHROPIC_API_KEY', { state: 'absent', value: null, known: true }],
    ],
    unknownKeys: [],
    missingKeys: [],
    appliedDefaults: [],
  };
}

/** Script the seed commands every screen mount issues. */
function seed(m: MockTransport, overrides: { info?: typeof BACKEND_INFO; connection?: typeof CONNECTION_CONNECTED; ready?: typeof READY } = {}): void {
  m.respond('install_status', null)
    .respond('install_probe', PLAN)
    .respond('get_backend_info', overrides.info ?? BACKEND_INFO)
    .respond('get_connection_state', overrides.connection ?? CONNECTION_CONNECTED)
    .respond('get_ready_info', overrides.ready ?? READY)
    .respond('list_models', CATALOG)
    .respond('backend_settings_read', settingsSnapshot(false));
}

type Instance = ReturnType<typeof mount>;

let instance: Instance | null = null;

function mountScreen(): HTMLElement {
  instance = mount(OnboardingScreen, { target: target() });
  flushSync();
  return document.body;
}

beforeEach(() => {
  mock().reset();
  localStorage.clear();
  // The transport and the router are singletons shared with other suites:
  // reset the recorded invocations and land the router back on onboarding.
  mock().invocations.splice(0);
  window.location.hash = '#/onboarding';
  window.dispatchEvent(new HashChangeEvent('hashchange'));
});

describe('OnboardingScreen (UI-level, over MockTransport)', () => {
  it('renders welcome, step indicator and the probed install ladder on step 1', async () => {
    seed(mock());
    const body = mountScreen();

    expect(body.querySelector('[data-testid="onboarding-screen"]')).not.toBeNull();
    expect(body.querySelectorAll('[data-testid="step-indicator"] .step-ind').length).toBe(3);
    expect(body.querySelector('[data-testid="panel-1"]')).not.toBeNull();
    expect(body.querySelector('[data-testid="missing-backend"]')?.textContent).toContain('chibi-bot not found');

    // The probed plan arrives from install_probe (no installer runs here).
    await vi.waitFor(() => {
      const rungs = body.querySelectorAll('[data-testid="install-rungs"] input[name="install-rung"]');
      expect(rungs.length).toBe(3);
    });
    // Only applicable rungs are offered; the recommended one is preselected.
    const rungIds = [...body.querySelectorAll('[data-testid="install-rungs"] input')].map(
      (input) => (input as HTMLInputElement).value,
    );
    expect(rungIds).toEqual(['pipx', 'venv', 'breakSystemPackages']);
    const checked = body.querySelector('[data-testid="install-rungs"] input:checked') as HTMLInputElement;
    expect(checked.value).toBe('pipx');

    // The mockup's command block with the PyPI package name.
    expect(body.querySelector('.cmd-block .cmd-text')?.textContent).toContain('pipx install chibi-bot');

    unmount(instance!);
  });

  it('runs the ladder through probe->starting->running->finished(installed) and advances to verify', async () => {
    seed(mock());
    mock().respond('install_start', 'pipx');
    const body = mountScreen();

    await vi.waitFor(() => {
      expect((body.querySelector('[data-testid="install-btn"]') as HTMLButtonElement).disabled).toBe(false);
    });

    (body.querySelector('[data-testid="install-btn"]') as HTMLButtonElement).click();
    flushSync();
    expect(mock().invocations).toContainEqual({ cmd: 'install_start', args: { rung: 'pipx' } });

    // starting phase paints the rung label.
    mock().emit('backend://install_progress', { phase: 'starting', rung: 'pipx', label: 'pipx' });
    flushSync();
    expect(body.querySelector('[data-testid="install-progress"]')?.textContent).toContain('pipx');

    // running phase streams the log tail.
    mock().emit('backend://install_progress', {
      phase: 'running',
      rung: 'pipx',
      tail: ['Collecting chibi-bot', 'Downloading chibi_bot-1.0.whl (2 MB)'],
    });
    flushSync();
    const tail = body.querySelector('[data-testid="install-tail"]');
    expect(tail?.textContent).toContain('Collecting chibi-bot');
    expect(tail?.textContent).toContain('Downloading chibi_bot-1.0.whl');

    // finished(installed) carries the persisted binary in detail.
    mock().emit('backend://install_progress', {
      phase: 'finished',
      rung: 'pipx',
      status: 'installed',
      tail: ['Installed 1 package'],
      detail: { binary: '/home/dev/.local/bin/chibi-bot', binDir: '/home/dev/.local/bin' },
    });
    flushSync();
    expect(body.querySelector('[data-testid="install-finished-installed"]')?.textContent).toContain('installed');
    expect(body.querySelector('[data-testid="install-finished-installed"]')?.textContent).toContain(
      '/home/dev/.local/bin/chibi-bot',
    );

    // Continue moves to the verify checklist, which runs to all-pass.
    (body.querySelector('[data-testid="install-continue"]') as HTMLButtonElement).click();
    flushSync();
    expect(body.querySelector('[data-testid="panel-2"]')).not.toBeNull();
    await vi.waitFor(() => {
      expect((body.querySelector('[data-testid="verify-continue"]') as HTMLButtonElement).disabled).toBe(false);
    });
    expect(body.querySelectorAll('[data-testid="checklist"] .check-item.pass').length).toBe(4);
    expect(mock().invocations.filter((call) => call.cmd === 'get_ready_info').length).toBeGreaterThanOrEqual(2);

    unmount(instance!);
  });

  it('renders the failed terminal with the reason and retries on demand', async () => {
    seed(mock());
    mock().respond('install_start', 'pipx');
    const body = mountScreen();

    await vi.waitFor(() => {
      expect((body.querySelector('[data-testid="install-btn"]') as HTMLButtonElement).disabled).toBe(false);
    });
    (body.querySelector('[data-testid="install-btn"]') as HTMLButtonElement).click();
    flushSync();

    mock().emit('backend://install_progress', {
      phase: 'finished',
      rung: 'pipx',
      status: 'failed',
      tail: ['ERROR: no matching distribution'],
      detail: { reason: 'pipx install exited 1', code: 'cmd_failed' },
    });
    flushSync();

    const failed = body.querySelector('[data-testid="install-finished-failed"]');
    expect(failed).not.toBeNull();
    expect(body.querySelector('[data-testid="install-reason"]')?.textContent).toContain('pipx install exited 1');
    expect(body.querySelector('[data-testid="install-tail"]')?.textContent).toContain(
      'ERROR: no matching distribution',
    );

    // Try again resets to the rung choice and starts a fresh attempt.
    (body.querySelector('[data-testid="install-retry"]') as HTMLButtonElement).click();
    flushSync();
    expect(body.querySelector('[data-testid="install-btn"]')).not.toBeNull();
    (body.querySelector('[data-testid="install-btn"]') as HTMLButtonElement).click();
    flushSync();
    expect(mock().invocations.filter((call) => call.cmd === 'install_start').length).toBe(2);

    unmount(instance!);
  });

  it('cancels a running attempt and renders the cancelled terminal', async () => {
    seed(mock());
    mock().respond('install_start', 'pipx').respond('install_cancel', true);
    const body = mountScreen();

    await vi.waitFor(() => {
      expect((body.querySelector('[data-testid="install-btn"]') as HTMLButtonElement).disabled).toBe(false);
    });
    (body.querySelector('[data-testid="install-btn"]') as HTMLButtonElement).click();
    flushSync();

    mock().emit('backend://install_progress', { phase: 'starting', rung: 'pipx', label: 'pipx' });
    flushSync();

    (body.querySelector('[data-testid="cancel-install"]') as HTMLButtonElement).click();
    flushSync();
    expect(mock().invocations).toContainEqual({ cmd: 'install_cancel', args: undefined });

    mock().emit('backend://install_progress', {
      phase: 'finished',
      rung: 'pipx',
      status: 'cancelled',
      tail: [],
    });
    flushSync();
    expect(body.querySelector('[data-testid="install-finished-cancelled"]')?.textContent).toContain('cancelled');

    unmount(instance!);
  });

  it('marks a failed connection check, disables continue and allows a re-run', async () => {
    seed(mock(), { connection: { state: 'disconnected', mock: false } });
    mock().respond('install_start', 'pipx');
    const body = mountScreen();

    await vi.waitFor(() => {
      expect((body.querySelector('[data-testid="install-btn"]') as HTMLButtonElement).disabled).toBe(false);
    });
    (body.querySelector('[data-testid="install-btn"]') as HTMLButtonElement).click();
    flushSync();
    mock().emit('backend://install_progress', {
      phase: 'finished',
      rung: 'pipx',
      status: 'installed',
      tail: [],
      detail: { binary: '/home/dev/.local/bin/chibi-bot' },
    });
    flushSync();
    (body.querySelector('[data-testid="install-continue"]') as HTMLButtonElement).click();
    flushSync();

    await vi.waitFor(() => {
      expect(
        (body.querySelector('[data-testid="check-connect"]') as HTMLElement).classList.contains('fail'),
      ).toBe(true);
    });
    expect(body.querySelector('[data-testid="check-mark-connect"]')?.textContent).toContain('✕');
    expect(body.querySelector('[data-testid="check-mark-binary"]')?.textContent).toContain('✓');
    expect((body.querySelector('[data-testid="verify-continue"]') as HTMLButtonElement).disabled).toBe(true);

    // Partial progress, not full.
    const bar = body.querySelector('[data-testid="verify-progress"] .bar') as HTMLElement;
    expect(bar.style.width).toBe('75%');

    // Run again re-executes the checks with the same scripted (still failing) state.
    (body.querySelector('[data-testid="verify-again"]') as HTMLButtonElement).click();
    flushSync();
    await vi.waitFor(() => {
      expect((body.querySelector('[data-testid="verify-again"]') as HTMLButtonElement).disabled).toBe(false);
    });
    expect(
      mock().invocations.filter((call) => call.cmd === 'get_connection_state').length,
    ).toBeGreaterThanOrEqual(2);

    unmount(instance!);
  });

  it('forces the first-run provider key when none is configured and saves it via backend_settings_save', async () => {
    seed(mock(), { info: { ...BACKEND_INFO, mock: false } });
    mock()
      .respond('install_start', 'pipx')
      .respond('backend_settings_save', settingsSnapshot(true));
    const body = mountScreen();

    // Drive to step 3 through a successful install + verify.
    await vi.waitFor(() => {
      expect((body.querySelector('[data-testid="install-btn"]') as HTMLButtonElement).disabled).toBe(false);
    });
    (body.querySelector('[data-testid="install-btn"]') as HTMLButtonElement).click();
    flushSync();
    mock().emit('backend://install_progress', {
      phase: 'finished',
      rung: 'pipx',
      status: 'installed',
      tail: [],
      detail: { binary: '/home/dev/.local/bin/chibi-bot' },
    });
    flushSync();
    (body.querySelector('[data-testid="install-continue"]') as HTMLButtonElement).click();
    flushSync();
    await vi.waitFor(() => {
      expect((body.querySelector('[data-testid="verify-continue"]') as HTMLButtonElement).disabled).toBe(false);
    });
    (body.querySelector('[data-testid="verify-continue"]') as HTMLButtonElement).click();
    flushSync();

    // No key configured: the key panel is forced and finish is blocked.
    await vi.waitFor(() => {
      expect(body.querySelector('[data-testid="provider-key-panel"]')).not.toBeNull();
    });
    expect((body.querySelector('[data-testid="start-chatting"]') as HTMLButtonElement).disabled).toBe(true);

    const keySelect = body.querySelector('[data-testid="provider-key-select"]') as HTMLSelectElement;
    expect([...keySelect.options].map((option) => option.value)).toContain('ANTHROPIC_API_KEY');
    keySelect.value = 'ANTHROPIC_API_KEY';
    keySelect.dispatchEvent(new Event('change', { bubbles: true }));
    flushSync();

    const keyInput = body.querySelector('[data-testid="provider-key-input"]') as HTMLInputElement;
    keyInput.value = 'sk-ant-test';
    keyInput.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();

    (body.querySelector('[data-testid="provider-key-save"]') as HTMLButtonElement).click();
    flushSync();

    await vi.waitFor(() => {
      expect(
        mock().invocations.some(
          (call) =>
            call.cmd === 'backend_settings_save' &&
            JSON.stringify(call.args) ===
              JSON.stringify({ request: { edits: [{ key: 'ANTHROPIC_API_KEY', value: 'sk-ant-test' }] } }),
        ),
      ).toBe(true);
    });
    // The save reply carries the key as active: the panel clears and finish unlocks.
    await vi.waitFor(() => {
      expect((body.querySelector('[data-testid="start-chatting"]') as HTMLButtonElement).disabled).toBe(false);
    });
    expect(body.querySelector('[data-testid="provider-key-panel"]')).toBeNull();

    unmount(instance!);
  });

  it('suppresses the provider key screen for mock/dev backends', async () => {
    seed(mock()); // BACKEND_INFO.mock === true
    mock().respond('install_start', 'pipx');
    const body = mountScreen();

    await vi.waitFor(() => {
      expect((body.querySelector('[data-testid="install-btn"]') as HTMLButtonElement).disabled).toBe(false);
    });
    (body.querySelector('[data-testid="install-btn"]') as HTMLButtonElement).click();
    flushSync();
    mock().emit('backend://install_progress', {
      phase: 'finished',
      rung: 'pipx',
      status: 'installed',
      tail: [],
      detail: { binary: '/home/dev/.local/bin/chibi-bot' },
    });
    flushSync();
    (body.querySelector('[data-testid="install-continue"]') as HTMLButtonElement).click();
    flushSync();
    await vi.waitFor(() => {
      expect((body.querySelector('[data-testid="verify-continue"]') as HTMLButtonElement).disabled).toBe(false);
    });
    (body.querySelector('[data-testid="verify-continue"]') as HTMLButtonElement).click();
    flushSync();

    await vi.waitFor(() => {
      expect(body.querySelector('[data-testid="panel-3"]')).not.toBeNull();
    });
    expect(body.querySelector('[data-testid="provider-key-panel"]')).toBeNull();
    expect((body.querySelector('[data-testid="start-chatting"]') as HTMLButtonElement).disabled).toBe(false);

    unmount(instance!);
  });

  it('picks a model through the shared ModelSelector, mirrors it and navigates to chat on finish', async () => {
    seed(mock()); // mock backend: no key screen
    mock().respond('install_start', 'pipx');
    const body = mountScreen();

    await vi.waitFor(() => {
      expect((body.querySelector('[data-testid="install-btn"]') as HTMLButtonElement).disabled).toBe(false);
    });
    (body.querySelector('[data-testid="install-btn"]') as HTMLButtonElement).click();
    flushSync();
    mock().emit('backend://install_progress', {
      phase: 'finished',
      rung: 'pipx',
      status: 'installed',
      tail: [],
      detail: { binary: '/home/dev/.local/bin/chibi-bot' },
    });
    flushSync();
    (body.querySelector('[data-testid="install-continue"]') as HTMLButtonElement).click();
    flushSync();
    await vi.waitFor(() => {
      expect((body.querySelector('[data-testid="verify-continue"]') as HTMLButtonElement).disabled).toBe(false);
    });
    (body.querySelector('[data-testid="verify-continue"]') as HTMLButtonElement).click();
    flushSync();

    await vi.waitFor(() => {
      expect(body.querySelector('select#onboarding-model-select')).not.toBeNull();
    });
    const select = body.querySelector('select#onboarding-model-select') as HTMLSelectElement;
    await vi.waitFor(() => {
      expect(select.options.length).toBe(2);
    });
    expect(select.disabled).toBe(false);
    // The catalog drives the options: display name rendered, model id carried.
    expect([...select.options].map((o) => o.textContent)).toEqual([
      'GLM 5.3 Flash',
      'DeepSeek 4.1 Flash',
    ]);

    select.value = 'deepseek-v4.1-flash';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    flushSync();
    expect(localStorage.getItem('chibi-onboard-model')).toBe('deepseek-v4.1-flash');

    (body.querySelector('[data-testid="start-chatting"]') as HTMLButtonElement).click();
    flushSync();
    expect(window.location.hash).toBe('#/chat');

    unmount(instance!);
  });

  it('skips the wizard straight to chat', async () => {
    seed(mock());
    const body = mountScreen();

    await vi.waitFor(() => {
      expect(body.querySelector('[data-testid="skip-btn"]')).not.toBeNull();
    });
    (body.querySelector('[data-testid="skip-btn"]') as HTMLButtonElement).click();
    flushSync();
    expect(window.location.hash).toBe('#/chat');

    unmount(instance!);
  });

  it('surfaces a failed install_probe as an inline command error', async () => {
    mock()
      .respond('install_status', null)
      .respond('install_probe', new Error('probe timed out'))
      .respond('get_backend_info', BACKEND_INFO)
      .respond('get_connection_state', CONNECTION_CONNECTED)
      .respond('get_ready_info', READY)
      .respond('backend_settings_read', settingsSnapshot(false));
    const body = mountScreen();

    await vi.waitFor(() => {
      expect(body.querySelector('[data-testid="command-error"]')?.textContent).toContain('probe timed out');
    });
    // Without a plan the install button stays disabled.
    expect((body.querySelector('[data-testid="install-btn"]') as HTMLButtonElement).disabled).toBe(true);

    unmount(instance!);
  });
});
