import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import AboutDialog from './AboutDialog.svelte';
import { connection } from '../stores/connection.svelte';
import { transport } from '../transport';
import type { MockTransport } from '../transport/mock';
import type { BackendInfo } from '../transport/types';

// Same conventions as StatusBar.test.ts: shared Svelte runtime, scripted
// MockTransport replies, direct DOM assertions by data-testid.
const mock = () => transport as MockTransport;

function target(): HTMLElement {
  document.body.innerHTML = '';
  const div = document.createElement('div');
  document.body.appendChild(div);
  return div;
}

function el(testid: string): HTMLElement | null {
  return document.body.querySelector(`[data-testid="${testid}"]`);
}

function text(testid: string): string {
  return el(testid)?.textContent?.trim() ?? '';
}

const BACKEND_INFO: BackendInfo = {
  mock: false,
  resolvedProgram: '/usr/bin/chibi-bot',
  protocolVersion: 1,
  serverVersion: '0.9.2',
};

let instance: ReturnType<typeof mount> | null = null;
let closed: number = 0;

function open(): void {
  closed = 0;
  instance = mount(AboutDialog, { target: target(), props: { onclose: () => (closed += 1) } });
  flushSync();
}

beforeEach(() => {
  mock().reset();
  connection.ready = null;
});

afterEach(() => {
  if (instance !== null) unmount(instance);
  instance = null;
  connection.ready = null;
  document.body.innerHTML = '';
});

describe('AboutDialog', () => {
  it('renders version, protocol, backend and the three project links', async () => {
    mock().respond('app_version', '0.1.0').respond('get_backend_info', BACKEND_INFO);
    open();

    expect(el('about-dialog')).not.toBeNull();
    expect(el('about-dialog')?.getAttribute('role')).toBe('dialog');
    expect(el('about-dialog')?.getAttribute('aria-modal')).toBe('true');

    await vi.waitFor(() => expect(text('about-version')).toBe('Chibi Desktop 0.1.0'));
    expect(text('about-protocol')).toBe('v1');
    expect(text('about-backend')).toBe('chibi-bot 0.9.2 (protocol v1)');

    const links = Array.from(document.body.querySelectorAll('a')).map((a) => [
      a.getAttribute('href'),
      a.textContent?.trim(),
    ]);
    expect(links).toEqual([
      ['https://github.com/sergio/chibi-desktop', 'Repository'],
      ['https://github.com/sergio/chibi-desktop#readme', 'Documentation'],
      ['https://github.com/sergio/chibi-desktop/issues', 'Report an issue'],
    ]);
  });

  it('falls back to resolvedProgram when the backend has no serverVersion', async () => {
    mock()
      .respond('app_version', '0.1.0')
      .respond('get_backend_info', { mock: false, resolvedProgram: '/opt/chibi/bin/chibi-bot' });
    open();

    await vi.waitFor(() => expect(text('about-backend')).toBe('/opt/chibi/bin/chibi-bot'));
    expect(text('about-protocol')).toBe('v1');
  });

  it('swallows command failures and shows a dash', async () => {
    mock()
      .respond('app_version', new Error('no shell'))
      .respond('get_backend_info', new Error('no shell'));
    open();

    await vi.waitFor(() => {
      expect(mock().invocations.some((i) => i.cmd === 'get_backend_info')).toBe(true);
    });
    await vi.waitFor(() => {
      expect(text('about-version')).toBe('—');
    });
    expect(text('about-backend')).toBe('—');
    expect(text('about-protocol')).toBe('v1');
  });

  it('uses the ready info protocol version when backend info lacks one', async () => {
    connection.ready = { protocolVersion: 2, commands: [], models: false };
    mock()
      .respond('app_version', '0.1.0')
      .respond('get_backend_info', { mock: false, resolvedProgram: null });
    open();

    await vi.waitFor(() => expect(mock().invocations.some((i) => i.cmd === 'get_backend_info')).toBe(true));
    expect(text('about-protocol')).toBe('v2');
    expect(text('about-backend')).toBe('—');
  });

  it('sends each project link to open_external and prevents the webview navigation', async () => {
    mock()
      .respond('app_version', '0.1.0')
      .respond('get_backend_info', BACKEND_INFO)
      .respond('open_external', undefined);
    open();
    await vi.waitFor(() => expect(text('about-version')).toBe('Chibi Desktop 0.1.0'));

    const expected = [
      ['about-link-repository', 'https://github.com/sergio/chibi-desktop'],
      ['about-link-documentation', 'https://github.com/sergio/chibi-desktop#readme'],
      ['about-link-issues', 'https://github.com/sergio/chibi-desktop/issues'],
    ] as const;
    const locationBefore = window.location.href;

    for (const [testid, url] of expected) {
      const link = el(testid) as HTMLAnchorElement;
      expect(link).not.toBeNull();
      const event = new MouseEvent('click', { bubbles: true, cancelable: true });
      link.dispatchEvent(event);
      flushSync();

      expect(event.defaultPrevented).toBe(true);
      await vi.waitFor(() => {
        expect(mock().invocations.at(-1)).toEqual({ cmd: 'open_external', args: { url } });
      });
    }
    expect(window.location.href).toBe(locationBefore);
    expect(closed).toBe(0);
  });

  it('swallows an open_external failure without navigating or rejecting', async () => {
    mock()
      .respond('app_version', '0.1.0')
      .respond('get_backend_info', BACKEND_INFO)
      .respond('open_external', new Error('opener missing'));
    open();
    await vi.waitFor(() => expect(text('about-version')).toBe('Chibi Desktop 0.1.0'));

    const link = el('about-link-repository') as HTMLAnchorElement;
    const event = new MouseEvent('click', { bubbles: true, cancelable: true });
    link.dispatchEvent(event);
    flushSync();

    expect(event.defaultPrevented).toBe(true);
    await vi.waitFor(() => {
      expect(mock().invocations.some((i) => i.cmd === 'open_external')).toBe(true);
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(window.location.href).not.toContain('github.com');
  });

  it('closes via the close button, Escape and a backdrop click, not via a click inside', () => {
    mock().respond('app_version', '0.1.0').respond('get_backend_info', BACKEND_INFO);
    open();

    (el('about-close') as HTMLButtonElement).click();
    flushSync();
    expect(closed).toBe(1);

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    flushSync();
    expect(closed).toBe(2);

    (el('about-dialog') as HTMLElement).click();
    flushSync();
    expect(closed).toBe(2);

    (el('about-backdrop') as HTMLElement).click();
    flushSync();
    expect(closed).toBe(3);
  });
});
