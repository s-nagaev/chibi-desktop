/**
 * Sidebar row state markers (working / unread, per the approved ui-mockup):
 * a thread with an in-flight turn shows the spinning ring and the dim
 * streaming/working status, a thread whose persisted message count grew past
 * the last-seen count shows the unread dot and the bolded title, and both
 * markers coexist on one row. UI-level over MockTransport, same conventions
 * as ChatScreen.test.ts: shared Svelte runtime + store singletons, every
 * test scripts the full seed set it depends on.
 */

import { flushSync, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { playback } from '../../stores/playback.svelte';
import {
  meta,
  mock,
  mountChat,
  openThread,
  republish,
  row,
  rowContainer,
  seed,
  send,
  stored,
} from './threadSidebarTestSupport';

describe('ThreadSidebar working/unread markers', () => {
  it('shows the ring and the streaming status on the open thread while it streams', async () => {
    seed();

    const instance = await mountChat();
    await republish([meta('t-stream', 2), meta('t-clean', 1)]);
    mock().respondWith('thread_load', () => stored('t-stream', [{ id: 'm1', content: 'q' }]));

    await openThread('t-stream', stored('t-stream', [{ id: 'm1', content: 'q' }]));
    await send('go', 'r-live');

    expect(rowContainer('t-stream').classList.contains('working')).toBe(true);
    expect(rowContainer('t-stream').querySelector('[data-testid="thread-working-ring"]')).not.toBeNull();
    expect(row('t-stream').querySelector('[data-testid="thread-working-status"]')?.textContent).toBe('streaming');
    expect(rowContainer('t-clean').querySelector('[data-testid="thread-working-ring"]')).toBeNull();
    expect(row('t-clean').querySelector('[data-testid="thread-working-status"]')).toBeNull();

    mock().emit('backend://result', { requestId: 'r-live', threadId: 't-stream', content: 'done' });
    await vi.waitFor(() => {
      expect(rowContainer('t-stream').querySelector('[data-testid="thread-working-ring"]')).toBeNull();
    });

    unmount(instance);
  });

  it('marks a background thread working while its retained turn streams', async () => {
    seed();

    const instance = await mountChat();
    await republish([meta('t-bg', 2), meta('t-idle', 1)]);
    mock().respondWith('thread_load', (args) => {
      const id = (args as { threadId: string }).threadId;
      return id === 't-bg'
        ? stored('t-bg', [{ id: 'm1', content: 'go' }])
        : stored('t-idle', [{ id: 'm2', content: 'hi' }]);
    });

    await openThread('t-bg', stored('t-bg', [{ id: 'm1', content: 'go' }]));
    await send('run', 'r-bg');

    // Switch away mid-stream: the turn keeps running in the background.
    await openThread('t-idle', stored('t-idle', [{ id: 'm2', content: 'hi' }]));
    await vi.waitFor(() => {
      expect(rowContainer('t-bg').classList.contains('working')).toBe(true);
    });
    expect(row('t-bg').querySelector('[data-testid="thread-working-status"]')?.textContent).toBe('working');
    expect(rowContainer('t-idle').querySelector('[data-testid="thread-working-ring"]')).toBeNull();

    // The background terminal closes the marker out.
    mock().emit('backend://result', { requestId: 'r-bg', threadId: 't-bg', content: 'answer' });
    await vi.waitFor(() => {
      expect(rowContainer('t-bg').querySelector('[data-testid="thread-working-ring"]')).toBeNull();
    });
    expect(row('t-bg').querySelector('[data-testid="thread-working-status"]')).toBeNull();

    unmount(instance);
  });

  it('flags unread rows when the stored message count grows past last seen', async () => {
    seed();

    const instance = await mountChat();
    // First sighting is the baseline: nothing is unread on launch.
    await republish([meta('t-fresh', 3), meta('t-seen', 1)]);
    expect(rowContainer('t-fresh').classList.contains('unread')).toBe(false);
    expect(rowContainer('t-fresh').querySelector('[data-testid="thread-unread-dot"]')).toBeNull();

    // New content landed while the thread was in the background.
    await republish([meta('t-fresh', 5), meta('t-seen', 1)]);
    expect(rowContainer('t-fresh').classList.contains('unread')).toBe(true);
    expect(rowContainer('t-fresh').querySelector('[data-testid="thread-unread-dot"]')).not.toBeNull();
    expect(rowContainer('t-seen').querySelector('[data-testid="thread-unread-dot"]')).toBeNull();

    // Opening the thread reads it: the dot clears.
    mock().respondWith('thread_load', () =>
      stored('t-fresh', [
        { id: 'm1', content: 'a' },
        { id: 'm2', content: 'b' },
        { id: 'm3', content: 'c' },
        { id: 'm4', content: 'd' },
        { id: 'm5', content: 'e' },
      ]),
    );
    await openThread('t-fresh', stored('t-fresh', [{ id: 'm1', content: 'a' }]));
    expect(rowContainer('t-fresh').querySelector('[data-testid="thread-unread-dot"]')).toBeNull();

    unmount(instance);
  });

  it('renders both markers on a thread that is working and unread', async () => {
    seed();

    const instance = await mountChat();
    await republish([meta('t-both', 2), meta('t-other', 1)]);
    mock().respondWith('thread_load', (args) => {
      const id = (args as { threadId: string }).threadId;
      return id === 't-both' ? stored('t-both', [{ id: 'm1', content: 'go' }]) : stored('t-other', []);
    });

    await openThread('t-both', stored('t-both', [{ id: 'm1', content: 'go' }]));
    await send('run', 'r-both');

    // Switch away mid-stream: the turn keeps running in the background.
    await openThread('t-other', stored('t-other', []));
    await vi.waitFor(() => {
      expect(rowContainer('t-both').classList.contains('working')).toBe(true);
    });
    await republish([meta('t-both', 5), meta('t-other', 1)]);
    const container = rowContainer('t-both');
    expect(container.classList.contains('working')).toBe(true);
    expect(container.classList.contains('unread')).toBe(true);
    expect(container.querySelectorAll('[data-testid="thread-working-ring"]').length).toBe(1);
    expect(container.querySelectorAll('[data-testid="thread-unread-dot"]').length).toBe(1);
    expect(row('t-both').querySelector('[data-testid="thread-working-status"]')?.textContent).toBe('working');

    unmount(instance);
  });
});

describe('ThreadSidebar sound anchor (global playback channel)', () => {
  function anchor(id: string): HTMLElement | null {
    return rowContainer(id).querySelector('[data-testid="thread-sound-anchor"]');
  }

  afterEach(() => {
    playback.stop();
  });

  it('marks the owning chat, moves on take-over and disappears on stop', async () => {
    seed();

    const instance = await mountChat();
    await republish([meta('t-snd-a', 1), meta('t-snd-b', 1)]);
    expect(anchor('t-snd-a')).toBeNull();
    expect(anchor('t-snd-b')).toBeNull();

    // Playback starts in chat A (as a bubble would): the anchor appears there
    // and only there, playing or paused.
    playback.play('asset://localhost/voice', {
      kind: 'audio',
      label: 'voice.ogg',
      ownerChatId: 't-snd-a',
    });
    flushSync();
    expect(anchor('t-snd-a')).not.toBeNull();
    expect(anchor('t-snd-b')).toBeNull();

    playback.playing = false;
    flushSync();
    expect(anchor('t-snd-a')?.classList.contains('paused')).toBe(true);

    // Chat B takes the channel over (latest-wins): the anchor moves.
    playback.play('asset://localhost/clip', {
      kind: 'video',
      label: 'clip.mp4',
      ownerChatId: 't-snd-b',
    });
    flushSync();
    expect(anchor('t-snd-a')).toBeNull();
    expect(anchor('t-snd-b')).not.toBeNull();
    expect(anchor('t-snd-b')?.classList.contains('paused')).toBe(false);

    playback.stop();
    flushSync();
    expect(anchor('t-snd-b')).toBeNull();

    unmount(instance);
  });
});

describe('ThreadSidebar resizable width', () => {
  const DEFAULT_INNER_WIDTH = 1024;

  function setWindowWidth(width: number): void {
    Object.defineProperty(window, 'innerWidth', {
      value: width,
      configurable: true,
      writable: true,
    });
  }

  function sidebar(): HTMLElement {
    return document.body.querySelector('aside.sidebar') as HTMLElement;
  }

  function handle(): HTMLElement {
    return document.body.querySelector('[data-testid="sidebar-resize-handle"]') as HTMLElement;
  }

  /**
   * Pointer drag on a fresh (default-width) sidebar that ends at the given
   * width: pointerdown starts at client X 0, pointermove lands at the delta.
   */
  function dragToWidth(width: number): void {
    handle().dispatchEvent(new MouseEvent('pointerdown', { button: 0, clientX: 0, bubbles: true }));
    flushSync();
    document.dispatchEvent(new MouseEvent('pointermove', { clientX: width - 268, bubbles: true }));
    flushSync();
    document.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }));
    flushSync();
  }

  beforeEach(() => {
    localStorage.clear();
    setWindowWidth(DEFAULT_INNER_WIDTH);
  });

  afterEach(() => {
    setWindowWidth(DEFAULT_INNER_WIDTH);
  });

  it('starts at the 268px default when nothing is stored', async () => {
    seed();

    const instance = await mountChat();

    expect(sidebar().style.width).toBe('268px');

    unmount(instance);
  });

  it('clamps a drag at one third of the window width', async () => {
    seed();
    setWindowWidth(900);

    const instance = await mountChat();
    dragToWidth(3000);

    expect(sidebar().style.width).toBe('300px');

    unmount(instance);
  });

  it('re-clamps the dragged width when the window shrinks', async () => {
    seed();
    setWindowWidth(1500);

    const instance = await mountChat();
    dragToWidth(2000);
    expect(sidebar().style.width).toBe('500px');

    setWindowWidth(900);
    window.dispatchEvent(new Event('resize'));
    flushSync();
    expect(sidebar().style.width).toBe('300px');

    unmount(instance);
  });

  it('persists the dragged width and restores it on the next mount', async () => {
    seed();
    setWindowWidth(1200);

    const first = await mountChat();
    dragToWidth(350);
    expect(localStorage.getItem('chibi-sidebar-width')).toBe('350');
    unmount(first);

    seed();
    const second = await mountChat();
    expect(sidebar().style.width).toBe('350px');

    unmount(second);
  });
});

describe('ThreadSidebar count badge', () => {
  function badge(id: string): HTMLElement {
    // The pill lives in the row's flags lane, a sibling of the open button.
    const el = rowContainer(id).querySelector('[data-testid="thread-count"]');
    expect(el, `count badge for ${id}`).toBeDefined();
    return el as HTMLElement;
  }

  it('renders the message count as a compact numeric pill with the full accessible label', async () => {
    seed();

    const instance = await mountChat();
    await republish([meta('t-count', 91)]);

    expect(badge('t-count').textContent).toBe('91');
    expect(badge('t-count').getAttribute('aria-label')).toBe('91 unread messages');
    expect(row('t-count').textContent).not.toContain('messages');

    unmount(instance);
  });

  it('caps the visible label at 99+ above 99 while the accessible label stays exact', async () => {
    seed();

    const instance = await mountChat();
    await republish([meta('t-capped', 137)]);

    expect(badge('t-capped').textContent).toBe('99+');
    expect(badge('t-capped').getAttribute('aria-label')).toBe('137 unread messages');

    unmount(instance);
  });

  it('hides the pill on a thread without messages', async () => {
    seed();

    const instance = await mountChat();
    await republish([meta('t-empty', 0)]);

    expect(rowContainer('t-empty').querySelector('[data-testid="thread-count"]')).toBeNull();
    expect(rowContainer('t-empty').classList.contains('has-count')).toBe(false);

    unmount(instance);
  });

  it('keeps the pill in the same right-edge flags row as the unread marker', async () => {
    seed();

    const instance = await mountChat();
    // First sighting sets the baseline; the growth flags the row unread.
    await republish([meta('t-pill', 3)]);
    await republish([meta('t-pill', 5)]);

    const container = rowContainer('t-pill');
    expect(container.classList.contains('has-count')).toBe(true);
    expect(container.classList.contains('has-flags')).toBe(true);
    const flags = container.querySelector('.t-flags');
    expect(flags, 'flags row').not.toBeNull();
    expect(flags?.querySelector('[data-testid="thread-count"]')).toBe(badge('t-pill'));
    expect(flags?.firstElementChild).toBe(badge('t-pill'));
    expect(flags?.querySelector('[data-testid="thread-unread-dot"]')).not.toBeNull();

    unmount(instance);
  });
});
