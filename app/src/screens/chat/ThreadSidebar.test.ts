/**
 * Sidebar row state markers (working / unread, per the approved ui-mockup):
 * a thread with an in-flight turn shows the spinning ring and the dim
 * streaming/working status, a thread whose persisted message count grew past
 * the last-seen count shows the unread dot and the bolded title, and both
 * markers coexist on one row. UI-level over MockTransport, same conventions
 * as ChatScreen.test.ts: shared Svelte runtime + store singletons, every
 * test scripts the full seed set it depends on.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import ChatScreen from '../ChatScreen.svelte';
import { SPLIT_VIEW_STORAGE_KEY, splitView, type ViewPane } from './splitView.svelte';
import { transport } from '../../transport';
import { playback } from '../../stores/playback.svelte';
import { threads } from '../../stores/threads.svelte';
import type { MockTransport } from '../../transport/mock';
import type { StoredThread, ThreadMeta } from '../../transport/types';

const mock = () => transport as MockTransport;

function target(): HTMLElement {
  document.body.innerHTML = '';
  // The shell restores the split view layout from persistence at mount; a
  // layout an earlier test left behind would send restore() through its
  // async thread-load path and race the synchronous DOM queries below.
  localStorage.removeItem(SPLIT_VIEW_STORAGE_KEY);
  const div = document.createElement('div');
  document.body.appendChild(div);
  return div;
}

const SEED_SETTINGS = {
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

function meta(id: string, messageCount: number): ThreadMeta {
  return { id, title: id, createdAt: 0, updatedAt: 0, messageCount };
}

function stored(id: string, messages: { id: string; content: string }[]): StoredThread {
  return {
    id,
    title: id,
    createdAt: 0,
    messages: messages.map((m) => ({ ...m, role: 'user' as const })),
  };
}

/**
 * Mount with an empty sidebar projection: the mount-time auto-resume
 * (`openMostRecentThread`) must be a no-op, otherwise it races the test's own
 * thread opens and switches under their feet. The real list is published
 * right after the mount settles.
 */
function seed(): void {
  mock()
    .respond('get_connection_state', { state: 'connected', mock: true })
    .respond('get_ready_info', {
      protocolVersion: 1,
      commands: [],
      models: false,
      subagents: false,
      toolEvents: false,
    })
    .respond('get_app_settings', SEED_SETTINGS)
    .respond('thread_list', [])
    .respond('thread_save', { ...meta('t', 0), title: 't' })
    .respond('get_cwd', undefined);
}

async function mountChat(): Promise<ReturnType<typeof mount>> {
  const instance = mount(ChatScreen, { target: target() });
  flushSync();
  // Let the (no-op) startup auto-resume settle before the list lands.
  await new Promise((resolve) => setTimeout(resolve, 0));
  flushSync();
  return instance;
}

function row(id: string): HTMLElement {
  const item = [...document.body.querySelectorAll('[data-testid="thread-item"]')].find(
    (n) => n.textContent?.includes(id) ?? false,
  );
  expect(item, `row for ${id}`).toBeDefined();
  return item as HTMLElement;
}

function rowContainer(id: string): HTMLElement {
  // The flags live on the row wrapper, a sibling of the open button.
  return row(id).closest('.thread') as HTMLElement;
}

async function openThread(id: string, snapshot: StoredThread): Promise<void> {
  mock().respond('thread_load', snapshot);
  await vi.waitFor(() => expect(row(id)).toBeDefined());
  // `openThread` closes with a get_cwd; the increment is the honest "the
  // switch has settled" signal (the title may already show the id).
  const opens = mock().invocations.filter((i) => i.cmd === 'get_cwd').length;
  row(id).click();
  await vi.waitFor(() => {
    expect(mock().invocations.filter((i) => i.cmd === 'get_cwd').length).toBeGreaterThan(opens);
  });
}

async function send(prompt: string, requestId: string): Promise<void> {
  const input = document.body.querySelector('[data-testid="composer-input"]') as HTMLTextAreaElement;
  input.value = prompt;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  flushSync();
  mock().respond('send_request', { requestId });
  // Scope the wait to this send: earlier tests may have sent the same prompt.
  const before = mock().invocations.length;
  (document.body.querySelector('[data-testid="send-btn"]') as HTMLButtonElement).click();
  await vi.waitFor(() => {
    expect(mock().invocations.slice(before).some((i) => i.cmd === 'send_request')).toBe(true);
  });
  // The pending correlation registers when the ack resolves; the streaming
  // pill is the observable that the turn is fully in flight.
  await vi.waitFor(() => {
    expect(document.body.querySelector('[data-testid="generating-pill"]')).not.toBeNull();
  });
  flushSync();
}

/** Re-script the sidebar projection and force the refresh the store would do. */
async function republish(threadList: ThreadMeta[]): Promise<void> {
  mock().respond('thread_list', threadList);
  await threads.refresh();
  flushSync();
}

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

describe('ThreadSidebar deletion via the context menu', () => {
  function contextMenu(rowEl: Element): void {
    rowEl.dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 12, clientY: 30 }),
    );
    flushSync();
  }

  it('renders no delete button on the rows in any state', async () => {
    seed();

    const instance = await mountChat();
    await republish([meta('t-no-del', 2), meta('t-still', 1)]);

    expect(document.body.querySelector('[data-testid="thread-delete"]')).toBeNull();
    expect(document.body.querySelector('.thread-delete')).toBeNull();
    // Hover styles are gone too: no rule steps the flags aside for a button
    // that no longer exists.
    const styles = [...document.styleSheets].flatMap((sheet) => {
      try {
        return [...(sheet.cssRules as CSSRuleList)];
      } catch {
        return [];
      }
    });
    expect(styles.some((r) => r.cssText.includes('.thread-delete'))).toBe(false);

    unmount(instance);
  });

  it('deletes a thread from the context menu only after the confirm click', async () => {
    seed();
    mock().respond('thread_delete', true);
    // The invocations log is a file-wide singleton: assert against a baseline.
    const delBaseline = mock().invocations.filter((i) => i.cmd === 'thread_delete').length;

    const instance = await mountChat();
    await republish([meta('t-menu-del', 2)]);

    contextMenu(row('t-menu-del'));
    const menu = document.body.querySelector('[data-testid="thread-context-menu"]');
    expect(menu).not.toBeNull();
    (
      document.body.querySelector('[data-testid="thread-delete-action"]') as HTMLButtonElement
    ).click();
    flushSync();

    // The first click only opens the confirmation dialog.
    expect(mock().invocations.filter((i) => i.cmd === 'thread_delete')).toHaveLength(delBaseline);
    expect(document.body.querySelector('[data-testid="confirm-dialog"]')).not.toBeNull();

    // After the delete the store refreshes thread_list; script it empty so
    // the sidebar update is observable.
    mock().respond('thread_list', []);
    (document.body.querySelector('[data-testid="confirm-delete"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      const deletes = mock().invocations.filter((i) => i.cmd === 'thread_delete');
      expect(deletes.length).toBe(delBaseline + 1);
      expect((deletes[deletes.length - 1].args as { threadId: string }).threadId).toBe(
        't-menu-del',
      );
      expect(document.body.querySelector('[data-testid="thread-item"]')).toBeNull();
    });

    unmount(instance);
  });

  it('cancels the context-menu delete and keeps the thread', async () => {
    seed();
    // The invocations log is a file-wide singleton: assert against a baseline.
    const delBaseline = mock().invocations.filter((i) => i.cmd === 'thread_delete').length;

    const instance = await mountChat();
    await republish([meta('t-menu-keep', 1)]);

    contextMenu(row('t-menu-keep'));
    (
      document.body.querySelector('[data-testid="thread-delete-action"]') as HTMLButtonElement
    ).click();
    flushSync();
    expect(document.body.querySelector('[data-testid="confirm-dialog"]')).not.toBeNull();

    (document.body.querySelector('[data-testid="confirm-cancel"]') as HTMLButtonElement).click();
    flushSync();
    expect(document.body.querySelector('[data-testid="confirm-dialog"]')).toBeNull();
    expect(row('t-menu-keep')).toBeDefined();
    expect(mock().invocations.filter((i) => i.cmd === 'thread_delete')).toHaveLength(delBaseline);

    unmount(instance);
  });
});

describe('ThreadSidebar inline rename', () => {
  function contextMenu(rowEl: Element): void {
    rowEl.dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 12, clientY: 30 }),
    );
    flushSync();
  }

  it('persists a background rename to the store and the backend', async () => {
    seed();
    const instance = await mountChat();
    // Rows identify by title in the DOM helpers, so the titles carry the ids.
    await republish([meta('t-open', 0), meta('t-bg', 1)]);
    await openThread('t-open', stored('t-open', [{ id: 'm1', content: 'hi' }]));
    mock()
      .respond('thread_load', stored('t-bg', []))
      .respond('thread_save', {
        id: 't-bg', title: 'Renamed', createdAt: 1, updatedAt: 1, messageCount: 0,
      })
      .respond('rename_thread', { requestId: 'rt-bg' });

    // Context menu on the background row, then Rename, then commit.
    contextMenu(row('t-bg'));
    (
      document.body.querySelector('[data-testid="thread-rename-action"]') as HTMLButtonElement
    ).click();
    flushSync();
    const input = document.body.querySelector(
      '[data-testid="thread-rename-input"]',
    ) as HTMLInputElement;
    input.value = 'Renamed';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    flushSync();

    await vi.waitFor(() =>
      expect(mock().invocations.some((i) => i.cmd === 'rename_thread')).toBe(true),
    );
    const call = mock().invocations.filter((i) => i.cmd === 'rename_thread').pop();
    expect(call?.args).toEqual({ threadId: 't-bg', name: 'Renamed' });

    unmount(instance);
  });

  it('sends the backend rename for the open thread through chat.rename', async () => {
    // The invocation log is a file-wide singleton: assert on deltas.
    const renamesBefore = mock().invocations.filter((i) => i.cmd === 'rename_thread').length;
    seed();
    const instance = await mountChat();
    await republish([meta('t-open', 0)]);
    await openThread('t-open', stored('t-open', [{ id: 'm1', content: 'hi' }]));
    mock()
      .respond('thread_save', {
        id: 't-open', title: 'Renamed open', createdAt: 0, updatedAt: 0, messageCount: 1,
      })
      .respond('thread_list', [])
      .respond('rename_thread', { requestId: 'rt-open' });

    contextMenu(row('t-open'));
    (
      document.body.querySelector('[data-testid="thread-rename-action"]') as HTMLButtonElement
    ).click();
    flushSync();
    const input = document.body.querySelector(
      '[data-testid="thread-rename-input"]',
    ) as HTMLInputElement;
    input.value = 'Renamed open';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    flushSync();

    await vi.waitFor(() =>
      expect(mock().invocations.filter((i) => i.cmd === 'rename_thread').length).toBe(
        renamesBefore + 1,
      ),
    );
    const call = mock().invocations.filter((i) => i.cmd === 'rename_thread')[renamesBefore];
    expect(call?.args).toEqual({ threadId: 't-open', name: 'Renamed open' });

    unmount(instance);
  });
});

describe('ThreadSidebar split view rewiring (plan task 3)', () => {
  function panes(): HTMLElement[] {
    return [...document.body.querySelectorAll('[data-testid="chat-pane"]')] as HTMLElement[];
  }

  function splitToast(): HTMLElement | null {
    return document.body.querySelector('[data-testid="split-toast"]');
  }

  function activePaneTitle(): string | null {
    const pane = document.body.querySelector('[data-testid="chat-pane"][data-pane-active="true"]');
    return pane?.querySelector('[data-testid="thread-title"]')?.textContent ?? null;
  }

  /** The thread id the store's active pane shows; '' for a file pane. */
  function activeThreadId(): string {
    const pane = splitView.activePane;
    return pane !== null && pane.kind === 'chat' ? pane.chat.threadId : '';
  }

  /** The message count of the store's active pane; 0 for a file pane. */
  function activePaneMessages(): number {
    const pane = splitView.activePane;
    return pane !== null && pane.kind === 'chat' ? pane.chat.messages.length : 0;
  }

  /** The thread id of a pane; '' for a file pane (it has no thread). */
  function paneThreadId(pane: ViewPane | null | undefined): string {
    if (pane === null || pane === undefined) return '';
    return pane.kind === 'chat' ? pane.chat.threadId : '';
  }

  function contextMenu(rowEl: Element): void {
    rowEl.dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 12, clientY: 30 }),
    );
    flushSync();
  }

  function menuAction(testId: string): HTMLButtonElement {
    const el = document.body.querySelector(`[data-testid="${testId}"]`) as HTMLButtonElement;
    expect(el, testId).toBeDefined();
    return el;
  }

  /** Open `threadId` in a split pane through the context menu entry. */
  async function splitOpen(threadId: string): Promise<void> {
    const opens = mock().invocations.filter((i) => i.cmd === 'get_cwd').length;
    contextMenu(row(threadId));
    menuAction('thread-split-action').click();
    flushSync();
    await vi.waitFor(() => {
      expect(mock().invocations.filter((i) => i.cmd === 'get_cwd').length).toBeGreaterThan(opens);
    });
  }

  /** Every thread loads the same one-message snapshot under its own id. */
  function scriptLoads(): void {
    mock().respondWith('thread_load', (args) => {
      const id = (args as { threadId: string }).threadId;
      return stored(id, [{ id: 'm1', content: `hello ${id}` }]);
    });
  }

  it('opens the thread in a new split pane from the first accented menu item', async () => {
    seed();
    scriptLoads();

    const instance = await mountChat();
    await republish([meta('t-a', 1), meta('t-b', 1)]);

    contextMenu(row('t-a'));
    const menu = document.body.querySelector('[data-testid="thread-context-menu"]');
    expect(menu).not.toBeNull();
    // First item, accented, no NEW badge (owner follow-up: badge dropped).
    const first = menu?.firstElementChild as HTMLElement;
    expect(first.getAttribute('data-testid')).toBe('thread-split-action');
    expect(first.classList.contains('is-new')).toBe(true);
    expect(first.textContent?.trim()).toBe('Open in split view');
    expect(first.querySelector('.badge-new')).toBeNull();

    menuAction('thread-split-action').click();
    flushSync();
    await vi.waitFor(() => {
      expect(panes()).toHaveLength(2);
      expect(activeThreadId()).toBe('t-a');
    });
    // The menu closed on the click and no dialog blocks the open.
    expect(document.body.querySelector('[data-testid="thread-context-menu"]')).toBeNull();
    expect(document.body.querySelector('[data-testid="confirm-dialog"]')).toBeNull();

    unmount(instance);
  });

  it('shows the limit toast at the pane cap and opens nothing', async () => {
    seed();
    scriptLoads();

    const instance = await mountChat();
    await republish([meta('t-a', 1), meta('t-b', 1), meta('t-c', 1)]);

    await splitOpen('t-a');
    await splitOpen('t-b');
    expect(panes()).toHaveLength(3);

    const loads = mock().invocations.filter((i) => i.cmd === 'thread_load').length;
    contextMenu(row('t-c'));
    menuAction('thread-split-action').click();
    flushSync();
    await vi.waitFor(() => expect(splitToast()).not.toBeNull());
    expect(splitToast()?.textContent).toContain('at most 3 chats');
    // Nothing opened and nothing loaded: the cap stops the open cold.
    expect(panes()).toHaveLength(3);
    expect(mock().invocations.filter((i) => i.cmd === 'thread_load').length).toBe(loads);
    // Non-modal feedback: no ConfirmDialog.
    expect(document.body.querySelector('[data-testid="confirm-dialog"]')).toBeNull();

    unmount(instance);
  });

  it('shows the load toast when the split open fails and keeps one pane', async () => {
    seed();
    mock().respondWith('thread_load', () => {
      throw new Error('no snapshot');
    });

    const instance = await mountChat();
    await republish([meta('t-broken', 1)]);

    contextMenu(row('t-broken'));
    menuAction('thread-split-action').click();
    flushSync();
    await vi.waitFor(() => expect(splitToast()).not.toBeNull());
    expect(splitToast()?.textContent).toContain('Could not open this chat in split view.');
    expect(panes()).toHaveLength(1);

    unmount(instance);
  });

  it('routes row clicks through the active pane and marks pane rows', async () => {
    seed();
    scriptLoads();

    const instance = await mountChat();
    await republish([meta('t-a', 1), meta('t-b', 1)]);

    // A row click opens the thread in the active (single) pane.
    const opens = mock().invocations.filter((i) => i.cmd === 'get_cwd').length;
    row('t-a').click();
    await vi.waitFor(() => {
      expect(mock().invocations.filter((i) => i.cmd === 'get_cwd').length).toBeGreaterThan(opens);
    });
    expect(activeThreadId()).toBe('t-a');
    expect(rowContainer('t-a').classList.contains('active')).toBe(true);

    // Opening t-b in a split pane makes its pane the active one.
    await splitOpen('t-b');
    expect(activeThreadId()).toBe('t-b');
    expect(rowContainer('t-b').classList.contains('active')).toBe(true);
    expect(rowContainer('t-a').classList.contains('active')).toBe(false);
    // t-a is open in a NON-active pane: marked, t-b is not.
    expect(rowContainer('t-a').classList.contains('in-pane')).toBe(true);
    expect(rowContainer('t-b').classList.contains('in-pane')).toBe(false);

    // Clicking the pane-open row again activates its pane, never duplicates:
    // no new pane, no second load of the thread.
    const paneCount = panes().length;
    const loads = mock().invocations.filter((i) => i.cmd === 'thread_load').length;
    row('t-a').click();
    await vi.waitFor(() => expect(activeThreadId()).toBe('t-a'));
    expect(panes().length).toBe(paneCount);
    expect(mock().invocations.filter((i) => i.cmd === 'thread_load').length).toBe(loads);
    expect(rowContainer('t-a').classList.contains('active')).toBe(true);
    expect(rowContainer('t-a').classList.contains('in-pane')).toBe(false);
    expect(rowContainer('t-b').classList.contains('in-pane')).toBe(true);

    unmount(instance);
  });

  it('starts the new chat in the active pane only', async () => {
    seed();
    scriptLoads();

    const instance = await mountChat();
    await republish([meta('t-a', 1)]);
    await splitOpen('t-a');
    expect(activeThreadId()).toBe('t-a');

    menuAction('new-chat').click();
    flushSync();
    // The active pane reset to a blank chat; the other pane keeps its thread.
    expect(splitView.panes).toHaveLength(2);
    expect(activeThreadId()).not.toBe('t-a');
    expect(activePaneMessages()).toBe(0);
    expect(activePaneTitle()).toBe('New chat');
    const other = splitView.panes.find((p) => p.id !== splitView.activePaneId);
    expect(paneThreadId(other)).toBe('');

    unmount(instance);
  });

  it('starts the new chat in the nearest chat pane when a file pane is active', async () => {
    seed();
    scriptLoads();

    const instance = await mountChat();
    await republish([meta('t-a', 1)]);
    await splitOpen('t-a');
    // A file pane opens next to the chat and becomes the active pane.
    const opened = splitView.openFile('/tmp/notes.md');
    expect(opened.ok).toBe(true);
    flushSync();
    expect(splitView.activePane?.kind).toBe('file');

    menuAction('new-chat').click();
    flushSync();
    // The new chat landed in the nearest chat pane (the left neighbour), not
    // in the file pane.
    expect(splitView.panes).toHaveLength(3);
    expect(splitView.paneOfThread('t-a')).toBeNull();
    expect(splitView.chatPanes().some((pane) => pane.chat.threadId !== 't-a')).toBe(true);

    unmount(instance);
  });

  it('renames a pane thread through that pane chat, not the background path', async () => {
    seed();
    scriptLoads();
    mock().respond('rename_thread', { requestId: 'rt-pane' });

    const instance = await mountChat();
    await republish([meta('t-a', 1), meta('t-b', 1)]);
    await splitOpen('t-a');
    await splitOpen('t-b');
    // panes: [blank, t-a, t-b]; t-a's pane is NOT the active one.
    expect(splitView.paneOfThread('t-a')?.id).not.toBe(splitView.activePaneId);

    // The invocations log is a file-wide singleton: assert against a baseline.
    const renamesBefore = mock().invocations.filter((i) => i.cmd === 'rename_thread').length;
    const loadsBefore = mock().invocations.filter((i) => i.cmd === 'thread_load').length;
    contextMenu(row('t-a'));
    menuAction('thread-rename-action').click();
    flushSync();
    const input = document.body.querySelector(
      '[data-testid="thread-rename-input"]',
    ) as HTMLInputElement;
    input.value = 'Renamed in pane';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    flushSync();

    await vi.waitFor(() =>
      expect(mock().invocations.filter((i) => i.cmd === 'rename_thread').length).toBe(
        renamesBefore + 1,
      ),
    );
    const call = mock().invocations.filter((i) => i.cmd === 'rename_thread')[renamesBefore];
    expect(call?.args).toEqual({ threadId: 't-a', name: 'Renamed in pane' });
    // The live pane path never reloads the snapshot behind the pane.
    expect(mock().invocations.filter((i) => i.cmd === 'thread_load').length).toBe(loadsBefore);
    expect(document.body.textContent).toContain('Renamed in pane');

    unmount(instance);
  });

  it('forks a pane thread inside that pane', async () => {
    seed();
    scriptLoads();

    const instance = await mountChat();
    await republish([meta('t-a', 1), meta('t-b', 1)]);
    await splitOpen('t-a');
    await splitOpen('t-b');
    const paneA = splitView.paneOfThread('t-a');
    expect(paneA?.id).not.toBe(splitView.activePaneId);

    mock().respond('fork_thread', { requestId: 'f-split', threadId: 'unused' });
    contextMenu(row('t-a'));
    menuAction('thread-fork-action').click();
    flushSync();

    await vi.waitFor(() =>
      expect(mock().invocations.some((i) => i.cmd === 'fork_thread')).toBe(true),
    );
    const forkArgs = mock().invocations.filter((i) => i.cmd === 'fork_thread').pop()?.args as {
      sourceThreadId: string;
      newThreadId: string;
    };
    expect(forkArgs.sourceThreadId).toBe('t-a');

    // The backend's terminal frame completes the fork inside t-a's pane,
    // while the active pane (t-b) stays exactly where it is.
    await new Promise((resolve) => setTimeout(resolve, 0));
    mock().emit('backend://result', {
      requestId: 'f-split',
      threadId: forkArgs.newThreadId,
      content: '✅ Thread cloned: t-a (ID: 42). 1 messages copied.',
    });
    await vi.waitFor(() => expect(paneThreadId(paneA)).toBe(forkArgs.newThreadId));
    expect(activeThreadId()).toBe('t-b');

    unmount(instance);
  });

  it('deleting a pane thread closes its pane and still deletes the thread', async () => {
    seed();
    mock().respond('thread_delete', true);
    // The invocations log is a file-wide singleton: assert against a baseline.
    const delBaseline = mock().invocations.filter((i) => i.cmd === 'thread_delete').length;
    scriptLoads();

    const instance = await mountChat();
    await republish([meta('t-a', 1)]);
    await splitOpen('t-a');
    expect(panes()).toHaveLength(2);

    contextMenu(row('t-a'));
    menuAction('thread-delete-action').click();
    flushSync();
    expect(document.body.querySelector('[data-testid="confirm-dialog"]')).not.toBeNull();

    (document.body.querySelector('[data-testid="confirm-delete"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      const deletes = mock().invocations.filter((i) => i.cmd === 'thread_delete');
      expect(deletes.length).toBe(delBaseline + 1);
      expect((deletes[deletes.length - 1].args as { threadId: string }).threadId).toBe('t-a');
    });
    // The pane showing the deleted thread closed; the shell keeps one pane.
    expect(panes()).toHaveLength(1);
    expect(splitView.paneOfThread('t-a')).toBeNull();

    unmount(instance);
  });

  it('deleting the thread of the last remaining pane starts a new chat there', async () => {
    seed();
    mock().respond('thread_delete', true);
    const delBaseline = mock().invocations.filter((i) => i.cmd === 'thread_delete').length;
    scriptLoads();

    const instance = await mountChat();
    await republish([meta('t-solo', 1)]);
    // The row click opens it in the single (active) pane.
    row('t-solo').click();
    await vi.waitFor(() => expect(activeThreadId()).toBe('t-solo'));

    contextMenu(row('t-solo'));
    menuAction('thread-delete-action').click();
    flushSync();
    (document.body.querySelector('[data-testid="confirm-delete"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(mock().invocations.filter((i) => i.cmd === 'thread_delete').length).toBe(
        delBaseline + 1,
      );
      // closePane is a no-op for the last remaining pane: the pane replaces
      // the deleted conversation with a fresh chat instead.
      expect(activeThreadId()).not.toBe('t-solo');
      expect(activePaneTitle()).toBe('New chat');
    });
    expect(panes()).toHaveLength(1);

    unmount(instance);
  });

  it('routes a collection row click through the active pane, converting the only chat pane in place', async () => {
    seed();
    mock()
      .respond('collection_list', [
        { id: 'col-1', title: 'Reads', createdAt: 10, updatedAt: 20, entryCount: 1 },
      ])
      .respond('collection_load', {
        id: 'col-1',
        title: 'Reads',
        createdAt: 10,
        updatedAt: 20,
        messages: [],
      });

    const instance = await mountChat();
    const collectionRow = document.body.querySelector(
      '[data-testid="collection-item"]',
    ) as HTMLButtonElement;
    expect(collectionRow).not.toBeNull();
    const onlyPaneId = splitView.panes[0].id;
    expect(splitView.panes).toHaveLength(1);

    collectionRow.click();
    flushSync();
    await vi.waitFor(() => {
      expect(
        document.body.querySelector('[data-testid="collection-title"]')?.textContent,
      ).toBe('Reads');
    });

    // The single chat pane became a collection pane: same pane id, same index,
    // no split view, and the sidebar stays rendered.
    expect(splitView.panes).toHaveLength(1);
    expect(splitView.panes[0].id).toBe(onlyPaneId);
    expect(splitView.panes[0].kind).toBe('collection');
    expect(splitView.activePaneId).toBe(onlyPaneId);
    expect(panes()).toHaveLength(0);
    expect(document.body.querySelectorAll('[data-testid="collection-pane"]')).toHaveLength(1);
    expect(document.body.querySelector('[data-testid="pane-divider"]')).toBeNull();
    expect(document.body.querySelector('aside.sidebar')).not.toBeNull();

    unmount(instance);
  });
});

describe('sidebar open file button (plan task 6, entry point 1)', () => {
  function openButton(): HTMLButtonElement {
    const el = document.body.querySelector('[data-testid="open-file"]');
    expect(el, 'open file button').not.toBeNull();
    return el as HTMLButtonElement;
  }

  function filePanes(): HTMLElement[] {
    return [...document.body.querySelectorAll('[data-testid="file-pane"]')] as HTMLElement[];
  }

  function splitToast(): HTMLElement | null {
    return document.body.querySelector('[data-testid="split-toast"]');
  }

  /** The canonical paths of the store's file panes, in pane order. */
  function panePaths(): string[] {
    return splitView.panes.flatMap((pane) => (pane.kind === 'file' ? [pane.path] : []));
  }

  it('shows the open file button in the sidebar header', async () => {
    seed();

    const instance = await mountChat();
    const button = openButton();
    expect(button.getAttribute('aria-label')).toBe('Open file');
    expect(button.title).toBe('Open file');

    unmount(instance);
  });

  it('opens one file pane per picked path, in picker order', async () => {
    seed();
    mock().respond('pick_view_files', ['/tmp/a.ts', '/tmp/b.md']);

    const instance = await mountChat();
    openButton().click();
    await vi.waitFor(() => expect(filePanes()).toHaveLength(2));

    expect(panePaths()).toEqual(['/tmp/a.ts', '/tmp/b.md']);
    expect(splitView.panes).toHaveLength(3);
    expect(splitToast()).toBeNull();

    unmount(instance);
  });

  it('leaves the panes unchanged when the picker is cancelled', async () => {
    seed();
    mock().respond('pick_view_files', []);

    const instance = await mountChat();
    const before = splitView.panes.length;
    openButton().click();
    await vi.waitFor(() =>
      expect(mock().invocations.some((i) => i.cmd === 'pick_view_files')).toBe(true),
    );
    flushSync();

    expect(splitView.panes).toHaveLength(before);
    expect(filePanes()).toHaveLength(0);
    expect(splitToast()).toBeNull();

    unmount(instance);
  });

  it('reports the pane cap in the toast and adds no pane beyond it', async () => {
    seed();
    mock().respond('pick_view_files', ['/tmp/a.ts', '/tmp/b.md', '/tmp/c.rs']);

    const instance = await mountChat();
    openButton().click();
    await vi.waitFor(() =>
      expect(splitToast()?.textContent).toBe('Split view holds at most 3 panes. Close a pane first.'),
    );

    expect(splitView.panes).toHaveLength(3);
    expect(panePaths()).toEqual(['/tmp/a.ts', '/tmp/b.md']);

    unmount(instance);
  });

  it('reports a failed picker invocation in the toast', async () => {
    seed();
    mock().respond('pick_view_files', new Error('picker is gone'));

    const instance = await mountChat();
    const before = splitView.panes.length;
    openButton().click();
    await vi.waitFor(() =>
      expect(splitToast()?.textContent).toBe('Could not open the file picker.'),
    );

    expect(splitView.panes).toHaveLength(before);
    expect(filePanes()).toHaveLength(0);

    unmount(instance);
  });
});
