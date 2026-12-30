import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import ChatScreen from '../ChatScreen.svelte';
import { SPLIT_VIEW_STORAGE_KEY } from './splitView.svelte';
import { transport } from '../../transport';
import type { MockTransport } from '../../transport/mock';
import type { StoredThread } from '../../transport/types';

// Same conventions as ChatScreen.test.ts: shared Svelte runtime + store
// singletons, every test scripts the full seed set it depends on.
const mock = () => transport as MockTransport;
beforeEach(() => {
  mock().reset();
});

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
    .respond('send_request', { requestId: 'r-actions' })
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
  mock().emit('backend://result', { requestId: 'r-actions', threadId, content: answer });
  await vi.waitFor(() => {
    expect(document.body.querySelectorAll('[data-testid="msg-assistant"]').length).toBe(1);
  });
}

/** The transcript's message bubbles, in render order. */
function bubbles(): HTMLElement[] {
  return [
    ...document.body.querySelectorAll<HTMLElement>(
      '[data-testid="msg-user"], [data-testid="msg-assistant"]',
    ),
  ];
}

function lastStoredThread(): StoredThread {
  const save = mock().invocations.filter((i) => i.cmd === 'thread_save').pop();
  return (save?.args as { thread: StoredThread }).thread;
}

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

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

describe('per-message action row', () => {
  it('shows copy, delete and forward on a settled message', async () => {
    seed();
    const instance = mount(ChatScreen, { target: target() });
    flushSync();
    await runTurn('hello', 'Hi there.');

    const rows = [...document.body.querySelectorAll('[data-testid="msg-actions"]')];
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.querySelector('[data-testid="msg-action-copy"]')).not.toBeNull();
      expect(row.querySelector('[data-testid="msg-action-delete"]')).not.toBeNull();
      expect(row.querySelector('[data-testid="msg-action-forward"]')).not.toBeNull();
    }

    unmount(instance);
  });

  it('shows copy only on the streaming message (no delete, no forward mid-turn)', async () => {
    seed();
    const instance = mount(ChatScreen, { target: target() });
    flushSync();
    type('still streaming');
    (document.body.querySelector('[data-testid="send-btn"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(document.body.querySelector('[data-testid="generating-pill"]')).not.toBeNull();
    });

    const assistantRow = [...document.body.querySelectorAll('[data-testid="msg-actions"]')].pop() as HTMLElement;
    expect(assistantRow.querySelector('[data-testid="msg-action-copy"]')).not.toBeNull();
    expect(assistantRow.querySelector('[data-testid="msg-action-delete"]')).toBeNull();
    expect(assistantRow.querySelector('[data-testid="msg-action-forward"]')).toBeNull();

    unmount(instance);
  });

  it('copy writes the message text to the clipboard', async () => {
    seed();
    const instance = mount(ChatScreen, { target: target() });
    flushSync();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
      writable: true,
    });
    await runTurn('say hi', 'Hi there.');

    const rows = [...document.body.querySelectorAll('[data-testid="msg-actions"]')];
    const assistantRow = rows.pop() as HTMLElement;
    (assistantRow.querySelector('[data-testid="msg-action-copy"]') as HTMLButtonElement).click();

    await vi.waitFor(() => {
      expect(writeText).toHaveBeenCalledWith('Hi there.');
    });

    unmount(instance);
  });

  it('copy writes only the selected fragment when text is selected in the message', async () => {
    seed();
    const instance = mount(ChatScreen, { target: target() });
    flushSync();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
      writable: true,
    });
    await runTurn('say hi', 'Hi there, friend.');

    const assistantBubble = document.body.querySelector(
      '[data-testid="msg-assistant"]',
    ) as HTMLElement;
    stubSelection('Hi there', assistantBubble);
    const assistantRow = assistantBubble.parentElement?.querySelector(
      '[data-testid="msg-actions"]',
    ) as HTMLElement;
    (assistantRow.querySelector('[data-testid="msg-action-copy"]') as HTMLButtonElement).click();

    await vi.waitFor(() => {
      expect(writeText).toHaveBeenCalledWith('Hi there');
    });

    unmount(instance);
  });

  it('copy keeps the selection sampled on mousedown when the click has already collapsed it', async () => {
    seed();
    const instance = mount(ChatScreen, { target: target() });
    flushSync();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
      writable: true,
    });
    await runTurn('say hi', 'Hi there, friend.');

    const assistantBubble = document.body.querySelector(
      '[data-testid="msg-assistant"]',
    ) as HTMLElement;
    const assistantRow = assistantBubble.parentElement?.querySelector(
      '[data-testid="msg-actions"]',
    ) as HTMLElement;
    stubSelection('Hi there\nfriend.', assistantBubble);
    assistantRow.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    // WebKit collapses the selection when the press lands on the button: by
    // the click event the live selection is a collapsed caret.
    const collapsed = document.createRange();
    collapsed.setStart(assistantBubble, 0);
    collapsed.collapse(true);
    vi.spyOn(window, 'getSelection').mockReturnValue({
      isCollapsed: true,
      rangeCount: 1,
      getRangeAt: () => collapsed,
      toString: () => '',
    } as unknown as Selection);
    (assistantRow.querySelector('[data-testid="msg-action-copy"]') as HTMLButtonElement).click();

    await vi.waitFor(() => {
      expect(writeText).toHaveBeenCalledWith('Hi there\nfriend.');
    });

    unmount(instance);
  });

  it('copy ignores a selection outside the message and writes the whole message', async () => {
    seed();
    const instance = mount(ChatScreen, { target: target() });
    flushSync();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
      writable: true,
    });
    await runTurn('say hi', 'Hi there.');

    const userBubble = document.body.querySelector('[data-testid="msg-user"]') as HTMLElement;
    stubSelection('say hi', userBubble);
    const assistantBubble = document.body.querySelector(
      '[data-testid="msg-assistant"]',
    ) as HTMLElement;
    const assistantRow = assistantBubble.parentElement?.querySelector(
      '[data-testid="msg-actions"]',
    ) as HTMLElement;
    (assistantRow.querySelector('[data-testid="msg-action-copy"]') as HTMLButtonElement).click();

    await vi.waitFor(() => {
      expect(writeText).toHaveBeenCalledWith('Hi there.');
    });

    unmount(instance);
  });
});

describe('delete (UI-only hide) with strict confirmation', () => {
  it('hides the bubble only after the dialog confirms; the stored history keeps the message', async () => {
    seed();
    const instance = mount(ChatScreen, { target: target() });
    flushSync();
    await runTurn('remember this', 'I will.');

    const userBubble = document.body.querySelector('[data-testid="msg-user"]') as HTMLElement;
    const row = userBubble.parentElement?.querySelector('[data-testid="msg-actions"]') as HTMLElement;
    (row.querySelector('[data-testid="msg-action-delete"]') as HTMLButtonElement).click();
    flushSync();

    // Strict confirmation: nothing hidden before the dialog resolves.
    expect(document.body.querySelector('[data-testid="confirm-dialog"]')).not.toBeNull();
    expect(bubbles()).toHaveLength(2);

    (document.body.querySelector('[data-testid="confirm-cancel"]') as HTMLButtonElement).click();
    flushSync();
    expect(document.body.querySelector('[data-testid="confirm-dialog"]')).toBeNull();
    expect(bubbles()).toHaveLength(2);

    (row.querySelector('[data-testid="msg-action-delete"]') as HTMLButtonElement).click();
    flushSync();
    (document.body.querySelector('[data-testid="confirm-delete"]') as HTMLButtonElement).click();
    flushSync();

    // Transcript projection only: the user bubble is gone, the answer stays.
    expect(bubbles().map((b) => b.getAttribute('data-testid'))).toEqual(['msg-assistant']);
    // The hide bar offers the restore affordance.
    expect(document.body.querySelector('[data-testid="hidden-bar"]')).not.toBeNull();

    // The last snapshot the thread store saw still carries BOTH messages:
    // the hide never serializes, the history is untouched.
    const stored = lastStoredThread();
    expect(stored.messages.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(stored.messages[0].content).toBe('remember this');

    unmount(instance);
  });

  it('restores hidden messages from the hidden bar', async () => {
    seed();
    const instance = mount(ChatScreen, { target: target() });
    flushSync();
    await runTurn('remember this', 'I will.');

    const userBubble = document.body.querySelector('[data-testid="msg-user"]') as HTMLElement;
    const row = userBubble.parentElement?.querySelector('[data-testid="msg-actions"]') as HTMLElement;
    (row.querySelector('[data-testid="msg-action-delete"]') as HTMLButtonElement).click();
    flushSync();
    (document.body.querySelector('[data-testid="confirm-delete"]') as HTMLButtonElement).click();
    flushSync();
    expect(bubbles()).toHaveLength(1);

    (document.body.querySelector('[data-testid="hidden-restore"]') as HTMLButtonElement).click();
    flushSync();

    expect(bubbles()).toHaveLength(2);
    expect(document.body.querySelector('[data-testid="hidden-bar"]')).toBeNull();

    unmount(instance);
  });

  it('reaches the same confirmation from the context menu Delete item', async () => {
    seed();
    const instance = mount(ChatScreen, { target: target() });
    flushSync();
    await runTurn('remember this', 'I will.');

    const bubble = document.body.querySelector('[data-testid="msg-user"]') as HTMLElement;
    bubble.dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 300, clientY: 200 }),
    );
    flushSync();
    (document.body.querySelector('[data-testid="msg-delete-action"]') as HTMLButtonElement).click();
    flushSync();

    expect(document.body.querySelector('[data-testid="confirm-dialog"]')).not.toBeNull();
    (document.body.querySelector('[data-testid="confirm-delete"]') as HTMLButtonElement).click();
    flushSync();

    expect(bubbles().map((b) => b.getAttribute('data-testid'))).toEqual(['msg-assistant']);

    unmount(instance);
  });
});
