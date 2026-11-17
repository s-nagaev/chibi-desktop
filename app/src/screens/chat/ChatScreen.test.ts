import { flushSync, mount, unmount } from 'svelte';
import { describe, expect, it, vi } from 'vitest';

import ChatScreen from '../ChatScreen.svelte';
import { transport } from '../../transport';
import type { MockTransport } from '../../transport/mock';
import type { ThreadMeta } from '../../transport/types';

// Same conventions as App.test.ts: shared Svelte runtime + store singletons,
// every test scripts the full seed set it depends on.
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

function seed(
  overrides: { threadList?: ThreadMeta[]; models?: boolean } = {},
): void {
  mock()
    .respond('get_connection_state', { state: 'connected', mock: true })
    .respond('get_ready_info', {
      protocolVersion: 1,
      commands: [],
      models: overrides.models ?? false,
    })
    .respond('get_app_settings', SEED_SETTINGS)
    .respond('thread_list', overrides.threadList ?? []);
  if (overrides.models) mock().respond('list_models', CATALOG);
}
function type(text: string): void {
  const input = document.body.querySelector('[data-testid="composer-input"]') as HTMLTextAreaElement;
  input.value = text;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  flushSync();
}

function sendCurrent(): void {
  (document.body.querySelector('[data-testid="send-btn"]') as HTMLButtonElement).click();
}

/**
 * The screen mints its thread id internally; the thread_save snapshot (sent
 * on every turn) is the observable that carries it.
 */
function currentThreadId(): string {
  const save = mock().invocations.filter((i) => i.cmd === 'thread_save').pop();
  return (save?.args as { thread: { id: string } }).thread.id;
}

/**
 * jsdom has no layout engine, so scrollHeight/clientHeight are always 0 and
 * scrollTop never moves. The sticky-scroll behaviour reads exactly those
 * numbers: stub them on the live element and let the test drive the reader's
 * position with real scroll events.
 */
interface ConversationBox {
  /** Yields the conversation to the event loop, then reports scrollTop. */
  top(): number;
  setContent(px: number): void;
  scrollTo(top: number): void;
}

function conversationBox(): ConversationBox {
  const el = document.body.querySelector('[data-testid="conversation"]') as HTMLElement;
  const viewport = 400;
  let content = 0;
  let top = 0;
  Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => content });
  Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => viewport });
  Object.defineProperty(el, 'scrollTop', {
    configurable: true,
    get: () => top,
    set: (value: number) => {
      top = value;
    },
  });
  return {
    top: () => top,
    setContent: (px: number) => {
      content = px;
    },
    scrollTo: (value: number) => {
      top = value;
      el.dispatchEvent(new Event('scroll'));
      flushSync();
    },
  };
}

async function sendPrompt(text: string): Promise<void> {
  type(text);
  sendCurrent();
  await vi.waitFor(() => {
    expect(document.body.querySelector('[data-testid="generating-pill"]')).not.toBeNull();
  });
}

describe('ChatScreen (UI-level, over MockTransport)', () => {
  it('renders sidebar, composer and empty state', () => {
    seed();
    const instance = mount(ChatScreen, { target: target() });
    flushSync();

    expect(document.body.querySelector('[data-testid="chat-screen"]')).not.toBeNull();
    expect(document.body.querySelector('[data-testid="composer-input"]')).not.toBeNull();
    expect(document.body.querySelector('[data-testid="new-chat"]')).not.toBeNull();
    expect(document.body.querySelector('[data-testid="chat-empty"]')).not.toBeNull();
    expect(document.body.querySelector('[data-testid="thread-title"]')?.textContent).toBe('New chat');

    unmount(instance);
  });

  it('renders the backend catalog in the selector and sends the picked id', async () => {
    seed({ models: true });
    mock()
      .respond('send_request', { requestId: 'r-ui-model' })
      .respond('thread_save', { id: 't', title: 'x', createdAt: 0, updatedAt: 0, messageCount: 2 });

    const instance = mount(ChatScreen, { target: target() });
    flushSync();

    const select = document.body.querySelector(
      'select#composer-model-select',
    ) as HTMLSelectElement;
    await vi.waitFor(() => {
      expect(select.options.length).toBe(2);
      expect(document.body.querySelector('[data-testid="composer-models"]')?.getAttribute('data-models-state')).toBe('ready');
    });
    // Rendered text is the display name, the value is the model id.
    expect([...select.options].map((o) => o.textContent)).toEqual(['GLM 5.3 Flash', 'DeepSeek 4.1 Flash']);
    expect(select.disabled).toBe(false);

    select.value = 'deepseek-v4.1-flash';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    flushSync();

    type('cheap please');
    sendCurrent();
    await vi.waitFor(() => {
      const sends = mock().invocations.filter((i) => i.cmd === 'send_request');
      expect(sends.length).toBe(1);
      expect((sends[0].args as { model: string | null }).model).toBe('deepseek-v4.1-flash');
    });

    unmount(instance);
  });

  it('leaves the selector disabled when the backend does not advertise models', async () => {
    seed();
    const baseline = mock().invocations.filter((i) => i.cmd === 'list_models').length;
    const instance = mount(ChatScreen, { target: target() });
    flushSync();

    await vi.waitFor(() => {
      expect(document.body.querySelector('[data-testid="composer-models"]')?.getAttribute('data-models-state')).toBe('unsupported');
    });
    const select = document.body.querySelector(
      'select#composer-model-select',
    ) as HTMLSelectElement;
    expect(select.disabled).toBe(true);
    expect(select.options.length).toBe(0);
    // The capability gate: the backend is never asked for a catalog it lacks.
    expect(mock().invocations.filter((i) => i.cmd === 'list_models').length).toBe(baseline);

    unmount(instance);
  });

  it('lists saved threads and opens one through thread_load', async () => {
    seed({
      threadList: [
        {
          id: 't-old',
          title: 'Old chat',
          createdAt: 0,
          updatedAt: Date.now(),
          messageCount: 2,
          lastModel: 'glm-5.3',
        },
      ],
    });
    mock()
      .respond('thread_load', {
        id: 't-old',
        title: 'Old chat',
        messages: [
          { id: 'm1', role: 'user', content: 'old question' },
          { id: 'm2', role: 'assistant', content: 'old answer' },
        ],
        lastModel: 'glm-5.3',
      })
      .respond('get_cwd', undefined);

    const instance = mount(ChatScreen, { target: target() });
    flushSync();

    await vi.waitFor(() => {
      const item = document.body.querySelector('[data-testid="thread-item"]');
      expect(item?.textContent).toContain('Old chat');
    });
    const item = document.body.querySelector('[data-testid="thread-item"]');
    (item as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(
        [...document.body.querySelectorAll('[data-testid="msg-user"]')].some((n) =>
          n.textContent?.includes('old question'),
        ),
      ).toBe(true);
      expect(document.body.querySelector('[data-testid="thread-title"]')?.textContent).toBe(
        'old question',
      );
    });

    unmount(instance);
  });

  it('sends a prompt, renders streaming state and the final answer', async () => {
    seed();
    mock()
      .respond('send_request', { requestId: 'r-ui-1' })
      .respond('thread_save', { id: 't', title: 'x', createdAt: 0, updatedAt: 0, messageCount: 2 });

    const instance = mount(ChatScreen, { target: target() });
    flushSync();

    type('show me the module layout');
    sendCurrent();
    await vi.waitFor(() => {
      expect(document.body.querySelector('[data-testid="msg-user"]')?.textContent).toContain(
        'module layout',
      );
      expect(document.body.querySelector('[data-testid="generating-pill"]')).not.toBeNull();
      expect(document.body.querySelector('[data-testid="stream-caret"]')).not.toBeNull();
      expect(document.body.querySelector('[data-testid="activity-line"]')?.textContent).toContain(
        'Generating',
      );
    });
    const threadId = currentThreadId();

    mock().emit('backend://delta', {
      requestId: 'r-ui-1',
      threadId,
      text: 'Here is the plan.',
    });
    flushSync();

    mock().emit('backend://result', {
      requestId: 'r-ui-1',
      threadId,
      content: 'Here is the plan:\n\n- extract protocol\n- extract client',
      model: 'glm-5.3-flash',
    });
    await vi.waitFor(() => {
      expect(document.body.querySelector('[data-testid="generating-pill"]')).toBeNull();
      expect(document.body.querySelector('[data-testid="activity-line"]')).toBeNull();
      const assistant = document.body.querySelector('[data-testid="msg-assistant"]');
      expect(assistant?.textContent).toContain('Here is the plan');
      expect(assistant?.querySelectorAll('li').length).toBe(2);
    });

    unmount(instance);
  });

  it('shows inline error for a cancelled request', async () => {
    seed();
    mock()
      .respond('send_request', { requestId: 'r-ui-2' })
      .respond('thread_save', { id: 't', title: 'x', createdAt: 0, updatedAt: 0, messageCount: 2 });

    const instance = mount(ChatScreen, { target: target() });
    flushSync();
    type('long task');
    sendCurrent();
    await vi.waitFor(() => {
      expect(document.body.querySelector('[data-testid="generating-pill"]')).not.toBeNull();
    });
    const threadId = currentThreadId();

    mock().emit('backend://error', {
      requestId: 'r-ui-2',
      threadId,
      code: 'cancelled',
      message: 'interrupted by user',
    });
    await vi.waitFor(() => {
      const error = document.body.querySelector('[data-testid="msg-error"]');
      expect(error?.textContent?.trim()).toBe('Cancelled');
      expect(document.body.querySelector('[data-testid="generating-pill"]')).toBeNull();
    });

    unmount(instance);
  });

  it('offers slash-command completion from the popup', () => {
    seed();
    const instance = mount(ChatScreen, { target: target() });
    flushSync();

    type('/c');
    const popup = document.body.querySelector('[data-testid="slash-popup"]');
    expect(popup).not.toBeNull();
    const options = [...document.body.querySelectorAll('[data-testid="slash-option"]')];
    expect(options.map((o) => o.querySelector('.name')?.textContent)).toEqual(['/cwd', '/clear']);

    type('/clear');
    // Local command hint appears under the box (no dispatch until Enter).
    expect(document.body.querySelector('[data-testid="slash-hint"]')?.textContent).toContain(
      'Clear the current conversation',
    );

    unmount(instance);
  });

  it('dispatches /clear locally without a send_request', () => {
    seed();
    const instance = mount(ChatScreen, { target: target() });
    flushSync();
    const baseline = mock().invocations.filter((i) => i.cmd === 'send_request').length;
    type('/clear');
    sendCurrent();
    flushSync();
    expect(mock().invocations.filter((i) => i.cmd === 'send_request').length).toBe(baseline);
    expect(document.body.querySelector('[data-testid="chat-empty"]')).not.toBeNull();

    unmount(instance);
  });

  it('marks in-flight requests lost on disconnect and offers re-submit', async () => {
    seed();
    mock()
      .respond('send_request', { requestId: 'r-ui-3' })
      .respond('thread_save', { id: 't', title: 'x', createdAt: 0, updatedAt: 0, messageCount: 2 });

    const instance = mount(ChatScreen, { target: target() });
    flushSync();
    type('will be lost');
    sendCurrent();
    await vi.waitFor(() => {
      expect(document.body.querySelector('[data-testid="generating-pill"]')).not.toBeNull();
    });

    mock().emit('backend://connection', { state: 'disconnected', detail: 'pipe broken' });
    await vi.waitFor(() => {
      const banner = document.body.querySelector('[data-testid="lost-banner"]');
      expect(banner?.textContent?.replace(/\s+/g, ' ')).toContain(
        '1 request never completed',
      );
      expect(document.body.querySelector('[data-testid="msg-lost"]')).not.toBeNull();
    });

    // Re-submit re-sends the same prompt as a new request.
    const baseline = mock().invocations.filter((i) => i.cmd === 'send_request').length;
    mock().respond('send_request', { requestId: 'r-ui-4' });
    (document.body.querySelector('[data-testid="resubmit-btn"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      const sends = mock().invocations.filter((i) => i.cmd === 'send_request');
      expect(sends.length).toBe(baseline + 1);
      expect((sends[sends.length - 1].args as { prompt: string }).prompt).toBe('will be lost');
      expect(document.body.querySelector('[data-testid="lost-banner"]')).toBeNull();
    });

    unmount(instance);
  });

  it('renders subagent rows from agent_event traffic', async () => {
    seed();
    mock()
      .respond('send_request', { requestId: 'r-a' })
      .respond('thread_save', { id: 't', title: 'x', createdAt: 0, updatedAt: 0, messageCount: 2 });
    const instance = mount(ChatScreen, { target: target() });
    flushSync();

    type('spawn subagents');
    sendCurrent();
    await vi.waitFor(() => {
      expect(document.body.querySelector('[data-testid="generating-pill"]')).not.toBeNull();
    });
    const threadId = currentThreadId();

    mock().emit('backend://agent_event', {
      requestId: 'r-a',
      threadId,
      event: 'started',
      active: true,
      total: 2,
      name: 'explore',
    });
    mock().emit('backend://agent_event', {
      requestId: 'r-a',
      threadId,
      event: 'started',
      active: true,
      total: 2,
      name: 'run-tests',
    });
    flushSync();

    const panel = document.body.querySelector('[data-testid="subagents-panel"]');
    expect(panel).not.toBeNull();
    expect(document.body.querySelectorAll('[data-testid="sub-row"]').length).toBe(2);
    expect(document.body.querySelector('[data-testid="subagents-summary"]')?.textContent).toContain(
      '2 running',
    );
    expect(document.body.querySelector('[data-testid="subagents-summary"]')?.textContent).toContain(
      '0 queued',
    );

    // Collapse toggle hides the rows.
    (panel?.querySelector('.subagents-toggle') as HTMLButtonElement).click();
    flushSync();
    expect(document.body.querySelectorAll('[data-testid="sub-row"]').length).toBe(0);

    unmount(instance);
  });

  it('shows the cwd chip from backend://cwd_update', () => {
    seed();
    const instance = mount(ChatScreen, { target: target() });
    flushSync();
    mock().emit('backend://cwd_update', { cwd: '/Users/sergio/proj' });
    flushSync();
    expect(document.body.querySelector('.chip')?.textContent).toContain('/Users/sergio/proj');
    unmount(instance);
  });

  it('deletes a thread through thread_delete and refreshes the sidebar', async () => {
    seed({
      threadList: [
        {
          id: 't-del',
          title: 'Doomed chat',
          createdAt: 0,
          updatedAt: Date.now(),
          messageCount: 1,
        },
      ],
    });
    mock().respond('thread_delete', true);

    const instance = mount(ChatScreen, { target: target() });
    flushSync();
    await vi.waitFor(() => {
      expect(document.body.querySelector('[data-testid="thread-item"]')?.textContent).toContain(
        'Doomed chat',
      );
    });

    // After the delete the store refreshes thread_list; script it empty so
    // the sidebar update is observable.
    mock().respond('thread_list', []);
    (document.body.querySelector('[data-testid="thread-delete"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      const deletes = mock().invocations.filter((i) => i.cmd === 'thread_delete');
      expect(deletes.length).toBe(1);
      expect((deletes[0].args as { threadId: string }).threadId).toBe('t-del');
      expect(document.body.querySelector('[data-testid="thread-item"]')).toBeNull();
      expect(document.body.querySelector('.thread-empty')?.textContent).toContain(
        'No saved threads yet.',
      );
    });

    unmount(instance);
  });

  it('starts a new thread when the active thread is deleted', async () => {
    seed({
      threadList: [
        {
          id: 't-act',
          title: 'Active chat',
          createdAt: 0,
          updatedAt: Date.now(),
          messageCount: 2,
        },
      ],
    });
    mock()
      .respond('thread_load', {
        id: 't-act',
        title: 'Active chat',
        messages: [{ id: 'm1', role: 'user', content: 'active question' }],
        lastModel: null,
      })
      .respond('get_cwd', undefined)
      .respond('thread_delete', true);

    const instance = mount(ChatScreen, { target: target() });
    flushSync();
    await vi.waitFor(() => {
      expect(document.body.querySelector('[data-testid="thread-item"]')).not.toBeNull();
    });
    (document.body.querySelector('[data-testid="thread-item"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(document.body.querySelector('[data-testid="thread-title"]')?.textContent).toBe(
        'active question',
      );
    });

    mock().respond('thread_list', []);
    const delBaseline = mock().invocations.filter((i) => i.cmd === 'thread_delete').length;
    (document.body.querySelector('[data-testid="thread-delete"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      const deletes = mock().invocations.filter((i) => i.cmd === 'thread_delete');
      expect(deletes.length).toBe(delBaseline + 1);
      expect((deletes[deletes.length - 1].args as { threadId: string }).threadId).toBe('t-act');
      expect(document.body.querySelector('[data-testid="thread-title"]')?.textContent).toBe(
        'New chat',
      );
      expect(document.body.querySelector('[data-testid="chat-empty"]')).not.toBeNull();
    });

    unmount(instance);
  });

  it('hides the slash popup on Esc and keeps the typed text', () => {
    seed();
    const instance = mount(ChatScreen, { target: target() });
    flushSync();

    type('/c');
    expect(document.body.querySelector('[data-testid="slash-popup"]')).not.toBeNull();

    const input = document.body.querySelector(
      '[data-testid="composer-input"]',
    ) as HTMLTextAreaElement;
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    flushSync();

    // Popup closed, text preserved (mockup: the popup hides, the draft stays).
    expect(document.body.querySelector('[data-testid="slash-popup"]')).toBeNull();
    expect(input.value).toBe('/c');

    // Typing again reopens the popup.
    type('/cl');
    expect(document.body.querySelector('[data-testid="slash-popup"]')).not.toBeNull();

    unmount(instance);
  });

  it('interrupts the in-flight request with Esc', async () => {
    seed();
    mock()
      .respond('send_request', { requestId: 'r-ui-esc' })
      .respond('thread_save', { id: 't', title: 'x', createdAt: 0, updatedAt: 0, messageCount: 2 });

    const instance = mount(ChatScreen, { target: target() });
    flushSync();
    type('long task');
    sendCurrent();
    await vi.waitFor(() => {
      expect(document.body.querySelector('[data-testid="generating-pill"]')).not.toBeNull();
    });

    const input = document.body.querySelector(
      '[data-testid="composer-input"]',
    ) as HTMLTextAreaElement;
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await vi.waitFor(() => {
      const cancels = mock().invocations.filter((i) => i.cmd === 'cancel_request');
      expect(cancels.length).toBeGreaterThanOrEqual(1);
      expect((cancels[cancels.length - 1].args as { requestId: string }).requestId).toBe(
        'r-ui-esc',
      );
    });

    unmount(instance);
  });

  it('scrolls the conversation to the bottom on the user\'s own send, even from scrolled up', async () => {
    seed();
    mock()
      .respond('send_request', { requestId: 'r-scroll-own' })
      .respond('thread_save', { id: 't', title: 'x', createdAt: 0, updatedAt: 0, messageCount: 2 });

    const instance = mount(ChatScreen, { target: target() });
    flushSync();
    const box = conversationBox();
    box.setContent(1200);
    // The reader is far from the bottom when the prompt is sent.
    box.scrollTo(0);

    await sendPrompt('scroll me down');
    flushSync();
    expect(box.top()).toBe(1200);

    // Second prompt in the same thread: no thread switch to lean on, the
    // reader is parked at the top, and the send must still win.
    box.setContent(2400);
    box.scrollTo(0);
    type('and again');
    sendCurrent();
    await vi.waitFor(() => {
      expect(document.body.querySelectorAll('[data-testid="msg-user"]').length).toBe(2);
    });
    flushSync();

    expect(box.top()).toBe(2400);
    unmount(instance);
  });

  it('keeps the reading position when the reader scrolled up mid-stream', async () => {
    seed();
    mock()
      .respond('send_request', { requestId: 'r-scroll-up' })
      .respond('thread_save', { id: 't', title: 'x', createdAt: 0, updatedAt: 0, messageCount: 2 });

    const instance = mount(ChatScreen, { target: target() });
    flushSync();
    const box = conversationBox();
    box.setContent(1200);
    await sendPrompt('a long answer');
    const threadId = currentThreadId();

    // Reading history: the reader leaves the bottom, then content grows.
    box.scrollTo(0);
    box.setContent(1600);
    mock().emit('backend://delta', { requestId: 'r-scroll-up', threadId, text: 'first chunk' });
    flushSync();
    mock().emit('backend://delta', { requestId: 'r-scroll-up', threadId, text: ' second chunk' });
    flushSync();

    expect(box.top()).toBe(0);
    unmount(instance);
  });

  it('follows streaming deltas while the reader stays at the bottom', async () => {
    seed();
    mock()
      .respond('send_request', { requestId: 'r-scroll-follow' })
      .respond('thread_save', { id: 't', title: 'x', createdAt: 0, updatedAt: 0, messageCount: 2 });

    const instance = mount(ChatScreen, { target: target() });
    flushSync();
    const box = conversationBox();
    box.setContent(1200);
    await sendPrompt('keep me at the bottom');
    const threadId = currentThreadId();

    box.setContent(1700);
    mock().emit('backend://delta', { requestId: 'r-scroll-follow', threadId, text: 'growing' });
    flushSync();

    expect(box.top()).toBe(1700);
    unmount(instance);
  });

  it('opens a loaded thread at the bottom', async () => {
    seed({
      threadList: [
        {
          id: 't-long',
          title: 'Long chat',
          createdAt: 0,
          updatedAt: Date.now(),
          messageCount: 2,
        },
      ],
    });
    mock()
      .respond('thread_load', {
        id: 't-long',
        title: 'Long chat',
        messages: [
          { id: 'm1', role: 'user', content: 'first question' },
          { id: 'm2', role: 'assistant', content: 'first answer' },
          { id: 'm3', role: 'user', content: 'last question' },
        ],
        lastModel: null,
      })
      .respond('get_cwd', undefined);

    const instance = mount(ChatScreen, { target: target() });
    flushSync();
    await vi.waitFor(() => {
      expect(document.body.querySelector('[data-testid="thread-item"]')).not.toBeNull();
    });
    const box = conversationBox();
    box.setContent(2000);
    box.scrollTo(0);

    (document.body.querySelector('[data-testid="thread-item"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(document.body.querySelector('[data-testid="thread-title"]')?.textContent).toBe(
        'first question',
      );
    });
    flushSync();

    expect(box.top()).toBe(2000);
    unmount(instance);
  });
});
