/**
 * Backend update-state scenarios on the Settings screen (owner spec
 * 2027-01-02): the status line carries the backend version, the update check
 * runs over MockTransport, and the four states (up to date, update available,
 * local build ahead, PyPI unreachable) drive the action button without ever
 * breaking Restart/Stop.
 */
import { unmount } from 'svelte';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { connection } from '../../stores/connection.svelte';
import { EVENT_CONNECTION } from '../../transport/types';
import { mock, mountScreen, q, seedSnapshot, settle } from './settingsTestSupport';

/** Reseed the update check after the base mount seed already ran. */
function seedUpdate(result: { latest?: string | null; error?: string | null }): void {
  mock().respond('check_backend_update', result);
}

// The real app shell inits the connection store once at startup; the settings
// suites mount the screen directly, so the store needs its seed + live-event
// handlers attached against the fresh per-test mock.
beforeEach(async () => {
  await connection.init();
});

describe('SettingsScreen backend update states', () => {
  it('shows the backend version and protocol on the status line', async () => {
    seedSnapshot([]);
    const { instance, el } = mountScreen();
    await settle();

    // Mock mode inserts its own segment between the state and the protocol.
    const status = q(el, '[data-testid="backend-status"]')?.textContent ?? '';
    expect(status).toContain('connected · chibi-bot 0.9.2');
    expect(status).toContain('· protocol v1');
    unmount(instance);
  });

  it('reports Up to date and offers only Reinstall when the versions match', async () => {
    seedSnapshot([]);
    const { instance, el } = mountScreen();
    await settle();

    await vi.waitFor(() => {
      expect(q(el, '[data-testid="backend-update-status"]')?.textContent).toBe('Up to date');
    });
    const install = q(el, '[data-testid="install-btn"]') as HTMLButtonElement;
    expect(install.textContent).toBe('Reinstall');
    expect(mock().invocations.some((c) => c.cmd === 'check_backend_update')).toBe(true);
    unmount(instance);
  });

  it('switches to the Update offer when PyPI is newer', async () => {
    seedUpdate({ latest: '1.0.0', error: null });
    seedSnapshot([]);
    const { instance, el } = mountScreen();
    await settle();

    await vi.waitFor(() => {
      expect(q(el, '[data-testid="backend-update-status"]')?.textContent).toBe(
        'Update available: 0.9.2 -> 1.0.0',
      );
    });
    expect((q(el, '[data-testid="install-btn"]') as HTMLButtonElement).textContent).toBe(
      'Update chibi-bot',
    );
    unmount(instance);
  });

  it('never offers an update when the local build is ahead of PyPI', async () => {
    seedUpdate({ latest: '0.1.0', error: null });
    seedSnapshot([]);
    const { instance, el } = mountScreen();
    await settle();

    await vi.waitFor(() => {
      expect(q(el, '[data-testid="backend-update-status"]')?.textContent).toContain('0.9.2');
    });
    expect(q(el, '[data-testid="backend-update-status"]')?.textContent).not.toContain(
      'Update available',
    );
    expect((q(el, '[data-testid="install-btn"]') as HTMLButtonElement).textContent).toBe(
      'Reinstall',
    );
    unmount(instance);
  });

  it('treats a non-semver local version as unknown and keeps the plain Reinstall', async () => {
    mock().respond('get_backend_info', {
      mock: true,
      resolvedProgram: '/usr/bin/chibi-bot',
      protocolVersion: 1,
      serverVersion: '0.0.0+unknown',
    });
    seedUpdate({ latest: '99.0.0', error: null });
    seedSnapshot([]);
    const { instance, el } = mountScreen();
    await settle();

    await vi.waitFor(() => {
      expect(mock().invocations.some((c) => c.cmd === 'check_backend_update')).toBe(true);
    });
    expect(q(el, '[data-testid="backend-update-status"]')?.textContent).toBe('—');
    expect((q(el, '[data-testid="install-btn"]') as HTMLButtonElement).textContent).toBe(
      'Reinstall',
    );
    unmount(instance);
  });

  it('shows a non-blocking error note when PyPI is unreachable and keeps Restart/Stop', async () => {
    seedUpdate({ latest: null, error: 'PyPI answered HTTP 503' });
    seedSnapshot([]);
    const { instance, el } = mountScreen();
    await settle();

    await vi.waitFor(() => {
      expect(q(el, '[data-testid="backend-update-error"]')?.textContent).toContain(
        'update check failed: PyPI answered HTTP 503',
      );
    });
    expect(q(el, '[data-testid="backend-restart"]')).not.toBeNull();
    expect(q(el, '[data-testid="backend-stop"]')).not.toBeNull();
    unmount(instance);
  });

  it('keeps the not-installed Install flow unchanged', async () => {
    mock().respond('get_backend_info', {
      mock: true,
      resolvedProgram: null,
      protocolVersion: null,
      serverVersion: null,
    });
    seedSnapshot([]);
    const { instance, el } = mountScreen();
    await settle();

    expect((q(el, '[data-testid="install-btn"]') as HTMLButtonElement).textContent).toBe(
      'Install chibi-bot',
    );
    // No installed backend, no update comparison row.
    expect(q(el, '[data-testid="backend-update-status"]')).toBeNull();
    unmount(instance);
  });

  it('re-runs the update check when the connection returns to connected', async () => {
    seedSnapshot([]);
    const { instance } = mountScreen();
    await settle();
    const checksBefore = mock().invocations.filter((c) => c.cmd === 'check_backend_update').length;

    // Two synchronous emits land in one flush, so let the intermediate
    // `reconnecting` state settle before returning to `connected`.
    mock().emit(EVENT_CONNECTION, { state: 'reconnecting' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    mock().emit(EVENT_CONNECTION, { state: 'connected' });
    await vi.waitFor(() => {
      expect(mock().invocations.filter((c) => c.cmd === 'check_backend_update').length).toBe(
        checksBefore + 1,
      );
    });
    unmount(instance);
  });
});
