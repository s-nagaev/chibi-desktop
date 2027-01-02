import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import StatusBar from './StatusBar.svelte';
import { router } from '../../lib/router.svelte';
import { appSettings } from '../../stores/settings.svelte';
import { transport } from '../../transport';
import type { MockTransport } from '../../transport/mock';
import type { AppSettings } from '../../transport/types';

// Same conventions as App.test.ts: shared Svelte runtime + store singletons;
// every test scripts the seed set it depends on.
const mock = () => transport as MockTransport;
beforeEach(() => {
  mock().reset();
});

function target(): HTMLElement {
  document.body.innerHTML = '';
  const div = document.createElement('div');
  document.body.appendChild(div);
  return div;
}

const SEED_SETTINGS: AppSettings = {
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

function seedSettings(): void {
  mock()
    .respond('get_app_settings', SEED_SETTINGS)
    .respondWith('set_app_settings', (args) => (args as { settings: AppSettings }).settings)
    .respond('app_version', '0.1.0');
}

function btn(testid: string): HTMLButtonElement {
  return document.body.querySelector(`[data-testid="${testid}"]`) as HTMLButtonElement;
}

function click(testid: string): void {
  btn(testid).click();
  flushSync();
}

afterEach(() => {
  window.location.hash = '#/chat';
  window.dispatchEvent(new HashChangeEvent('hashchange'));
  flushSync();
});

describe('StatusBar controls', () => {
  it('theme picker lists all sixteen themes, marks the current one and persists the pick', async () => {
    seedSettings();
    await appSettings.init();
    const instance = mount(StatusBar, { target: target() });
    flushSync();

    expect(document.body.querySelector('[data-testid="theme-popover"]')).toBeNull();
    click('status-theme-btn');

    const popover = document.body.querySelector('[data-testid="theme-popover"]');
    expect(popover).not.toBeNull();
    const options = popover?.querySelectorAll('[role="menuitemradio"]');
    expect(options?.length).toBe(16);
    expect(
      Array.from(options ?? []).map((o) => o.querySelector('span.label')?.textContent?.trim()),
    ).toEqual([
      'Claude',
      'Light',
      'Tokyo Night',
      'Github Dark',
      'Dracula',
      'Monokai',
      'Catppuccin Mocha',
      'Catppuccin Latte',
      'Rose Pine',
      'Rose Pine Dawn',
      'Kanagawa',
      'Nord',
      'Gruvbox',
      'Everforest',
      'Vesper',
      'Solarized Light',
    ]);

    // Each option carries a swatch rendered in that theme's own colors
    // (jsdom serializes inline styles to rgb()).
    const swatch = document.body.querySelector('[data-testid="theme-option-claude"] .swatch') as HTMLElement;
    expect(swatch?.getAttribute('style')).toContain('rgb(27, 25, 23)');
    const swatchDot = swatch?.querySelector('.swatch-dot') as HTMLElement;
    expect(swatchDot?.getAttribute('style')).toContain('rgb(217, 119, 87)');

    // A community theme swatch matches its own palette.
    const communitySwatch = document.body.querySelector(
      '[data-testid="theme-option-catppuccin-mocha"] .swatch',
    ) as HTMLElement;
    expect(communitySwatch?.getAttribute('style')).toContain('rgb(30, 30, 46)');
    const communityDot = communitySwatch?.querySelector('.swatch-dot') as HTMLElement;
    expect(communityDot?.getAttribute('style')).toContain('rgb(203, 166, 247)');

    // Current theme highlighted (aria-checked + selected class).
    const current = document.body.querySelector('[data-testid="theme-option-claude"]');
    expect(current?.getAttribute('aria-checked')).toBe('true');
    expect(current?.classList.contains('selected')).toBe(true);
    expect(document.body.querySelector('[data-testid="theme-option-light"]')?.getAttribute('aria-checked')).toBe(
      'false',
    );

    click('theme-option-tokyo-night');

    // save() round-trips through the transport; wait for the store to adopt
    // the normalized document before asserting.
    await vi.waitFor(() => expect(appSettings.settings?.theme).toBe('tokyo-night'));

    const save = mock().invocations.filter((i) => i.cmd === 'set_app_settings').pop();
    expect((save?.args as { settings: AppSettings }).settings.theme).toBe('tokyo-night');
    expect(appSettings.settings?.theme).toBe('tokyo-night');
    // The picker closes after a pick; the document theme applied immediately.
    expect(document.body.querySelector('[data-testid="theme-popover"]')).toBeNull();
    expect(document.documentElement.getAttribute('data-theme')).toBe('tokyo-night');

    unmount(instance);
    // Restore the store for later tests (seeded script is still in place).
    await appSettings.save({ ...SEED_SETTINGS });
  });

  it('gear icon navigates to the settings theme deep-link', () => {
    seedSettings();
    const instance = mount(StatusBar, { target: target() });
    flushSync();

    click('status-settings-btn');

    expect(window.location.hash).toBe('#/settings/theme');
    expect(router.current).toBe('settings');
    expect(router.settingsAnchor).toBe('theme');

    unmount(instance);
  });

  it('info button opens the About dialog and does not navigate', async () => {
    seedSettings();
    mock()
      .respond('app_version', '0.1.0')
      .respond('get_backend_info', {
        mock: false,
        resolvedProgram: '/usr/bin/chibi-bot',
        protocolVersion: 1,
        serverVersion: '0.9.2',
      });
    const instance = mount(StatusBar, { target: target() });
    flushSync();

    const aboutBtn = btn('status-about-btn');
    expect(aboutBtn.getAttribute('aria-label')).toBe('About');
    expect(document.body.querySelector('[data-testid="status-onboarding-btn"]')).toBeNull();

    click('status-about-btn');

    const dialog = document.body.querySelector('[data-testid="about-dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.getAttribute('role')).toBe('dialog');
    expect(dialog?.getAttribute('aria-modal')).toBe('true');
    expect(router.current).toBe('chat');
    expect(window.location.hash).not.toBe('#/onboarding');

    await vi.waitFor(() => {
      expect(
        document.body.querySelector('[data-testid="about-version"]')?.textContent?.trim(),
      ).toBe('Chibi Desktop 0.1.0');
    });
    expect(
      document.body.querySelector('[data-testid="about-protocol"]')?.textContent?.trim(),
    ).toBe('v1');
    expect(
      document.body.querySelector('[data-testid="about-backend"]')?.textContent?.trim(),
    ).toBe('chibi-bot 0.9.2 (protocol v1)');

    click('about-close');
    expect(document.body.querySelector('[data-testid="about-dialog"]')).toBeNull();

    unmount(instance);
  });

  it('about dialog closes on Escape and on a backdrop click', () => {
    seedSettings();
    mock().respond('get_backend_info', { mock: false, resolvedProgram: '/usr/bin/chibi-bot' });
    const instance = mount(StatusBar, { target: target() });
    flushSync();

    click('status-about-btn');
    expect(document.body.querySelector('[data-testid="about-dialog"]')).not.toBeNull();

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    flushSync();
    expect(document.body.querySelector('[data-testid="about-dialog"]')).toBeNull();

    click('status-about-btn');
    const backdrop = document.body.querySelector('[data-testid="about-backdrop"]') as HTMLElement;
    expect(backdrop).not.toBeNull();
    backdrop.click();
    flushSync();
    expect(document.body.querySelector('[data-testid="about-dialog"]')).toBeNull();

    // A click inside the dialog itself keeps it open.
    click('status-about-btn');
    const dialog = document.body.querySelector('[data-testid="about-dialog"]') as HTMLElement;
    dialog.click();
    flushSync();
    expect(document.body.querySelector('[data-testid="about-dialog"]')).not.toBeNull();

    unmount(instance);
  });

  it('keeps a single popover open and closes it on an outside pointerdown', () => {
    seedSettings();
    const instance = mount(StatusBar, { target: target() });
    flushSync();

    click('status-theme-btn');
    expect(document.body.querySelector('[data-testid="theme-popover"]')).not.toBeNull();

    // The popover toggles closed on a second click of the same button.
    click('status-theme-btn');
    expect(document.body.querySelector('[data-testid="theme-popover"]')).toBeNull();

    // A pointerdown outside the status-right container closes it.
    click('status-theme-btn');
    document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    flushSync();
    expect(document.body.querySelector('[data-testid="theme-popover"]')).toBeNull();

    unmount(instance);
  });
});
