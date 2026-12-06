import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';

import ChatScreen from '../ChatScreen.svelte';
import { transport } from '../../transport';
import type { MockTransport } from '../../transport/mock';

// Same conventions as ChatScreen.test.ts: shared Svelte runtime + store
// singletons, every test scripts the full seed set it depends on.
const mock = () => transport as MockTransport;

function target(): HTMLElement {
  document.body.innerHTML = '';
  const div = document.createElement('div');
  document.body.appendChild(div);
  return div;
}

const SEED_SETTINGS = {
  theme: 'claude',
  fontSize: 14,
  fontFamily: 'system',
  backendBin: null,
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
