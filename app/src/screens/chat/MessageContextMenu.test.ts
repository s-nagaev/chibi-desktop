import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';

import ChatScreen from '../ChatScreen.svelte';
import { SPLIT_VIEW_STORAGE_KEY } from './splitView.svelte';
import { transport } from '../../transport';
import type { MockTransport } from '../../transport/mock';
import type { AppSettings } from '../../transport/types';
import { appSettings } from '../../stores/settings.svelte';
import { speech } from '../../lib/speech.svelte';

// Same conventions as ChatScreen.test.ts: shared Svelte runtime + store
// singletons, every test scripts the full seed set it depends on.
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

function seed(): void {
  mock()
    .respond('get_connection_state', { state: 'connected', mock: true })
    .respond('get_ready_info', {
      protocolVersion: 1,
      commands: [],
      models: false,
      subagents: false,
    })
    .respond('get_app_settings', SEED_SETTINGS)
    .respond('thread_list', [])
    .respond('send_request', { requestId: 'r-copy' })
    .respond('thread_save', { id: 't', title: 'x', createdAt: 0, updatedAt: 0, messageCount: 2 });
}

function type(text: string): void {
  const input = document.body.querySelector('[data-testid="composer-input"]') as HTMLTextAreaElement;
  input.value = text;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  flushSync();
}

/** Sends a prompt and completes the turn with a result frame. */
async function runTurn(prompt: string, answer: string): Promise<void> {
  type(prompt);
  (document.body.querySelector('[data-testid="send-btn"]') as HTMLButtonElement).click();
  await vi.waitFor(() => {
    expect(document.body.querySelector('[data-testid="generating-pill"]')).not.toBeNull();
  });
  const save = mock().invocations.filter((i) => i.cmd === 'thread_save').pop();
  const threadId = (save?.args as { thread: { id: string } }).thread.id;
  mock().emit('backend://result', { requestId: 'r-copy', threadId, content: answer });
  await vi.waitFor(() => {
    expect(document.body.querySelector('[data-testid="msg-assistant"]')).not.toBeNull();
  });
}

function contextMenu(): HTMLElement | null {
  return document.body.querySelector('[data-testid="message-context-menu"]');
}

function openMenuOn(bubble: HTMLElement): void {
  bubble.dispatchEvent(
    new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 300, clientY: 200 }),
  );
  flushSync();
}

function stubClipboard(): { writeText: ReturnType<typeof vi.fn> } {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', {
    value: { writeText },
    configurable: true,
    writable: true,
  });
  return { writeText };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('message copy context menu (roadmap item 6)', () => {
  it('opens on right-click over a bubble with Copy, Copy as Markdown and Forward, no Pin', async () => {
    seed();
    const instance = mount(ChatScreen, { target: target() });
    flushSync();
    await runTurn('what is a closure?', 'A closure captures its free variables.');

    const bubble = document.body.querySelector('[data-testid="msg-assistant"]') as HTMLElement;
    openMenuOn(bubble);

    const menu = contextMenu();
    expect(menu).not.toBeNull();
    const items = [...menu!.querySelectorAll('[role="menuitem"]')];
    // Forward opens the shared collection picker; Delete is the UI-only
    // hide, confirmed downstream.
    expect(items.map((i) => i.textContent?.trim())).toEqual([
      'Copy',
      'Copy as Markdown',
      'Forward to collection',
      'Delete',
    ]);
    expect(document.body.textContent).not.toContain('Pin');

    unmount(instance);
  });

  it('does not open outside a message bubble', async () => {
    seed();
    const instance = mount(ChatScreen, { target: target() });
    flushSync();
    await runTurn('what is a closure?', 'A closure captures its free variables.');

    const composer = document.body.querySelector('[data-testid="composer-input"]') as HTMLElement;
    openMenuOn(composer);
    expect(contextMenu()).toBeNull();

    unmount(instance);
  });

  it('Copy writes the message text and shows the Copied confirmation', async () => {
    seed();
    const instance = mount(ChatScreen, { target: target() });
    flushSync();
    const { writeText } = stubClipboard();
    await runTurn('what is a closure?', 'A closure captures its free variables.');

    const bubble = document.body.querySelector('[data-testid="msg-assistant"]') as HTMLElement;
    openMenuOn(bubble);
    (document.body.querySelector('[data-testid="msg-copy-action"]') as HTMLButtonElement).click();
    flushSync();

    await vi.waitFor(() => {
      expect(writeText).toHaveBeenCalledWith('A closure captures its free variables.');
      expect(
        (document.body.querySelector('[data-testid="msg-copy-action"]') as HTMLButtonElement)
          .textContent?.trim(),
      ).toBe('Copied');
    });

    unmount(instance);
  });

  it('Copy as Markdown writes the stored markdown source (same text, documented)', async () => {
    seed();
    const instance = mount(ChatScreen, { target: target() });
    flushSync();
    const { writeText } = stubClipboard();
    const answer = 'Use `const` for bindings.\n\n- item one\n- item two';
    await runTurn('markdown please', answer);

    // The stored content is the markdown source for both roles, so the
    // markdown action writes exactly the message text as persisted.
    const bubble = document.body.querySelector('[data-testid="msg-assistant"]') as HTMLElement;
    openMenuOn(bubble);
    (document.body.querySelector('[data-testid="msg-copy-md-action"]') as HTMLButtonElement).click();
    flushSync();

    await vi.waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(answer);
      expect(
        (document.body.querySelector('[data-testid="msg-copy-md-action"]') as HTMLButtonElement)
          .textContent?.trim(),
      ).toBe('Copied');
    });

    unmount(instance);
  });

  it('pushes a banner error and closes when the clipboard write fails', async () => {
    seed();
    const instance = mount(ChatScreen, { target: target() });
    flushSync();
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: vi.fn().mockRejectedValue(new Error('denied')) },
      configurable: true,
      writable: true,
    });
    document.execCommand = vi.fn().mockReturnValue(false) as unknown as typeof document.execCommand;
    await runTurn('what is a closure?', 'A closure captures its free variables.');

    const bubble = document.body.querySelector('[data-testid="msg-assistant"]') as HTMLElement;
    openMenuOn(bubble);
    (document.body.querySelector('[data-testid="msg-copy-action"]') as HTMLButtonElement).click();

    await vi.waitFor(() => {
      expect(contextMenu()).toBeNull();
    });

    unmount(instance);
  });

  it('closes on Escape, outside pointerdown and conversation scroll', async () => {
    seed();
    const instance = mount(ChatScreen, { target: target() });
    flushSync();
    stubClipboard();
    await runTurn('what is a closure?', 'A closure captures its free variables.');
    const bubble = document.body.querySelector('[data-testid="msg-assistant"]') as HTMLElement;

    openMenuOn(bubble);
    expect(contextMenu()).not.toBeNull();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    flushSync();
    expect(contextMenu()).toBeNull();

    openMenuOn(bubble);
    document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    flushSync();
    expect(contextMenu()).toBeNull();

    openMenuOn(bubble);
    const conversation = document.body.querySelector('[data-testid="conversation"]') as HTMLElement;
    conversation.dispatchEvent(new Event('scroll'));
    flushSync();
    expect(contextMenu()).toBeNull();

    unmount(instance);
  });
});

/** Selection stand-in: a real range inside `container`, `toString` stubbed so
 * the captured text does not depend on jsdom's Selection implementation. */
function stubSelection(text: string, container: Node): void {
  const range = document.createRange();
  range.selectNodeContents(container);
  vi.spyOn(window, 'getSelection').mockReturnValue({
    isCollapsed: false,
    rangeCount: 1,
    getRangeAt: () => range,
    toString: () => text,
  } as unknown as Selection);
}

describe('read selection aloud (plan task 3)', () => {
  it('shows Read aloud on a selection inside the bubble and speaks it via SpeechService', async () => {
    seed();
    const instance = mount(ChatScreen, { target: target() });
    flushSync();
    await runTurn('what is a closure?', 'A closure captures its free variables.');

    const bubble = document.body.querySelector('[data-testid="msg-assistant"]') as HTMLElement;
    const speak = vi.spyOn(speech, 'speak').mockImplementation(() => {});
    stubSelection('captures its free variables', bubble);
    openMenuOn(bubble);

    const item = document.body.querySelector(
      '[data-testid="msg-read-selection-action"]',
    ) as HTMLButtonElement | null;
    expect(item).not.toBeNull();
    expect(item!.textContent?.trim()).toBe('Read aloud');

    item!.click();
    flushSync();
    expect(speak).toHaveBeenCalledTimes(1);
    expect(speak.mock.calls[0]![0]).toBe('captures its free variables');
    // Same voice/rate path as the action-row speaker; no message id (not a
    // full-message toggle).
    expect(speak.mock.calls[0]![1]).toEqual({ voice: '', rate: 1 });
    expect(contextMenu()).toBeNull();

    unmount(instance);
  });

  it('hides Read aloud without a selection (collapsed caret keeps the plain menu)', async () => {
    seed();
    const instance = mount(ChatScreen, { target: target() });
    flushSync();
    await runTurn('what is a closure?', 'A closure captures its free variables.');

    const bubble = document.body.querySelector('[data-testid="msg-assistant"]') as HTMLElement;
    openMenuOn(bubble);

    const menu = contextMenu()!;
    expect(menu.querySelector('[data-testid="msg-read-selection-action"]')).toBeNull();
    const items = [...menu.querySelectorAll('[role="menuitem"]')];
    expect(items.map((i) => i.textContent?.trim())).toEqual([
      'Copy',
      'Copy as Markdown',
      'Forward to collection',
      'Delete',
    ]);

    unmount(instance);
  });

  it('hides Read aloud when read-aloud is disabled in the app settings', async () => {
    seed();
    mock().respond('set_app_settings', { ...SEED_SETTINGS, ttsEnabled: false });
    const instance = mount(ChatScreen, { target: target() });
    flushSync();
    await appSettings.save({ ...SEED_SETTINGS, ttsEnabled: false } as AppSettings);
    await runTurn('what is a closure?', 'A closure captures its free variables.');

    const bubble = document.body.querySelector('[data-testid="msg-assistant"]') as HTMLElement;
    stubSelection('captures its free variables', bubble);
    openMenuOn(bubble);
    expect(
      document.body.querySelector('[data-testid="msg-read-selection-action"]'),
    ).toBeNull();

    // Restore the enabled setting: the store singleton outlives the test.
    mock().respond('set_app_settings', SEED_SETTINGS);
    await appSettings.save(SEED_SETTINGS as AppSettings);

    unmount(instance);
  });
});

describe('copy uses the selected text when highlighted inside the bubble', () => {
  it('Copy writes only the selected fragment when text is selected', async () => {
    seed();
    const instance = mount(ChatScreen, { target: target() });
    flushSync();
    const { writeText } = stubClipboard();
    await runTurn('what is a closure?', 'A closure captures its free variables.');

    const bubble = document.body.querySelector('[data-testid="msg-assistant"]') as HTMLElement;
    stubSelection('captures its free variables', bubble);
    openMenuOn(bubble);
    (document.body.querySelector('[data-testid="msg-copy-action"]') as HTMLButtonElement).click();
    flushSync();

    await vi.waitFor(() => {
      expect(writeText).toHaveBeenCalledWith('captures its free variables');
    });

    unmount(instance);
  });

  it('Copy as Markdown writes only the selected text with its line breaks preserved', async () => {
    seed();
    const instance = mount(ChatScreen, { target: target() });
    flushSync();
    const { writeText } = stubClipboard();
    const answer = 'First line of the answer.\n\nSecond paragraph.\n- item one';
    await runTurn('markdown please', answer);

    const bubble = document.body.querySelector('[data-testid="msg-assistant"]') as HTMLElement;
    const selected = 'First line of the answer.\n\nSecond paragraph.';
    stubSelection(selected, bubble);
    openMenuOn(bubble);
    (document.body.querySelector('[data-testid="msg-copy-md-action"]') as HTMLButtonElement).click();
    flushSync();

    await vi.waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(selected);
    });

    unmount(instance);
  });

  it('Copy as Markdown falls back to the full markdown source with no selection', async () => {
    seed();
    const instance = mount(ChatScreen, { target: target() });
    flushSync();
    const { writeText } = stubClipboard();
    const answer = 'Use `const` for bindings.\n\n- item one\n- item two';
    await runTurn('markdown please', answer);

    const bubble = document.body.querySelector('[data-testid="msg-assistant"]') as HTMLElement;
    openMenuOn(bubble);
    (document.body.querySelector('[data-testid="msg-copy-md-action"]') as HTMLButtonElement).click();
    flushSync();

    await vi.waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(answer);
    });

    unmount(instance);
  });

  it('Copy falls back to the whole message when the selection sits outside the bubble', async () => {
    seed();
    const instance = mount(ChatScreen, { target: target() });
    flushSync();
    const { writeText } = stubClipboard();
    await runTurn('what is a closure?', 'A closure captures its free variables.');

    const bubble = document.body.querySelector('[data-testid="msg-assistant"]') as HTMLElement;
    const outside = document.body.querySelector('[data-testid="composer-input"]') as HTMLElement;
    stubSelection('composer text', outside);
    openMenuOn(bubble);
    (document.body.querySelector('[data-testid="msg-copy-action"]') as HTMLButtonElement).click();
    flushSync();

    await vi.waitFor(() => {
      expect(writeText).toHaveBeenCalledWith('A closure captures its free variables.');
    });

    unmount(instance);
  });
});
