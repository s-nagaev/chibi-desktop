/**
 * Install failure text on the Settings screen: the owner's failed update
 * rendered as `install failed: [object Object]` because the screen ran
 * `String(err)` over a `CmdError { code, message }` rejection. The message the
 * backend already spelled out must reach the note verbatim.
 */
import { unmount } from 'svelte';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { connection } from '../../stores/connection.svelte';
import { EVENT_INSTALL_PROGRESS } from '../../transport/types';
import { mock, mountScreen, q, seedSnapshot, settle } from './settingsTestSupport';

/** `install_start` rejection as the Tauri bridge shapes it: a plain
 * `CmdError { code, message }` object, not an `Error` instance. */
const CMD_ERROR = {
  code: 'install_precondition',
  message: 'pipx is not on PATH: install it and retry',
};

beforeEach(async () => {
  await connection.init();
});

function failingInstall(err: unknown): void {
  mock().respondWith('install_start', () => {
    throw err;
  });
}

describe('SettingsScreen install failure text', () => {
  it('renders the CmdError message when install_start rejects', async () => {
    seedSnapshot([]);
    const { instance, el } = mountScreen();
    await settle();

    failingInstall(CMD_ERROR);
    (q(el, '[data-testid="install-btn"]') as HTMLButtonElement).click();

    await vi.waitFor(() => {
      expect(q(el, '[data-testid="install-state"]')?.textContent).toContain(
        'install failed: pipx is not on PATH: install it and retry',
      );
    });
    expect(q(el, '[data-testid="install-state"]')?.textContent).not.toContain('[object Object]');
    unmount(instance);
  });

  it('renders the plain Error message when the rejection is a JS Error', async () => {
    seedSnapshot([]);
    const { instance, el } = mountScreen();
    await settle();

    failingInstall(new Error('bridge is gone'));
    (q(el, '[data-testid="install-btn"]') as HTMLButtonElement).click();

    await vi.waitFor(() => {
      expect(q(el, '[data-testid="install-state"]')?.textContent).toContain(
        'install failed: bridge is gone',
      );
    });
    unmount(instance);
  });

  it('renders the CmdError message when the update check itself rejects', async () => {
    mock().respondWith('check_backend_update', () => {
      throw { code: 'pypi_unreachable', message: 'cannot reach pypi.org: DNS lookup failed' };
    });
    seedSnapshot([]);
    const { instance, el } = mountScreen();
    await settle();

    await vi.waitFor(() => {
      expect(q(el, '[data-testid="backend-update-error"]')?.textContent).toBe(
        'update check failed: cannot reach pypi.org: DNS lookup failed',
      );
    });
    unmount(instance);
  });

  it('renders the failure reason carried by the finished event', async () => {
    seedSnapshot([]);
    const { instance, el } = mountScreen();
    await settle();

    mock().emit(EVENT_INSTALL_PROGRESS, {
      phase: 'finished',
      rung: 'pipx',
      mode: 'upgrade',
      status: 'failed',
      tail: [],
      detail: { code: 'install_failed', reason: 'pipx exited with status 1' },
    });

    await vi.waitFor(() => {
      expect(q(el, '[data-testid="install-state"]')?.textContent).toContain(
        'install failed: pipx exited with status 1',
      );
    });
    expect(q(el, '[data-testid="install-state"]')?.textContent).not.toContain('[object Object]');
    unmount(instance);
  });
});
