import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import ChatScreen from '../ChatScreen.svelte';
import chatPaneSource from './ChatPane.svelte?raw';
import { lightbox } from './lightbox.svelte';
import { SPLIT_VIEW_STORAGE_KEY, PANE_MIN_WIDTH, splitView } from './splitView.svelte';
import { resetPaneOwnership } from './paneOwnership';
import { collections } from '../../stores/collections.svelte';
import { transport } from '../../transport';
import { playback } from '../../stores/playback.svelte';
import type { MockTransport } from '../../transport/mock';
import type { ModelsCatalog, StoredThread, ThreadMeta } from '../../transport/types';

// Same conventions as App.test.ts: shared Svelte runtime + store singletons,
// every test scripts the full seed set it depends on.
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
  overrides: { threadList?: ThreadMeta[]; models?: boolean; subagents?: boolean; toolEvents?: boolean } = {},
): void {
  mock()
    .respond('get_connection_state', { state: 'connected', mock: true })
    .respond('get_ready_info', {
      protocolVersion: 1,
      commands: [],
      models: overrides.models ?? false,
      subagents: overrides.subagents ?? false,
      toolEvents: overrides.toolEvents ?? false,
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

/**
 * jsdom ships no ResizeObserver, and the settle anchor below is driven by
 * one: stand in a controllable class that records observed elements and
 * lets a test fire the resize callbacks at will. Callbacks fire only for
 * observers whose element is still connected, so an unmounted screen never
 * reacts to a later test's resize.
 */
class MockResizeObserver {
  static readonly instances: MockResizeObserver[] = [];
  private target: Element | null = null;
  private readonly cb: ResizeObserverCallback;
  constructor(cb: ResizeObserverCallback) {
    this.cb = cb;
    MockResizeObserver.instances.push(this);
  }
  observe(target: Element): void {
    this.target = target;
  }
  unobserve(): void {}
  disconnect(): void {
    this.target = null;
  }
  static resizeAll(): void {
    for (const instance of MockResizeObserver.instances) {
      if (instance.target?.isConnected) {
        instance.cb([], instance as unknown as ResizeObserver);
      }
    }
  }
}
vi.stubGlobal('ResizeObserver', MockResizeObserver);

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
        'Old chat',
      );
    });

    unmount(instance);
  });

  it('groups the sidebar list by age with headers and omits empty groups', async () => {
    const day = 86_400_000;
    seed({
      threadList: [
        {
          id: 't-today',
          title: 'Fresh chat',
          createdAt: 0,
          updatedAt: Date.now(),
          messageCount: 1,
        },
        {
          id: 't-week',
          title: 'Midweek chat',
          createdAt: 0,
          updatedAt: Date.now() - 3 * day,
          messageCount: 2,
        },
        {
          id: 't-older',
          title: 'Ancient chat',
          createdAt: 0,
          updatedAt: Date.now() - 30 * day,
          messageCount: 3,
        },
      ],
    });
    const instance = mount(ChatScreen, { target: target() });
    flushSync();

    await vi.waitFor(() => {
      expect(document.body.querySelectorAll('[data-testid="thread-item"]').length).toBe(3);
    });
    const headers = [...document.body.querySelectorAll('.thread-group')].map(
      (n) => n.textContent?.trim(),
    );
    expect(headers).toEqual(['Today', 'Previous 7 days', 'Older']);
    // A group with no threads renders no header at all.
    expect(headers).not.toContain('Yesterday');
    // Each row sits in the group section under its own heading.
    const sections = document.body.querySelectorAll('.thread-group-items');
    expect(sections[0]?.textContent).toContain('Fresh chat');
    expect(sections[1]?.textContent).toContain('Midweek chat');
    expect(sections[2]?.textContent).toContain('Ancient chat');

    unmount(instance);
  });

  it('opens a grouped older thread and highlights it as active', async () => {
    const day = 86_400_000;
    seed({
      threadList: [
        {
          id: 't-today',
          title: 'Fresh chat',
          createdAt: 0,
          updatedAt: Date.now(),
          messageCount: 1,
        },
        {
          id: 't-older',
          title: 'Ancient chat',
          createdAt: 0,
          updatedAt: Date.now() - 30 * day,
          messageCount: 2,
        },
      ],
    });
    mock()
      .respond('thread_load', {
        id: 't-older',
        title: 'Ancient chat',
        messages: [{ id: 'm1', role: 'user', content: 'ancient question' }],
        lastModel: null,
      })
      .respond('get_cwd', undefined);

    const instance = mount(ChatScreen, { target: target() });
    flushSync();
    await vi.waitFor(() => {
      expect(document.body.querySelectorAll('[data-testid="thread-item"]').length).toBe(2);
    });

    const olderRow = [...document.body.querySelectorAll('[data-testid="thread-item"]')].find(
      (n) => n.textContent?.includes('Ancient chat'),
    ) as HTMLButtonElement;
    olderRow.click();
    await vi.waitFor(() => {
      expect(document.body.querySelector('[data-testid="thread-title"]')?.textContent).toBe(
        'Ancient chat',
      );
      expect(
        [...document.body.querySelectorAll('[data-testid="msg-user"]')].some((n) =>
          n.textContent?.includes('ancient question'),
        ),
      ).toBe(true);
      // The clicked grouped row carries the active highlight.
      expect(olderRow.closest('.thread')?.classList.contains('active')).toBe(true);
    });

    unmount(instance);
  });

  it('renames a thread inside a non-today group', async () => {
    const day = 86_400_000;
    seed({
      threadList: [
        {
          id: 't-older',
          title: 'Ancient chat',
          createdAt: 0,
          updatedAt: Date.now() - 30 * day,
          messageCount: 1,
        },
      ],
    });
    mock()
      .respond('thread_load', {
        id: 't-older',
        title: 'Ancient chat',
        messages: [{ id: 'm1', role: 'user', content: 'ancient question' }],
        lastModel: null,
      })
      .respond('get_cwd', undefined);

    const instance = mount(ChatScreen, { target: target() });
    flushSync();
    await vi.waitFor(() => {
      expect(document.body.querySelectorAll('[data-testid="thread-item"]').length).toBe(1);
    });

    // The row lives in the 'Older' section; the context-menu rename must work
    // from a grouped row exactly as it did from the flat list.
    expect(document.body.querySelector('.thread-group')?.textContent?.trim()).toBe('Older');
    openContextMenu(document.body.querySelector('[data-testid="thread-item"]') as Element);
    (
      document.body.querySelector('[data-testid="thread-rename-action"]') as HTMLButtonElement
    ).click();
    flushSync();
    const input = document.body.querySelector(
      '[data-testid="thread-rename-input"]',
    ) as HTMLInputElement;
    expect(input.value).toBe('Ancient chat');
    input.value = 'Renamed ancient';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    mock().respond('thread_list', [
      {
        id: 't-older',
        title: 'Renamed ancient',
        createdAt: 0,
        updatedAt: Date.now() - 30 * day,
        messageCount: 1,
      },
    ]);
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await vi.waitFor(() => {
      expect(document.body.querySelector('[data-testid="thread-item"]')?.textContent).toContain(
        'Renamed ancient',
      );
      // The row stays in its group after the refresh.
      expect(document.body.querySelector('.thread-group')?.textContent?.trim()).toBe('Older');
    });

    unmount(instance);
  });

  it('always renders the context meter, showing 0k before the first response', () => {
    seed();
    const instance = mount(ChatScreen, { target: target() });
    flushSync();

    const meter = document.body.querySelector('[data-testid="context-meter"]');
    expect(meter).not.toBeNull();
    expect(meter?.textContent?.replace(/\s+/g, ' ').trim()).toBe('0k');

    unmount(instance);
  });

  it('shows the real usage and context window in the meter after a result', async () => {
    seed();
    mock()
      .respond('send_request', { requestId: 'r-meter' })
      .respond('thread_save', { id: 't', title: 'x', createdAt: 0, updatedAt: 0, messageCount: 2 });

    const instance = mount(ChatScreen, { target: target() });
    flushSync();
    type('measure me');
    sendCurrent();
    await vi.waitFor(() => {
      expect(document.body.querySelector('[data-testid="generating-pill"]')).not.toBeNull();
    });
    const threadId = currentThreadId();

    mock().emit('backend://result', {
      requestId: 'r-meter',
      threadId,
      content: 'done',
      usage: { inputTokens: 23_000, outputTokens: 120, contextWindow: 200_000 },
    });
    await vi.waitFor(() => {
      expect(
        document.body
          .querySelector('[data-testid="context-meter"]')
          ?.textContent?.replace(/\s+/g, ' ')
          .trim(),
      ).toBe('23k / 200k context');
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

  it('mounts no dock when the capability gates are off', async () => {
    seed();
    const instance = mount(ChatScreen, { target: target() });
    flushSync();
    // The gates arm asynchronously (get_ready_info settles after mount).
    await new Promise((resolve) => setTimeout(resolve, 0));
    flushSync();

    expect(document.body.querySelector('[data-testid="dock-zone"]')).not.toBeNull();
    expect(document.body.querySelector('[data-testid="tool-calls-dock"]')).toBeNull();
    expect(document.body.querySelector('[data-testid="subagents-dock"]')).toBeNull();

    unmount(instance);
  });

  it('mounts only the tools dock once a tool_event arrives when only tool events are advertised', async () => {
    seed({ toolEvents: true });
    mock()
      .respond('send_request', { requestId: 'r-only-tools' })
      .respond('thread_save', { id: 't', title: 'x', createdAt: 0, updatedAt: 0, messageCount: 2 });
    const instance = mount(ChatScreen, { target: target() });
    flushSync();
    await new Promise((resolve) => setTimeout(resolve, 0));
    flushSync();

    // The gate is armed but the dock has nothing to show: no dock in the DOM.
    expect(document.body.querySelector('[data-testid="dock-zone"]')).not.toBeNull();
    expect(document.body.querySelector('[data-testid="tool-calls-dock"]')).toBeNull();
    expect(document.body.querySelector('[data-testid="subagents-dock"]')).toBeNull();

    type('inspect the tree');
    sendCurrent();
    await vi.waitFor(() => {
      expect(document.body.querySelector('[data-testid="generating-pill"]')).not.toBeNull();
    });
    const threadId = currentThreadId();
    mock().emit('backend://tool_event', {
      requestId: 'r-only-tools',
      threadId,
      phase: 'start',
      name: 'read_file',
      args: { file_path: '/tmp/a.txt' },
    });
    flushSync();

    expect(document.body.querySelector('[data-testid="tool-calls-dock"]')).not.toBeNull();
    expect(document.body.querySelector('[data-testid="subagents-dock"]')).toBeNull();

    unmount(instance);
  });

  it('renders subagent rows from agent_event traffic', async () => {
    seed({ subagents: true });
    mock()
      .respond('send_request', { requestId: 'r-a' })
      .respond('thread_save', { id: 't', title: 'x', createdAt: 0, updatedAt: 0, messageCount: 2 });
    const instance = mount(ChatScreen, { target: target() });
    flushSync();
    // The gate arms asynchronously (get_ready_info resolves after mount);
    // one macrotask flush is enough for the scripted invoke to settle.
    await new Promise((resolve) => setTimeout(resolve, 0));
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
      active: 1,
      total: 2,
      name: 'explore',
    });
    mock().emit('backend://agent_event', {
      requestId: 'r-a',
      threadId,
      event: 'started',
      active: 2,
      total: 2,
      name: 'run-tests',
    });
    flushSync();

    const dock = document.body.querySelector('[data-testid="subagents-dock"]');
    expect(dock).not.toBeNull();
    expect(document.body.querySelectorAll('[data-testid="subagent-row"]').length).toBe(2);
    const summary = document.body.querySelector('[data-testid="subagents-summary"]');
    expect(summary?.textContent).toContain('2 running');
    expect(summary?.textContent).toContain('0 done');
    expect(summary?.textContent).toContain('0 err');

    // Collapse hides the body with CSS; the rows stay in the DOM.
    (document.body.querySelector('[data-testid="subagents-head"]') as HTMLButtonElement).click();
    flushSync();
    expect(dock?.classList.contains('collapsed')).toBe(true);
    expect(
      document.body.querySelector('[data-testid="subagents-head"]')?.getAttribute('aria-expanded'),
    ).toBe('false');
    expect(document.body.querySelectorAll('[data-testid="subagent-row"]').length).toBe(2);

    unmount(instance);
  });

  it('renders dock rows and the activity line from tool_event traffic', async () => {
    seed({ toolEvents: true });
    mock()
      .respond('send_request', { requestId: 'r-tc' })
      .respond('thread_save', { id: 't', title: 'x', createdAt: 0, updatedAt: 0, messageCount: 2 });
    const instance = mount(ChatScreen, { target: target() });
    flushSync();
    // The tool_event gate arms asynchronously (get_ready_info settles late).
    await new Promise((resolve) => setTimeout(resolve, 0));
    flushSync();

    type('inspect the tree');
    sendCurrent();
    await vi.waitFor(() => {
      expect(document.body.querySelector('[data-testid="generating-pill"]')).not.toBeNull();
    });
    const threadId = currentThreadId();

    mock().emit('backend://tool_event', {
      requestId: 'r-tc',
      threadId,
      phase: 'start',
      name: 'read_file',
      args: { file_path: '/tmp/a.txt' },
    });
    flushSync();

    const call = document.body.querySelector(
      '[data-testid="tool-calls-body"] [data-testid="tool-row"]',
    );
    expect(call).not.toBeNull();
    expect(call?.querySelector('.tool-name')?.textContent).toBe('read_file');
    expect(call?.querySelector('.tool-args')?.textContent).toBe('file_path: /tmp/a.txt');
    // Running: the row's dot pulses and the activity line names the tool.
    expect(call?.querySelector('.dot')?.classList.contains('dot-run')).toBe(true);
    const line = document.body.querySelector('[data-testid="activity-line"]');
    expect(line?.textContent).toContain('Running tool:');
    expect(line?.querySelector('[data-testid="activity-tool"]')?.textContent).toBe('read_file');

    mock().emit('backend://tool_event', {
      requestId: 'r-tc',
      threadId,
      phase: 'end',
      name: 'read_file',
      ok: false,
      resultPreview: 'permission denied',
    });
    flushSync();
    expect(call?.querySelector('.dot')?.classList.contains('dot-err')).toBe(true);
    expect(call?.querySelector('[data-role="pill"]')?.textContent?.trim()).toBe('error');

    mock().emit('backend://result', { requestId: 'r-tc', threadId, content: 'done' });
    await vi.waitFor(() => {
      expect(document.body.querySelector('[data-testid="activity-line"]')).toBeNull();
    });
    // The settled row stays in the dock with its countdown until it expires.
    const settled = document.body.querySelector(
      '[data-testid="tool-calls-body"] [data-testid="tool-row"]',
    );
    expect(settled).not.toBeNull();
    expect(settled?.querySelector('[data-role="exp"]')?.textContent).toContain('disappears in');

    unmount(instance);
  });

  it('renders the thoughts block from the terminal result frame', async () => {
    seed();
    mock()
      .respond('send_request', { requestId: 'r-th' })
      .respond('thread_save', { id: 't', title: 'x', createdAt: 0, updatedAt: 0, messageCount: 2 });
    const instance = mount(ChatScreen, { target: target() });
    flushSync();

    type('why?');
    sendCurrent();
    await vi.waitFor(() => {
      expect(document.body.querySelector('[data-testid="generating-pill"]')).not.toBeNull();
    });
    const threadId = currentThreadId();
    // Thoughts are terminal-only: nothing is faked while streaming.
    expect(document.body.querySelector('[data-testid="msg-thoughts"]')).toBeNull();

    mock().emit('backend://result', {
      requestId: 'r-th',
      threadId,
      content: 'because',
      thoughts: 'weigh the options',
    });
    await vi.waitFor(() => {
      const block = document.body.querySelector('[data-testid="msg-thoughts"]');
      expect(block?.textContent).toContain('weigh the options');
    });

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
    openContextMenu(document.body.querySelector('[data-testid="thread-item"]') as Element);
    (
      document.body.querySelector('[data-testid="thread-delete-action"]') as HTMLButtonElement
    ).click();
    flushSync();
    // The first click only opens the confirmation dialog.
    expect(mock().invocations.filter((i) => i.cmd === 'thread_delete')).toHaveLength(0);
    expect(document.body.querySelector('[data-testid="confirm-dialog"]')).not.toBeNull();
    (document.body.querySelector('[data-testid="confirm-delete"]') as HTMLButtonElement).click();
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
      // The startup auto-open has loaded the thread already.
      expect(document.body.querySelector('[data-testid="thread-title"]')?.textContent).toBe(
        'Active chat',
      );
    });

    mock().respond('thread_list', []);
    const delBaseline = mock().invocations.filter((i) => i.cmd === 'thread_delete').length;
    openContextMenu(document.body.querySelector('[data-testid="thread-item"]') as Element);
    (
      document.body.querySelector('[data-testid="thread-delete-action"]') as HTMLButtonElement
    ).click();
    flushSync();
    expect(mock().invocations.filter((i) => i.cmd === 'thread_delete')).toHaveLength(delBaseline);
    (document.body.querySelector('[data-testid="confirm-delete"]') as HTMLButtonElement).click();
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

  it('requires confirmation before deleting and cancel aborts the delete', async () => {
    seed({
      threadList: [
        {
          id: 't-cancel',
          title: 'Cancel me',
          createdAt: 0,
          updatedAt: Date.now(),
          messageCount: 1,
        },
      ],
    });
    // thread_delete is intentionally NOT scripted: if any path reaches the
    // transport, the mock rejects and the row must stay. invocations is a
    // file-wide singleton, so assert against a baseline, not zero.
    const delBaseline = mock().invocations.filter((i) => i.cmd === 'thread_delete').length;
    const instance = mount(ChatScreen, { target: target() });
    flushSync();
    await vi.waitFor(() => {
      expect(document.body.querySelector('[data-testid="thread-item"]')?.textContent).toContain(
        'Cancel me',
      );
    });

    const openDialog = (): HTMLElement => {
      openContextMenu(document.body.querySelector('[data-testid="thread-item"]') as Element);
      (
        document.body.querySelector('[data-testid="thread-delete-action"]') as HTMLButtonElement
      ).click();
      flushSync();
      return document.body.querySelector('[data-testid="confirm-dialog"]') as HTMLElement;
    };

    // The delete click opens the modal with the thread title; the transport
    // is untouched.
    const dialog = openDialog();
    expect(dialog.textContent).toContain('Cancel me');
    expect(dialog.textContent).toContain('cannot be undone');
    expect(mock().invocations.filter((i) => i.cmd === 'thread_delete')).toHaveLength(delBaseline);

    // The safe action takes focus on open.
    expect(document.activeElement).toBe(
      document.body.querySelector('[data-testid="confirm-cancel"]'),
    );

    // Cancel closes the dialog, the thread stays.
    (document.body.querySelector('[data-testid="confirm-cancel"]') as HTMLButtonElement).click();
    flushSync();
    expect(document.body.querySelector('[data-testid="confirm-dialog"]')).toBeNull();
    expect(document.body.querySelector('[data-testid="thread-item"]')?.textContent).toContain(
      'Cancel me',
    );
    expect(mock().invocations.filter((i) => i.cmd === 'thread_delete')).toHaveLength(delBaseline);

    // Escape also closes the dialog.
    expect(openDialog()).not.toBeNull();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    flushSync();
    expect(document.body.querySelector('[data-testid="confirm-dialog"]')).toBeNull();
    expect(mock().invocations.filter((i) => i.cmd === 'thread_delete')).toHaveLength(delBaseline);

    // A backdrop click closes the dialog too.
    expect(openDialog()).not.toBeNull();
    (document.body.querySelector('[data-testid="confirm-dialog"]') as HTMLElement).click();
    flushSync();
    expect(document.body.querySelector('[data-testid="confirm-dialog"]')).toBeNull();
    expect(mock().invocations.filter((i) => i.cmd === 'thread_delete')).toHaveLength(delBaseline);

    // Confirm then deletes the thread.
    mock().respond('thread_delete', true);
    mock().respond('thread_list', []);
    openDialog();
    (document.body.querySelector('[data-testid="confirm-delete"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      const deletes = mock().invocations.filter((i) => i.cmd === 'thread_delete');
      expect(deletes.length).toBe(delBaseline + 1);
      expect((deletes[deletes.length - 1].args as { threadId: string }).threadId).toBe('t-cancel');
      expect(document.body.querySelector('[data-testid="thread-item"]')).toBeNull();
    });

    unmount(instance);
  });

  it('keeps the dialog open on clicks inside the card and exposes the full title', async () => {
    const longTitle = 'A very long thread title that must truncate inside the dialog card';
    seed({
      threadList: [
        {
          id: 't-long',
          title: longTitle,
          createdAt: 0,
          updatedAt: Date.now(),
          messageCount: 1,
        },
      ],
    });
    const delBaseline = mock().invocations.filter((i) => i.cmd === 'thread_delete').length;
    const instance = mount(ChatScreen, { target: target() });
    flushSync();
    await vi.waitFor(() => {
      expect(document.body.querySelector('[data-testid="thread-item"]')?.textContent).toContain(
        longTitle,
      );
    });

    openContextMenu(document.body.querySelector('[data-testid="thread-item"]') as Element);
    (
      document.body.querySelector('[data-testid="thread-delete-action"]') as HTMLButtonElement
    ).click();
    flushSync();
    expect(document.body.querySelector('[data-testid="confirm-dialog"]')).not.toBeNull();

    // The quoted title is truncated visually but carries the full text in a
    // title attribute for hover/assistive access.
    const quoted = document.body.querySelector('.del-title') as HTMLElement;
    expect(quoted.textContent).toContain(longTitle);
    expect(quoted.getAttribute('title')).toBe(longTitle);

    // A click inside the card (not on the backdrop itself) must not close
    // the dialog nor reach the transport.
    (document.body.querySelector('.dialog') as HTMLElement).click();
    flushSync();
    expect(document.body.querySelector('[data-testid="confirm-dialog"]')).not.toBeNull();
    expect(mock().invocations.filter((i) => i.cmd === 'thread_delete')).toHaveLength(delBaseline);

    unmount(instance);
  });

  it('targets the dialog at the clicked thread and re-targets on a second delete click', async () => {
    seed({
      threadList: [
        {
          id: 't-a',
          title: 'First chat',
          createdAt: 0,
          updatedAt: Date.now(),
          messageCount: 1,
        },
        {
          id: 't-b',
          title: 'Second chat',
          createdAt: 0,
          updatedAt: Date.now(),
          messageCount: 1,
        },
      ],
    });
    const delBaseline = mock().invocations.filter((i) => i.cmd === 'thread_delete').length;
    const instance = mount(ChatScreen, { target: target() });
    flushSync();
    await vi.waitFor(() => {
      expect(document.body.querySelectorAll('[data-testid="thread-item"]').length).toBe(2);
    });

    // The dialog names the thread whose context menu delete was picked.
    const rows = document.body.querySelectorAll('[data-testid="thread-item"]');
    openContextMenu(rows[0]);
    (
      document.body.querySelector('[data-testid="thread-delete-action"]') as HTMLButtonElement
    ).click();
    flushSync();
    let dialog = document.body.querySelector('[data-testid="confirm-dialog"]');
    expect(dialog?.textContent).toContain('First chat');
    expect(mock().invocations.filter((i) => i.cmd === 'thread_delete')).toHaveLength(delBaseline);

    // Picking delete on the other row re-targets the dialog; only one
    // dialog exists at a time.
    openContextMenu(document.body.querySelectorAll('[data-testid="thread-item"]')[1]);
    (
      document.body.querySelector('[data-testid="thread-delete-action"]') as HTMLButtonElement
    ).click();
    flushSync();
    dialog = document.body.querySelector('[data-testid="confirm-dialog"]');
    expect(dialog?.textContent).toContain('Second chat');
    expect(dialog?.textContent).not.toContain('First chat');
    expect(document.body.querySelectorAll('[data-testid="confirm-dialog"]').length).toBe(1);
    expect(mock().invocations.filter((i) => i.cmd === 'thread_delete')).toHaveLength(delBaseline);

    unmount(instance);
  });

  it('deletes the thread only after the confirm click', async () => {
    seed({
      threadList: [
        {
          id: 't-arm',
          title: 'Armed chat',
          createdAt: 0,
          updatedAt: Date.now(),
          messageCount: 1,
        },
      ],
    });
    mock().respond('thread_delete', true);

    const delBaseline = mock().invocations.filter((i) => i.cmd === 'thread_delete').length;
    const instance = mount(ChatScreen, { target: target() });
    flushSync();
    await vi.waitFor(() => {
      expect(document.body.querySelector('[data-testid="thread-item"]')?.textContent).toContain(
        'Armed chat',
      );
    });

    openContextMenu(document.body.querySelector('[data-testid="thread-item"]') as Element);
    (
      document.body.querySelector('[data-testid="thread-delete-action"]') as HTMLButtonElement
    ).click();
    flushSync();
    expect(mock().invocations.filter((i) => i.cmd === 'thread_delete')).toHaveLength(delBaseline);

    // Script the post-delete refresh AFTER the seeded list was consumed, so
    // the sidebar emptying stays observable.
    mock().respond('thread_list', []);
    (document.body.querySelector('[data-testid="confirm-delete"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      const calls = mock().invocations.filter((i) => i.cmd === 'thread_delete');
      expect(calls.length).toBe(delBaseline + 1);
      expect((calls[calls.length - 1].args as { threadId: string }).threadId).toBe('t-arm');
      expect(document.body.querySelector('[data-testid="thread-item"]')).toBeNull();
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

  it('anchors an opening large history to the bottom while its media settles', async () => {
    seed({
      threadList: [
        {
          id: 't-big',
          title: 'Progressive Trance Tracks',
          createdAt: 0,
          updatedAt: Date.now(),
          messageCount: 40,
          lastModel: 'glm-5.3',
        },
      ],
    });
    const messages = Array.from({ length: 40 }, (_, i) => ({
      id: `m${i}`,
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `message ${i} with media attachments`,
    }));
    mock()
      .respond('thread_load', {
        id: 't-big',
        title: 'Progressive Trance Tracks',
        messages,
        lastModel: 'glm-5.3',
      })
      .respond('get_cwd', undefined);

    const instance = mount(ChatScreen, { target: target() });
    flushSync();
    const box = conversationBox();
    await vi.waitFor(() => {
      expect(document.body.querySelector('[data-testid="thread-title"]')?.textContent).toBe(
        'Progressive Trance Tracks',
      );
    });

    // The switch scroll fired against the initial paint, where every lazy
    // image and rendered block still had a placeholder height: the document
    // the viewport anchored to was much shorter than the settled one.
    box.setContent(4000);
    MockResizeObserver.resizeAll();
    flushSync();
    expect(box.top()).toBe(4000);

    // Media finishes loading after that first anchor: the transcript grows
    // below the viewport, and the view must re-anchor to the new end.
    box.setContent(9000);
    MockResizeObserver.resizeAll();
    flushSync();

    expect(box.top()).toBe(9000);
    unmount(instance);
  });

  it('keeps a scrolled-up reading position while the opening history settles', async () => {
    seed({
      threadList: [
        {
          id: 't-big',
          title: 'Big history',
          createdAt: 0,
          updatedAt: Date.now(),
          messageCount: 40,
          lastModel: 'glm-5.3',
        },
      ],
    });
    const messages = Array.from({ length: 40 }, (_, i) => ({
      id: `m${i}`,
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `message ${i}`,
    }));
    mock()
      .respond('thread_load', {
        id: 't-big',
        title: 'Big history',
        messages,
        lastModel: 'glm-5.3',
      })
      .respond('get_cwd', undefined);

    const instance = mount(ChatScreen, { target: target() });
    flushSync();
    const box = conversationBox();
    await vi.waitFor(() => {
      expect(document.body.querySelector('[data-testid="thread-title"]')?.textContent).toBe(
        'Big history',
      );
    });

    box.setContent(6000);
    MockResizeObserver.resizeAll();
    flushSync();
    // The reader jumps up into the history while media is still settling.
    box.scrollTo(500);

    box.setContent(9500);
    MockResizeObserver.resizeAll();
    flushSync();

    expect(box.top()).toBe(500);
    unmount(instance);
  });

  it('never moves the transcript when tool events arrive while the reader is scrolled up', async () => {
    seed({ toolEvents: true });
    mock()
      .respond('send_request', { requestId: 'r-scroll-tool-up' })
      .respond('thread_save', { id: 't', title: 'x', createdAt: 0, updatedAt: 0, messageCount: 2 });
    const instance = mount(ChatScreen, { target: target() });
    flushSync();
    // The tool_event gate arms asynchronously (get_ready_info settles late).
    await new Promise((resolve) => setTimeout(resolve, 0));
    flushSync();

    const box = conversationBox();
    box.setContent(1200);
    type('run a tool while I read');
    sendCurrent();
    await vi.waitFor(() => {
      expect(document.body.querySelector('[data-testid="generating-pill"]')).not.toBeNull();
    });
    const threadId = currentThreadId();

    // The reader scrolls up to read history; arriving tool events grow the
    // dock below, never the transcript, and must not yank the view back down.
    box.scrollTo(0);
    mock().emit('backend://tool_event', {
      requestId: 'r-scroll-tool-up',
      threadId,
      phase: 'start',
      name: 'read_file',
      args: { file_path: '/tmp/a.txt' },
    });
    flushSync();
    mock().emit('backend://tool_event', {
      requestId: 'r-scroll-tool-up',
      threadId,
      phase: 'end',
      name: 'read_file',
      ok: false,
      resultPreview: 'permission denied',
    });
    flushSync();

    expect(box.top()).toBe(0);
    unmount(instance);
  });

  it('opens a loaded thread at the bottom', async () => {
    seed({
      threadList: [
        {
          id: 't-recent',
          title: 'Recent chat',
          createdAt: 0,
          updatedAt: Date.now(),
          messageCount: 1,
        },
        {
          id: 't-long',
          title: 'Long chat',
          createdAt: 0,
          updatedAt: 1,
          messageCount: 3,
        },
      ],
    });
    mock()
      .respondWith('thread_load', (args) => {
        const id = (args as { threadId: string }).threadId;
        // The startup auto-open consumes the newest thread (t-recent); the
        // sidebar click below switches to the older, longer one.
        return id === 't-long'
          ? {
              id: 't-long',
              title: 'Long chat',
              messages: [
                { id: 'm1', role: 'user', content: 'first question' },
                { id: 'm2', role: 'assistant', content: 'first answer' },
                { id: 'm3', role: 'user', content: 'last question' },
              ],
              lastModel: null,
            }
          : {
              id: 't-recent',
              title: 'Recent chat',
              messages: [{ id: 'm0', role: 'user', content: 'recent question' }],
              lastModel: null,
            };
      })
      .respond('get_cwd', undefined);

    const instance = mount(ChatScreen, { target: target() });
    await vi.waitFor(() => {
      expect(document.body.querySelector('[data-testid="thread-title"]')?.textContent).toBe(
        'Recent chat',
      );
    });
    const box = conversationBox();
    box.setContent(2000);
    box.scrollTo(0);

    const items = document.body.querySelectorAll('[data-testid="thread-item"]');
    (items[1] as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(document.body.querySelector('[data-testid="thread-title"]')?.textContent).toBe(
        'Long chat',
      );
    });
    flushSync();

    expect(box.top()).toBe(2000);
    unmount(instance);
  });

  /** Right-click on a sidebar row: the shared context-menu entry point. */
  function openContextMenu(row: Element): void {
    row.dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 12, clientY: 30 }),
    );
    flushSync();
  }

  it('renames the open thread from the context menu through the chat state', async () => {
    seed({
      threadList: [
        {
          id: 't-ren',
          title: 'Old title',
          createdAt: 0,
          updatedAt: Date.now(),
          messageCount: 2,
        },
      ],
    });
    mock()
      .respond('thread_load', {
        id: 't-ren',
        title: 'Old title',
        messages: [{ id: 'm1', role: 'user', content: 'question' }],
        lastModel: null,
      })
      .respond('get_cwd', undefined)
      .respond('thread_save', {
        id: 't-ren',
        title: 'Old title',
        createdAt: 0,
        updatedAt: 0,
        messageCount: 2,
      });

    const instance = mount(ChatScreen, { target: target() });
    flushSync();
    await vi.waitFor(() => {
      expect(document.body.querySelector('[data-testid="thread-item"]')?.textContent).toContain(
        'Old title',
      );
      // The startup auto-open has loaded the thread already.
      expect(document.body.querySelector('[data-testid="thread-title"]')?.textContent).toBe(
        'Old title',
      );
    });

    openContextMenu(document.body.querySelector('[data-testid="thread-item"]') as Element);
    expect(document.body.querySelector('[data-testid="thread-context-menu"]')).not.toBeNull();
    (document.body.querySelector('[data-testid="thread-rename-action"]') as HTMLButtonElement).click();
    flushSync();

    const input = document.body.querySelector(
      '[data-testid="thread-rename-input"]',
    ) as HTMLInputElement;
    expect(input).not.toBeNull();
    expect(input.value).toBe('Old title');
    input.value = 'My rename';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    // The post-rename refresh must return the new title (the save is about
    // to trigger it).
    mock().respond('thread_list', [
      {
        id: 't-ren',
        title: 'My rename',
        createdAt: 0,
        updatedAt: Date.now(),
        messageCount: 2,
      },
    ]);
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));

    await vi.waitFor(() => {
      const saves = mock().invocations.filter((i) => i.cmd === 'thread_save');
      expect(
        (saves[saves.length - 1].args as { thread: { id: string; title: string } }).thread,
      ).toMatchObject({ id: 't-ren', title: 'My rename' });
      expect(document.body.querySelector('[data-testid="thread-item"]')?.textContent).toContain(
        'My rename',
      );
      expect(document.body.querySelector('[data-testid="thread-rename-input"]')).toBeNull();
    });

    unmount(instance);
  });


  it('forks a thread from the context menu and opens the copy', async () => {
    seed({
      threadList: [
        {
          id: 't-src',
          title: 'Fork me',
          createdAt: 0,
          updatedAt: Date.now(),
          messageCount: 1,
        },
      ],
    });
    // The thread store behind thread_load/thread_save, so the fork's copy
    // round-trips exactly like the real snapshot store would.
    const snapshots = new Map<string, StoredThread>();
    snapshots.set('t-src', {
      id: 't-src',
      title: 'Fork me',
      createdAt: 0,
      messages: [{ id: 'm1', role: 'user', content: 'question' }],
    });
    mock()
      .respondWith('thread_load', (args) => {
        const stored = snapshots.get((args as { threadId: string }).threadId);
        if (!stored) throw new Error('no snapshot');
        return stored;
      })
      .respond('get_cwd', undefined)
      .respondWith('thread_save', (args) => {
        const thread = (args as { thread: StoredThread }).thread;
        snapshots.set(thread.id, thread);
        return {
          id: thread.id,
          title: thread.title,
          createdAt: thread.createdAt ?? 0,
          updatedAt: thread.updatedAt ?? 0,
          messageCount: thread.messages.length,
        };
      })
      .respond('fork_thread', { requestId: 'f-ui', threadId: 'unused' });

    const instance = mount(ChatScreen, { target: target() });
    flushSync();
    await vi.waitFor(() => {
      expect(document.body.querySelector('[data-testid="thread-title"]')?.textContent).toBe(
        'Fork me',
      );
    });

    openContextMenu(document.body.querySelector('[data-testid="thread-item"]') as Element);
    (
      document.body.querySelector('[data-testid="thread-fork-action"]') as HTMLButtonElement
    ).click();
    flushSync();

    await vi.waitFor(() =>
      expect(mock().invocations.some((i) => i.cmd === 'fork_thread')).toBe(true),
    );
    // The terminal listeners attach before the invoke, so the ack is just
    // a sequencing await here.
    await new Promise((resolve) => setTimeout(resolve, 0));
    const forkArgs = (
      mock().invocations.filter((i) => i.cmd === 'fork_thread').pop()?.args ?? {}
    ) as { sourceThreadId: string; newThreadId: string };
    expect(forkArgs.sourceThreadId).toBe('t-src');

    // The refresh after the copy's save must list both threads.
    mock().respond('thread_list', [
      {
        id: 't-src',
        title: 'Fork me',
        createdAt: 0,
        updatedAt: Date.now(),
        messageCount: 1,
      },
      {
        id: forkArgs.newThreadId,
        title: 'Fork of Fork me',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        messageCount: 1,
      },
    ]);
    mock().emit('backend://result', {
      requestId: 'f-ui',
      threadId: forkArgs.newThreadId,
      content: '\u2705 Thread cloned.',
    });

    await vi.waitFor(() => {
      // The copy is persisted, listed and opened.
      const rows = [...document.body.querySelectorAll('[data-testid="thread-item"]')];
      expect(rows.some((n) => n.textContent?.includes('Fork of Fork me'))).toBe(true);
      expect(document.body.querySelector('[data-testid="thread-title"]')?.textContent).toBe(
        'Fork of Fork me',
      );
    });

    unmount(instance);
  });

  it('renames a non-current thread through a load-mutate-save round-trip', async () => {
    seed({
      threadList: [
        {
          id: 't-open',
          title: 'Open chat',
          createdAt: 0,
          updatedAt: Date.now(),
          messageCount: 2,
        },
        {
          id: 't-far',
          title: 'Far chat',
          createdAt: 0,
          updatedAt: Date.now(),
          messageCount: 1,
        },
      ],
    });
    mock()
      .respondWith('thread_load', (args) => {
        const id = (args as { threadId: string }).threadId;
        return id === 't-open'
          ? {
              id: 't-open',
              title: 'Open chat',
              messages: [{ id: 'm1', role: 'user', content: 'open question' }],
              lastModel: null,
            }
          : {
              id: 't-far',
              title: 'Far chat',
              messages: [{ id: 'm1', role: 'user', content: 'far question' }],
              lastModel: null,
            };
      })
      .respond('get_cwd', undefined)
      .respond('thread_save', {
        id: 't-far',
        title: 'Far chat',
        createdAt: 0,
        updatedAt: 0,
        messageCount: 1,
      });

    const instance = mount(ChatScreen, { target: target() });
    flushSync();
    await vi.waitFor(() => {
      expect(document.body.querySelectorAll('[data-testid="thread-item"]').length).toBe(2);
    });
    (document.body.querySelectorAll('[data-testid="thread-item"]')[0] as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(document.body.querySelector('[data-testid="thread-title"]')?.textContent).toBe(
        'Open chat',
      );
    });

    // Rename the row that is NOT open.
    openContextMenu(document.body.querySelectorAll('[data-testid="thread-item"]')[1]);
    (document.body.querySelector('[data-testid="thread-rename-action"]') as HTMLButtonElement).click();
    flushSync();
    const input = document.body.querySelector(
      '[data-testid="thread-rename-input"]',
    ) as HTMLInputElement;
    expect(input.value).toBe('Far chat');
    input.value = 'Far chat renamed';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    mock().respond('thread_list', [
      {
        id: 't-open',
        title: 'Open chat',
        createdAt: 0,
        updatedAt: Date.now(),
        messageCount: 2,
      },
      {
        id: 't-far',
        title: 'Far chat renamed',
        createdAt: 0,
        updatedAt: Date.now(),
        messageCount: 1,
      },
    ]);
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));

    await vi.waitFor(() => {
      // The round-trip: load carried the untouched snapshot, save only the title.
      const loads = mock().invocations.filter((i) => i.cmd === 'thread_load');
      expect((loads[loads.length - 1].args as { threadId: string }).threadId).toBe('t-far');
      const saves = mock().invocations.filter((i) => i.cmd === 'thread_save');
      const saved = (saves[saves.length - 1].args as { thread: StoredThread }).thread;
      expect(saved.id).toBe('t-far');
      expect(saved.title).toBe('Far chat renamed');
      expect(saved.messages.map((m) => m.content)).toEqual(['far question']);
      // The sidebar shows the effective title; the open row is untouched.
      const items = [...document.body.querySelectorAll('[data-testid="thread-item"]')];
      expect(items[1]?.textContent).toContain('Far chat renamed');
      expect(items[0]?.textContent).toContain('Open chat');
    });

    unmount(instance);
  });

  it('saves the inline rename on blur', async () => {
    seed({
      threadList: [
        {
          id: 't-blur',
          title: 'Blur chat',
          createdAt: 0,
          updatedAt: Date.now(),
          messageCount: 1,
        },
      ],
    });
    mock()
      .respond('thread_load', {
        id: 't-blur',
        title: 'Blur chat',
        messages: [{ id: 'm1', role: 'user', content: 'blur question' }],
        lastModel: null,
      })
      .respond('thread_save', {
        id: 't-blur',
        title: 'Blur chat',
        createdAt: 0,
        updatedAt: 0,
        messageCount: 1,
      })
      .respond('thread_list', [
        {
          id: 't-blur',
          title: 'Blur chat',
          createdAt: 0,
          updatedAt: Date.now(),
          messageCount: 1,
        },
      ]);

    const instance = mount(ChatScreen, { target: target() });
    flushSync();
    await vi.waitFor(() => {
      expect(document.body.querySelector('[data-testid="thread-item"]')?.textContent).toContain(
        'Blur chat',
      );
      // The startup auto-open has loaded the thread already.
      expect(document.body.querySelector('[data-testid="thread-title"]')?.textContent).toBe(
        'Blur chat',
      );
    });
    const saveBaseline = mock().invocations.filter((i) => i.cmd === 'thread_save').length;

    openContextMenu(document.body.querySelector('[data-testid="thread-item"]') as Element);
    (document.body.querySelector('[data-testid="thread-rename-action"]') as HTMLButtonElement).click();
    flushSync();
    const input = document.body.querySelector(
      '[data-testid="thread-rename-input"]',
    ) as HTMLInputElement;
    input.value = 'Blur chat saved';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    // The post-rename refresh must return the new title (the save is about
    // to trigger it).
    mock().respond('thread_list', [
      {
        id: 't-blur',
        title: 'Blur chat saved',
        createdAt: 0,
        updatedAt: Date.now(),
        messageCount: 1,
      },
    ]);
    input.dispatchEvent(new Event('blur'));

    await vi.waitFor(() => {
      const saves = mock().invocations.filter((i) => i.cmd === 'thread_save');
      expect(saves.length).toBe(saveBaseline + 1);
      expect(
        (saves[saves.length - 1].args as { thread: { title: string } }).thread.title,
      ).toBe('Blur chat saved');
      expect(document.body.querySelector('[data-testid="thread-rename-input"]')).toBeNull();
    });

    unmount(instance);
  });

  it('cancels the inline rename on Escape without persisting', async () => {
    seed({
      threadList: [
        {
          id: 't-esc',
          title: 'Escape chat',
          createdAt: 0,
          updatedAt: Date.now(),
          messageCount: 1,
        },
      ],
    });
    // Open the thread first so the rename targets the CURRENT thread: if
    // Escape were wired to commit, chat.rename() would persist through
    // thread_save and the count assertion below would fail. (A non-open
    // thread would hit the load round-trip, whose unscripted load rejection
    // is swallowed and hides the mutation.)
    mock()
      .respond('thread_load', {
        id: 't-esc',
        title: 'Escape chat',
        messages: [{ id: 'm1', role: 'user', content: 'escape question' }],
        lastModel: null,
      })
      .respond('get_cwd', undefined)
      .respond('thread_save', {
        id: 't-esc',
        title: 'Escape chat',
        createdAt: 0,
        updatedAt: 0,
        messageCount: 1,
      });
    const instance = mount(ChatScreen, { target: target() });
    flushSync();
    await vi.waitFor(() => {
      expect(document.body.querySelector('[data-testid="thread-item"]')?.textContent).toContain(
        'Escape chat',
      );
      // The startup auto-open has loaded the thread already.
      expect(document.body.querySelector('[data-testid="thread-title"]')?.textContent).toBe(
        'Escape chat',
      );
    });
    const saveBaseline = mock().invocations.filter((i) => i.cmd === 'thread_save').length;

    openContextMenu(document.body.querySelector('[data-testid="thread-item"]') as Element);
    (document.body.querySelector('[data-testid="thread-rename-action"]') as HTMLButtonElement).click();
    flushSync();
    const input = document.body.querySelector(
      '[data-testid="thread-rename-input"]',
    ) as HTMLInputElement;
    expect(input.value).toBe('Escape chat');
    input.value = 'should not stick';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    flushSync();

    expect(document.body.querySelector('[data-testid="thread-rename-input"]')).toBeNull();
    expect(document.body.querySelector('[data-testid="thread-item"]')?.textContent).toContain(
      'Escape chat',
    );
    await vi.waitFor(() => {
      expect(mock().invocations.filter((i) => i.cmd === 'thread_save')).toHaveLength(saveBaseline);
    });

    unmount(instance);
  });

  it('still applies a backend agent rename to the sidebar', async () => {
    seed({
      threadList: [
        {
          id: 't-agent',
          title: 'Seed title',
          createdAt: 0,
          updatedAt: Date.now(),
          messageCount: 1,
        },
      ],
    });
    mock()
      .respond('thread_load', {
        id: 't-agent',
        title: 'Seed title',
        messages: [{ id: 'm1', role: 'user', content: 'agent question' }],
        lastModel: null,
      })
      .respond('get_cwd', undefined);

    const instance = mount(ChatScreen, { target: target() });
    flushSync();
    await vi.waitFor(() => {
      expect(document.body.querySelector('[data-testid="thread-item"]')?.textContent).toContain(
        'Seed title',
      );
      // The startup auto-open has loaded the thread already.
      expect(document.body.querySelector('[data-testid="thread-title"]')?.textContent).toBe(
        'Seed title',
      );
    });

    mock().emit('backend://thread_renamed', { threadId: 't-agent', name: 'Agent name' });
    flushSync();
    expect(document.body.querySelector('[data-testid="thread-item"]')?.textContent).toContain(
      'Agent name',
    );
    expect(document.body.querySelector('[data-testid="thread-title"]')?.textContent).toBe(
      'Agent name',
    );

    unmount(instance);
  });

  it('shows the renamed title when an inactive thread is selected (stale-header regression)', async () => {
    // The bug: the agent renamed the thread while it sat inactive in the
    // sidebar (the row showed the new name), but selecting it brought the old
    // name back, because the open title was restored from the stale stored
    // snapshot instead of the patched sidebar entry.
    const now = Date.now();
    seed({
      threadList: [
        {
          id: 't-open',
          title: 'Open chat',
          createdAt: 0,
          updatedAt: now,
          messageCount: 1,
        },
        {
          id: 't-bg',
          title: 'Old name',
          createdAt: 0,
          updatedAt: now - 1_000,
          messageCount: 1,
        },
      ],
    });
    mock()
      .respondWith('thread_load', (args: unknown) => {
        const { threadId } = args as { threadId: string };
        return threadId === 't-open'
          ? {
              id: 't-open',
              title: 'Open chat',
              createdAt: 0,
              messages: [{ id: 'm1', role: 'user', content: 'open question' }],
              lastModel: null,
            }
          : {
              // The store has not received the rename yet: the load still
              // carries the old name, the sidebar patch is the fresher copy.
              id: 't-bg',
              title: 'Old name',
              createdAt: 0,
              messages: [{ id: 'm2', role: 'user', content: 'background question' }],
              lastModel: null,
            };
      })
      .respond('get_cwd', undefined)
      .respond('thread_save', {
        id: 't-bg',
        title: 'Renamed in background',
        createdAt: 0,
        updatedAt: now - 1_000,
        messageCount: 1,
      });

    const instance = mount(ChatScreen, { target: target() });
    flushSync();
    await vi.waitFor(() => {
      expect(document.body.querySelectorAll('[data-testid="thread-item"]').length).toBe(2);
      // The startup auto-open picked the most recent thread.
      expect(document.body.querySelector('[data-testid="thread-title"]')?.textContent).toBe(
        'Open chat',
      );
    });

    // The agent renames the inactive thread: its row shows the new name.
    // The rename persists through a load-mutate-save round trip, whose
    // refresh returns the store with the new title.
    mock().respond('thread_list', [
      { id: 't-open', title: 'Open chat', createdAt: 0, updatedAt: now, messageCount: 1 },
      {
        id: 't-bg',
        title: 'Renamed in background',
        createdAt: 0,
        updatedAt: now - 1_000,
        messageCount: 1,
      },
    ]);
    mock().emit('backend://thread_renamed', {
      threadId: 't-bg',
      name: 'Renamed in background',
    });
    await vi.waitFor(() => {
      const items = [...document.body.querySelectorAll('[data-testid="thread-item"]')];
      expect(items[1]?.textContent).toContain('Renamed in background');
      expect(items[0]?.textContent).toContain('Open chat');
    });

    // Selecting the renamed thread shows the new name everywhere, without a
    // reselect cycle and without the old name flashing back.
    (document.body.querySelectorAll('[data-testid="thread-item"]')[1] as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(document.body.querySelector('[data-testid="thread-title"]')?.textContent).toBe(
        'Renamed in background',
      );
    });
    const items = [...document.body.querySelectorAll('[data-testid="thread-item"]')];
    expect(items[1]?.textContent).toContain('Renamed in background');

    unmount(instance);
  });
});


describe('ChatScreen folder groups (roadmap item 9)', () => {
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

  function seedList(group: string | null): ThreadMeta[] {
    return [
      {
        id: 't-grouped',
        title: 'Grouped chat',
        createdAt: 0,
        updatedAt: Date.now(),
        messageCount: 1,
        group,
      },
      {
        id: 't-loose',
        title: 'Loose chat',
        createdAt: 0,
        updatedAt: Date.now(),
        messageCount: 1,
      },
    ];
  }

  function seedTransport(): void {
    mock()
      .respondWith('thread_load', (args) => {
        const id = (args as { threadId: string }).threadId;
        return id === 't-grouped'
          ? {
              id: 't-grouped',
              title: 'Grouped chat',
              messages: [{ id: 'm1', role: 'user', content: 'grouped question' }],
              group: 'Work',
            }
          : {
              id: 't-loose',
              title: 'Loose chat',
              messages: [{ id: 'm1', role: 'user', content: 'loose question' }],
              group: null,
            };
      })
      .respond('get_cwd', undefined);
  }

  /** Right-click on a sidebar row: the shared context-menu entry point. */
  function openContextMenu(row: Element): void {
    row.dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 12, clientY: 30 }),
    );
    flushSync();
  }

  /** Drive the "Move to group" flow to a new group with the given name. */
  function moveViaNewGroup(name: string): HTMLInputElement {
    (document.body.querySelector('[data-testid="thread-move-action"]') as HTMLButtonElement).click();
    flushSync();
    (document.body.querySelector('[data-testid="new-group-action"]') as HTMLButtonElement).click();
    flushSync();
    const input = document.body.querySelector(
      '[data-testid="new-group-input"]',
    ) as HTMLInputElement;
    expect(input).not.toBeNull();
    input.value = name;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    return input;
  }

  function lastSave(): StoredThread {
    const saves = mock().invocations.filter((i) => i.cmd === 'thread_save');
    return (saves[saves.length - 1].args as { thread: StoredThread }).thread;
  }

  it('moves a background thread into a new group from the context menu', async () => {
    seed({ threadList: seedList(null) });
    seedTransport();
    mock().respond('thread_save', {
      id: 't-loose',
      title: 'Loose chat',
      createdAt: 0,
      updatedAt: 0,
      messageCount: 1,
      group: 'Work',
    });

    const instance = mount(ChatScreen, { target: target() });
    flushSync();
    await vi.waitFor(() => {
      expect(document.body.querySelectorAll('[data-testid="thread-item"]').length).toBe(2);
    });

    // Move the row that is NOT open (row[0] is the startup auto-open thread).
    openContextMenu(document.body.querySelectorAll('[data-testid="thread-item"]')[1]);
    const input = moveViaNewGroup('Work');
    mock().respond('thread_list', seedList('Work'));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));

    await vi.waitFor(() => {
      // The save round trip carried the untouched snapshot plus the group.
      const saved = lastSave();
      expect(saved.id).toBe('t-loose');
      expect(saved.group).toBe('Work');
      expect(saved.messages.map((m) => m.content)).toEqual(['loose question']);
    });
    await vi.waitFor(() => {
      // Folder header first in the sidebar, above the age-group labels.
      const nav = document.body.querySelector('.thread-scroll') as HTMLElement;
      const header = nav.querySelector('[data-testid="folder-header"]') as HTMLElement;
      expect(header.textContent).toContain('Work');
      expect(header.textContent).toContain('1');
      expect(header.getAttribute('aria-expanded')).toBe('true');
      expect(nav.firstElementChild).toBe(header);
      // Every thread still appears exactly once.
      expect(nav.querySelectorAll('[data-testid="thread-item"]').length).toBe(2);
    });

    unmount(instance);
  });

  it('collapses and re-expands a folder header (session-only state)', async () => {
    seed({ threadList: seedList('Work') });
    seedTransport();

    const instance = mount(ChatScreen, { target: target() });
    flushSync();
    await vi.waitFor(() => {
      expect(document.body.querySelectorAll('[data-testid="thread-item"]').length).toBe(2);
    });
    const header = document.body.querySelector(
      '[data-testid="folder-header"]',
    ) as HTMLButtonElement;
    expect(header).not.toBeNull();
    expect(header.getAttribute('aria-expanded')).toBe('true');

    header.click();
    flushSync();
    expect(header.getAttribute('aria-expanded')).toBe('false');
    // Only the ungrouped row remains visible; the folder is hidden, not deleted.
    expect(document.body.querySelectorAll('[data-testid="thread-item"]').length).toBe(1);

    header.click();
    flushSync();
    expect(header.getAttribute('aria-expanded')).toBe('true');
    expect(document.body.querySelectorAll('[data-testid="thread-item"]').length).toBe(2);

    unmount(instance);
  });

  it('clears the group with "No group" and returns the thread to the age sections', async () => {
    seed({ threadList: seedList('Work') });
    seedTransport();
    mock().respond('thread_save', {
      id: 't-grouped',
      title: 'Grouped chat',
      createdAt: 0,
      updatedAt: 0,
      messageCount: 1,
      group: null,
    });

    const instance = mount(ChatScreen, { target: target() });
    flushSync();
    await vi.waitFor(() => {
      expect(document.body.querySelector('[data-testid="folder-header"]')).not.toBeNull();
    });

    // The grouped row is the startup auto-open thread: the move goes through
    // the chat-state snapshot (the open thread's authoritative save path).
    openContextMenu(document.body.querySelectorAll('[data-testid="thread-item"]')[0]);
    (
      document.body.querySelector('[data-testid="thread-move-action"]') as HTMLButtonElement
    ).click();
    flushSync();
    mock().respond('thread_list', seedList(null));
    (document.body.querySelector('[data-testid="no-group-action"]') as HTMLButtonElement).click();

    await vi.waitFor(() => {
      expect(lastSave().group).toBeNull();
    });
    await vi.waitFor(() => {
      expect(document.body.querySelector('[data-testid="folder-header"]')).toBeNull();
      // Back in the ungrouped "Today" age section, still exactly once.
      const items = [...document.body.querySelectorAll('[data-testid="thread-item"]')];
      expect(items.length).toBe(2);
      expect(items[0].textContent).toContain('Grouped chat');
    });

    unmount(instance);
  });

  it('keeps the group of the open thread across its regular snapshot saves', async () => {
    seed({ threadList: seedList('Work') });
    seedTransport();

    const instance = mount(ChatScreen, { target: target() });
    flushSync();
    await vi.waitFor(() => {
      expect(document.body.querySelector('[data-testid="thread-title"]')?.textContent).toBe(
        'Grouped chat',
      );
      expect(document.body.querySelector('[data-testid="folder-header"]')).not.toBeNull();
    });

    // The auto-opened thread was loaded with group "Work"; a chat-state save
    // (driven here by an explicit chat-state move to the same group) must
    // carry the loaded group forward instead of dropping it.
    mock()
      .respond('send_request', { requestId: 'r-grp' })
      .respond('thread_save', {
        id: 't-grouped',
        title: 'Grouped chat',
        createdAt: 0,
        updatedAt: 0,
        messageCount: 1,
        group: 'Work',
      });
    await vi.waitFor(() => {
      expect(document.body.querySelector('[data-testid="composer-input"]')).not.toBeNull();
    });
    const input = document.body.querySelector(
      '[data-testid="composer-input"]',
    ) as HTMLTextAreaElement;
    input.value = 'hello again';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    mock().respond('thread_list', seedList('Work'));
    (document.body.querySelector('[data-testid="send-btn"]') as HTMLButtonElement).click();
    mock().emit('backend://result', {
      requestId: 'r-grp',
      threadId: 't-grouped',
      content: 'answer',
    });

    await vi.waitFor(() => {
      expect(lastSave().group).toBe('Work');
    });
    // The sidebar keeps rendering the folder after the refresh.
    expect(document.body.querySelector('[data-testid="folder-header"]')).not.toBeNull();

    unmount(instance);
  });
});

describe('ChatScreen group management (roadmap item 9 follow-up)', () => {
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

  /** Right-click on a sidebar element: the shared context-menu entry point. */
  function contextMenu(node: Element, x = 40, y = 90): void {
    node.dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: x, clientY: y }),
    );
    flushSync();
  }

  function row(id: string, title: string, group?: string | null): ThreadMeta {
    return { id, title, createdAt: 0, updatedAt: Date.now(), messageCount: 1, group };
  }

  /** Serve `thread_load` from a fixed list, so the startup open can load one. */
  function seedThreadLoads(list: ThreadMeta[]): void {
    mock()
      .respondWith('thread_load', (args) => {
        const id = (args as { threadId: string }).threadId;
        const found = list.find((t) => t.id === id);
        if (!found) throw new Error(`no snapshot for ${id}`);
        return {
          id: found.id,
          title: found.title,
          messages: [{ id: 'm1', role: 'user', content: 'question' }],
          lastModel: null,
          group: found.group ?? null,
        };
      })
      .respond('get_cwd', undefined);
  }

  /** The header of the group with this exact name. */
  function headerFor(name: string): Element {
    const headers = [...document.body.querySelectorAll('[data-testid="folder-header"]')];
    const found = headers.find(
      (h) => h.querySelector('.folder-name')?.textContent?.trim() === name,
    );
    if (!found) throw new Error(`no group header named ${name}`);
    return found;
  }

  function headerNames(): (string | undefined)[] {
    return [...document.body.querySelectorAll('[data-testid="folder-header"] .folder-name')].map(
      (n) => n.textContent?.trim(),
    );
  }

  function invocationCount(cmd: 'group_create' | 'group_rename' | 'group_delete'): number {
    return mock().invocations.filter((i) => i.cmd === cmd).length;
  }

  it('creates a group from the sidebar background menu and keeps it across a restart', async () => {
    seed({ threadList: [] });
    mock().respond('group_list', []).respond('group_create', ['Work']);

    const first = mount(ChatScreen, { target: target() });
    flushSync();
    await vi.waitFor(() => {
      expect(document.body.querySelector('[data-testid="new-chat"]')).not.toBeNull();
    });

    // Right-click the thread-list background: the menu holds a single item.
    contextMenu(document.body.querySelector('[data-testid="thread-scroll"]') as Element);
    expect(document.body.querySelector('[data-testid="sidebar-context-menu"]')).not.toBeNull();
    const item = document.body.querySelector(
      '[data-testid="sidebar-new-group-action"]',
    ) as HTMLButtonElement;
    expect(item.textContent?.trim()).toBe('New group');
    item.click();
    flushSync();

    const input = document.body.querySelector('[data-testid="new-group-input"]') as HTMLInputElement;
    expect(input).not.toBeNull();
    input.value = 'Work';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));

    await vi.waitFor(() => {
      expect(invocationCount('group_create')).toBe(1);
      expect(mock().invocations.filter((i) => i.cmd === 'group_create').pop()?.args).toEqual({
        name: 'Work',
      });
    });
    await vi.waitFor(() => {
      const header = document.body.querySelector('[data-testid="folder-header"]');
      expect(header?.textContent).toContain('Work');
      expect(header?.textContent).toContain('0');
    });
    expect(document.body.querySelector('[data-testid="sidebar-context-menu"]')).toBeNull();

    unmount(first);

    // A restart reads the persisted list: the empty group is still there.
    mock().respond('group_list', ['Work']);
    const second = mount(ChatScreen, { target: target() });
    flushSync();
    await vi.waitFor(() => {
      const header = document.body.querySelector('[data-testid="folder-header"]');
      expect(header?.textContent).toContain('Work');
      expect(header?.textContent).toContain('0');
    });

    unmount(second);
  });

  it('offers Rename and Delete on a group header and keeps the three menus apart', async () => {
    const list = [row('t-work', 'Work chat', 'Work'), row('t-loose', 'Loose chat')];
    seed({ threadList: list });
    seedThreadLoads(list);
    mock().respond('group_list', ['Work']);

    const instance = mount(ChatScreen, { target: target() });
    flushSync();
    await vi.waitFor(() => {
      expect(document.body.querySelectorAll('[data-testid="thread-item"]').length).toBe(2);
      expect(document.body.querySelector('[data-testid="folder-header"]')).not.toBeNull();
    });

    contextMenu(headerFor('Work'));
    const groupMenu = document.body.querySelector('[data-testid="group-context-menu"]') as HTMLElement;
    expect(groupMenu).not.toBeNull();
    expect(document.body.querySelector('[data-testid="group-rename-action"]')?.textContent?.trim()).toBe(
      'Rename',
    );
    expect(document.body.querySelector('[data-testid="group-delete-action"]')?.textContent?.trim()).toBe(
      'Delete',
    );
    expect(groupMenu.querySelectorAll('.ctx-item').length).toBe(2);
    // Neither the thread menu nor the background menu opened.
    expect(document.body.querySelector('[data-testid="sidebar-context-menu"]')).toBeNull();
    expect(document.body.querySelector('[data-testid="thread-context-menu"]')).toBeNull();

    // A thread row still opens the thread menu, not the group one.
    contextMenu(document.body.querySelector('[data-testid="thread-item"]') as Element);
    expect(document.body.querySelector('[data-testid="thread-context-menu"]')).not.toBeNull();
    expect(document.body.querySelector('[data-testid="group-context-menu"]')).toBeNull();

    // The background opens the New group menu only.
    contextMenu(document.body.querySelector('[data-testid="thread-scroll"]') as Element);
    expect(document.body.querySelector('[data-testid="sidebar-context-menu"]')).not.toBeNull();
    expect(document.body.querySelector('[data-testid="thread-context-menu"]')).toBeNull();
    expect(document.body.querySelector('[data-testid="group-context-menu"]')).toBeNull();

    unmount(instance);
  });

  it('renames a group inline and keeps its threads together under the new name', async () => {
    const list = [row('t-work', 'Work chat', 'Work'), row('t-loose', 'Loose chat')];
    seed({ threadList: list });
    seedThreadLoads(list);
    mock().respond('group_list', ['Work']).respond('group_rename', ['Personal']);

    const instance = mount(ChatScreen, { target: target() });
    flushSync();
    await vi.waitFor(() => {
      expect(headerNames()).toEqual(['Work']);
    });

    contextMenu(headerFor('Work'));
    (document.body.querySelector('[data-testid="group-rename-action"]') as HTMLButtonElement).click();
    flushSync();
    const input = document.body.querySelector('[data-testid="group-rename-input"]') as HTMLInputElement;
    expect(input).not.toBeNull();
    expect(input.value).toBe('Work');
    input.value = '  Personal  ';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    // The refresh after the rename must return the re-filed thread.
    mock().respond('thread_list', [
      row('t-work', 'Work chat', 'Personal'),
      row('t-loose', 'Loose chat'),
    ]);
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));

    await vi.waitFor(() => {
      const renames = mock().invocations.filter((i) => i.cmd === 'group_rename');
      expect(renames.length).toBe(1);
      // The name is normalized (trimmed) before it is sent.
      expect(renames[0].args).toEqual({ from: 'Work', to: 'Personal' });
    });
    await vi.waitFor(() => {
      expect(headerNames()).toEqual(['Personal']);
      expect(headerFor('Personal').querySelector('.folder-count')?.textContent?.trim()).toBe('1');
      expect(document.body.querySelectorAll('[data-testid="thread-item"]').length).toBe(2);
    });

    unmount(instance);
  });

  it('cancels the inline group rename on Escape and blur', async () => {
    const list = [row('t-work', 'Work chat', 'Work')];
    seed({ threadList: list });
    seedThreadLoads(list);
    mock().respond('group_list', ['Work']);

    const baseline = invocationCount('group_rename');
    const instance = mount(ChatScreen, { target: target() });
    flushSync();
    await vi.waitFor(() => {
      expect(headerNames()).toEqual(['Work']);
    });

    const openRename = (): HTMLInputElement => {
      contextMenu(headerFor('Work'));
      (document.body.querySelector('[data-testid="group-rename-action"]') as HTMLButtonElement).click();
      flushSync();
      return document.body.querySelector('[data-testid="group-rename-input"]') as HTMLInputElement;
    };

    // Escape cancels.
    let input = openRename();
    input.value = 'Personal';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    flushSync();
    expect(document.body.querySelector('[data-testid="group-rename-input"]')).toBeNull();
    expect(headerNames()).toEqual(['Work']);

    // Blur cancels too.
    input = openRename();
    input.value = 'Personal';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    input.dispatchEvent(new Event('blur'));
    flushSync();
    expect(document.body.querySelector('[data-testid="group-rename-input"]')).toBeNull();
    expect(headerNames()).toEqual(['Work']);

    expect(invocationCount('group_rename')).toBe(baseline);

    unmount(instance);
  });

  it('rejects a blank group rename without changing anything', async () => {
    const list = [row('t-work', 'Work chat', 'Work')];
    seed({ threadList: list });
    seedThreadLoads(list);
    mock().respond('group_list', ['Work']);

    const baseline = invocationCount('group_rename');
    const instance = mount(ChatScreen, { target: target() });
    flushSync();
    await vi.waitFor(() => {
      expect(headerNames()).toEqual(['Work']);
    });

    contextMenu(headerFor('Work'));
    (document.body.querySelector('[data-testid="group-rename-action"]') as HTMLButtonElement).click();
    flushSync();
    const input = document.body.querySelector('[data-testid="group-rename-input"]') as HTMLInputElement;
    input.value = '   ';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    flushSync();

    expect(document.body.querySelector('[data-testid="group-rename-input"]')).toBeNull();
    expect(headerNames()).toEqual(['Work']);
    expect(invocationCount('group_rename')).toBe(baseline);

    unmount(instance);
  });

  it('merges into an existing group when the rename target already exists', async () => {
    const list = [row('t-work', 'Work chat', 'Work'), row('t-home', 'Home chat', 'Home')];
    seed({ threadList: list });
    seedThreadLoads(list);
    mock().respond('group_list', ['Home', 'Work']).respond('group_rename', ['Home']);

    const instance = mount(ChatScreen, { target: target() });
    flushSync();
    await vi.waitFor(() => {
      expect(headerNames()).toEqual(['Home', 'Work']);
    });

    contextMenu(headerFor('Work'));
    (document.body.querySelector('[data-testid="group-rename-action"]') as HTMLButtonElement).click();
    flushSync();
    const input = document.body.querySelector('[data-testid="group-rename-input"]') as HTMLInputElement;
    input.value = 'home';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    mock().respond('thread_list', [
      row('t-work', 'Work chat', 'Home'),
      row('t-home', 'Home chat', 'Home'),
    ]);
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));

    await vi.waitFor(() => {
      expect(mock().invocations.filter((i) => i.cmd === 'group_rename').pop()?.args).toEqual({
        from: 'Work',
        to: 'home',
      });
    });
    await vi.waitFor(() => {
      expect(headerNames()).toEqual(['Home']);
      expect(headerFor('Home').querySelector('.folder-count')?.textContent?.trim()).toBe('2');
      expect(document.body.querySelectorAll('[data-testid="thread-item"]').length).toBe(2);
    });

    unmount(instance);
  });

  it('confirms a group delete, ungroups its chats and keeps every chat', async () => {
    const list = [row('t-work', 'Work chat', 'Work'), row('t-loose', 'Loose chat')];
    seed({ threadList: list });
    seedThreadLoads(list);
    mock().respond('group_list', ['Work']).respond('group_delete', []);

    const baseline = invocationCount('group_delete');
    const instance = mount(ChatScreen, { target: target() });
    flushSync();
    await vi.waitFor(() => {
      expect(headerNames()).toEqual(['Work']);
      expect(document.body.querySelectorAll('[data-testid="thread-item"]').length).toBe(2);
    });

    contextMenu(headerFor('Work'));
    (document.body.querySelector('[data-testid="group-delete-action"]') as HTMLButtonElement).click();
    flushSync();

    const dialog = document.body.querySelector('[data-testid="confirm-dialog"]') as HTMLElement;
    expect(dialog).not.toBeNull();
    expect(dialog.textContent).toContain('Work');
    // The modal states the chats are kept and become ungrouped.
    expect(dialog.textContent).toContain('not deleted');
    expect(dialog.textContent).toContain('ungrouped');
    // Nothing happens before the confirm click.
    expect(invocationCount('group_delete')).toBe(baseline);

    mock().respond('thread_list', [row('t-work', 'Work chat'), row('t-loose', 'Loose chat')]);
    (document.body.querySelector('[data-testid="confirm-delete"]') as HTMLButtonElement).click();

    await vi.waitFor(() => {
      const deletes = mock().invocations.filter((i) => i.cmd === 'group_delete');
      expect(deletes.length).toBe(baseline + 1);
      expect(deletes[deletes.length - 1].args).toEqual({ name: 'Work' });
    });
    await vi.waitFor(() => {
      // The group is gone, both chats stay, now ungrouped.
      expect(document.body.querySelector('[data-testid="folder-header"]')).toBeNull();
      expect(document.body.querySelectorAll('[data-testid="thread-item"]').length).toBe(2);
      const nav = document.body.querySelector('[data-testid="thread-scroll"]');
      expect(nav?.textContent).toContain('Work chat');
      expect(nav?.textContent).toContain('Loose chat');
    });

    unmount(instance);
  });

  it('cancels the group delete and leaves the group and its chats unchanged', async () => {
    const list = [row('t-work', 'Work chat', 'Work')];
    seed({ threadList: list });
    seedThreadLoads(list);
    mock().respond('group_list', ['Work']);

    const baseline = invocationCount('group_delete');
    const instance = mount(ChatScreen, { target: target() });
    flushSync();
    await vi.waitFor(() => {
      expect(headerNames()).toEqual(['Work']);
    });

    const openDelete = (): void => {
      contextMenu(headerFor('Work'));
      (document.body.querySelector('[data-testid="group-delete-action"]') as HTMLButtonElement).click();
      flushSync();
    };

    // Cancel button.
    openDelete();
    expect(document.body.querySelector('[data-testid="confirm-dialog"]')).not.toBeNull();
    (document.body.querySelector('[data-testid="confirm-cancel"]') as HTMLButtonElement).click();
    flushSync();
    expect(document.body.querySelector('[data-testid="confirm-dialog"]')).toBeNull();
    expect(invocationCount('group_delete')).toBe(baseline);
    expect(headerNames()).toEqual(['Work']);

    // Escape.
    openDelete();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    flushSync();
    expect(document.body.querySelector('[data-testid="confirm-dialog"]')).toBeNull();
    expect(invocationCount('group_delete')).toBe(baseline);
    expect(headerNames()).toEqual(['Work']);
    expect(document.body.querySelectorAll('[data-testid="thread-item"]').length).toBe(1);

    unmount(instance);
  });
});

describe('ChatScreen startup: open the most recent thread', () => {
  it('opens the newest saved thread automatically at startup', async () => {
    seed({
      threadList: [
        {
          id: 't-newest',
          title: 'Newest chat',
          createdAt: 0,
          updatedAt: Date.now(),
          messageCount: 2,
        },
        {
          id: 't-older',
          title: 'Older chat',
          createdAt: 0,
          updatedAt: 1,
          messageCount: 1,
        },
      ],
    });
    mock()
      .respond('thread_load', {
        id: 't-newest',
        title: 'Newest chat',
        messages: [{ id: 'm1', role: 'user', content: 'recent question' }],
        lastModel: null,
      })
      .respond('get_cwd', undefined);

    const instance = mount(ChatScreen, { target: target() });
    await vi.waitFor(() => {
      expect(document.body.querySelector('[data-testid="thread-title"]')?.textContent).toBe(
        'Newest chat',
      );
      expect(document.body.querySelector('[data-testid="chat-empty"]')).toBeNull();
      expect(document.body.querySelector('[data-testid="msg-user"]')?.textContent).toContain(
        'recent question',
      );
    });
    const load = mock().invocations.filter((i) => i.cmd === 'thread_load').pop();
    expect((load?.args as { threadId: string }).threadId).toBe('t-newest');

    unmount(instance);
  });

  it('stays on the blank new chat when there are no saved threads', async () => {
    seed();
    // The invocations log is a file-wide singleton: assert against a baseline.
    const loadBaseline = mock().invocations.filter((i) => i.cmd === 'thread_load').length;
    const instance = mount(ChatScreen, { target: target() });
    // The startup refresh has settled (the sidebar shows no threads) without
    // ever reaching for a snapshot.
    await vi.waitFor(() => {
      expect(document.body.querySelector('.thread-empty')?.textContent).toContain(
        'No saved threads yet.',
      );
    });
    expect(document.body.querySelector('[data-testid="thread-title"]')?.textContent).toBe(
      'New chat',
    );
    expect(document.body.querySelector('[data-testid="chat-empty"]')).not.toBeNull();
    expect(mock().invocations.filter((i) => i.cmd === 'thread_load')).toHaveLength(loadBaseline);

    unmount(instance);
  });
});

describe('Composer model refresh button', () => {
  const EXTENDED = {
    models: [
      ...CATALOG.models,
      {
        name: 'gpt-5-mini',
        provider: 'OpenAI',
        displayName: 'GPT-5 mini',
        active: true,
        imageGeneration: false,
      },
    ],
    default: CATALOG.default,
  };

  function refreshButton(): HTMLButtonElement {
    return document.body.querySelector(
      '[data-testid="models-refresh-btn"]',
    ) as HTMLButtonElement;
  }

  function modelSelect(): HTMLSelectElement {
    return document.body.querySelector(
      'select#composer-model-select',
    ) as HTMLSelectElement;
  }

  it('re-fetches the catalog on demand and replaces the selector options', async () => {
    seed({ models: true });
    const instance = mount(ChatScreen, { target: target() });
    await vi.waitFor(() => expect(modelSelect().options).toHaveLength(2));

    // The list was served but incomplete (a provider's group is missing):
    // the manual refresh asks the backend again, the result replaces the
    // whole option list.
    mock().respond('list_models', EXTENDED);
    const baseline = mock().invocations.filter((i) => i.cmd === 'list_models').length;
    refreshButton().click();
    await vi.waitFor(() => {
      expect(mock().invocations.filter((i) => i.cmd === 'list_models').length).toBe(
        baseline + 1,
      );
      expect(modelSelect().options).toHaveLength(3);
    });

    unmount(instance);
  });

  it('disables while a refresh is in flight', async () => {
    seed({ models: true });
    const instance = mount(ChatScreen, { target: target() });
    await vi.waitFor(() => {
      expect(refreshButton()).not.toBeNull();
      expect(refreshButton().disabled).toBe(false);
      expect(modelSelect().options).toHaveLength(2);
    });

    const baseline = mock().invocations.filter((i) => i.cmd === 'list_models').length;
    let resolveFetch: (value: ModelsCatalog) => void = () => {};
    mock().respondWith(
      'list_models',
      (() =>
        new Promise<ModelsCatalog>((resolve) => {
          resolveFetch = resolve;
        })) as unknown as (args: unknown) => ModelsCatalog,
    );
    refreshButton().click();
    // The button's round must have reached list_models before the answer
    // resolves: the invoke round trip is asynchronous (flushSync does not
    // flush microtasks), so resolving earlier would land on a no-op.
    await vi.waitFor(() =>
      expect(mock().invocations.filter((i) => i.cmd === 'list_models').length).toBe(
        baseline + 1,
      ),
    );
    flushSync();
    expect(refreshButton().disabled).toBe(true);

    resolveFetch(EXTENDED);
    await vi.waitFor(() => expect(refreshButton().disabled).toBe(false));
    unmount(instance);
  });

  it('opens the lightbox from a #thread=<id>&lightbox=image deep link', async () => {
    const threadId = 'dl-thread';
    const stored: StoredThread = {
      id: threadId,
      title: 'media thread',
      createdAt: 1,
      updatedAt: 1,
      messages: [
        {
          id: 'm1',
          role: 'assistant',
          content: 'previews below',
          attachments: [
            {
              kind: 'image',
              mimeType: 'image/png',
              filename: 'trace.png',
              size: 340 * 1024,
              source: 'file',
              payload: '/data/media/trace.png',
              caption: null,
            },
          ],
        },
      ],
    };
    seed({
      threadList: [
        { id: threadId, title: 'media thread', createdAt: 1, updatedAt: 1, messageCount: 1 },
      ],
    });
    mock()
      .respond('thread_load', stored)
      .respond('attachment_asset_uri', 'asset://localhost/trace')
      .respond('get_cwd', undefined);
    window.location.hash = `#thread=${threadId}&lightbox=image`;
    const instance = mount(ChatScreen, { target: target() });
    try {
      await vi.waitFor(() => expect(lightbox.kind).toBe('image'));
      expect(lightbox.src).toBe('asset://localhost/trace');
      expect(lightbox.filename).toBe('trace.png');
      // The params are consumed once: the hash is reset so a re-render (or a
      // later hashchange) never re-opens the overlay.
      expect(window.location.hash).toBe('#/chat');
    } finally {
      lightbox.close();
      unmount(instance);
    }
  });

  it('registers the open thread ordered audio queue with the playback store', async () => {
    const threadId = 'queue-thread';
    const stored: StoredThread = {
      id: threadId,
      title: 'audio thread',
      createdAt: 1,
      updatedAt: 1,
      messages: [
        {
          id: 'm1',
          role: 'assistant',
          content: 'media below',
          attachments: [
            {
              kind: 'video',
              mimeType: 'video/mp4',
              filename: 'clip.mp4',
              size: 1000,
              source: 'file',
              payload: '/data/media/clip.mp4',
              caption: null,
            },
            {
              kind: 'audio',
              mimeType: 'audio/ogg',
              filename: 'one.ogg',
              size: 10,
              source: 'file',
              payload: '/data/media/one.ogg',
              caption: null,
            },
            {
              kind: 'audio',
              mimeType: 'audio/mpeg',
              filename: 'two.mp3',
              size: 10,
              source: 'file',
              payload: '/data/media/two.mp3',
              caption: null,
            },
          ],
        },
        { id: 'm2', role: 'user', content: 'nice' },
      ],
    };
    seed({
      threadList: [
        { id: threadId, title: 'audio thread', createdAt: 1, updatedAt: 1, messageCount: 2 },
      ],
    });
    mock()
      .respond('thread_load', stored)
      .respondWith(
        'attachment_asset_uri',
        (args) => `asset://localhost${(args as { path: string }).path}`,
      )
      .respond('get_cwd', undefined);
    const instance = mount(ChatScreen, { target: target() });
    try {
      // The queue lists the audio only (the video never queues), in message
      // order, with resolved display URIs and filename labels.
      await vi.waitFor(() =>
        expect(playback.queueFor(threadId).map((e) => e.label)).toEqual(['one.ogg', 'two.mp3']),
      );
      expect(playback.queueFor(threadId).map((e) => e.src)).toEqual([
        'asset://localhost/data/media/one.ogg',
        'asset://localhost/data/media/two.mp3',
      ]);
    } finally {
      playback.stop();
      unmount(instance);
    }
  });
});

describe('ChatScreen split view: divider drag and pane activation', () => {
  function panes(): HTMLElement[] {
    return [...document.body.querySelectorAll('[data-testid="chat-pane"]')] as HTMLElement[];
  }

  function dividers(): HTMLElement[] {
    return [...document.body.querySelectorAll('[data-testid="pane-divider"]')] as HTMLElement[];
  }

  /** The pane's inline flex shorthand, e.g. "0 0 874px". */
  function flex(el: HTMLElement): string {
    return el.style.flex;
  }

  /** The fixed pixel basis of a `0 0 <n>px` pane. */
  function basis(el: HTMLElement): number {
    const match = flex(el).match(/^0 0 (\d+)px$/);
    if (match === null) throw new Error(`not a fixed-basis pane: "${flex(el)}"`);
    return Number(match[1]);
  }

  /**
   * Pointer drag on a divider: pointerdown at startX, pointermove to endX,
   * pointerup. Mirrors the sidebar-handle drag pattern (jsdom has no
   * PointerEvent constructor; a MouseEvent with a pointer type reaches the
   * same listener).
   */
  function dragDivider(handle: HTMLElement, startX: number, endX: number): void {
    handle.dispatchEvent(new MouseEvent('pointerdown', { button: 0, clientX: startX, bubbles: true }));
    flushSync();
    document.dispatchEvent(new MouseEvent('pointermove', { clientX: endX, bubbles: true }));
    flushSync();
    document.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }));
    flushSync();
  }

  /** Mount the shell, then open `count` panes total through the store. */
  async function mountWithPanes(count: 2 | 3) {
    seed();
    mock()
      .respondWith('thread_load', (args) => {
        const id = (args as { threadId: string }).threadId;
        return {
          id,
          title: `Pane ${id}`,
          messages: [{ id: 'm1', role: 'user', content: 'question' }],
          lastModel: null,
        };
      })
      .respond('get_cwd', undefined);
    const instance = mount(ChatScreen, { target: target() });
    flushSync();
    for (let n = 2; n <= count; n++) {
      const result = await splitView.openInSplit(`t-pane-${n}`);
      expect(result.ok).toBe(true);
      flushSync();
    }
    // jsdom reports a 0 clientWidth (which the store ignores), so the tests
    // report a real strip width the way the shell does after mount.
    splitView.setAvailableWidth(1200);
    flushSync();
    return instance;
  }

  it('renders every pane with a fixed basis that fills the strip', async () => {
    const instance = await mountWithPanes(2);
    const [p0, p1] = panes();
    // No pane flexes into leftover space anymore: the store rebalanced the
    // pair so the panes plus the divider fill the reported strip exactly.
    expect(basis(p0) + basis(p1)).toBe(1200 - 6);
    expect(basis(p0)).toBeGreaterThanOrEqual(PANE_MIN_WIDTH);
    expect(basis(p1)).toBeGreaterThanOrEqual(PANE_MIN_WIDTH);

    unmount(instance);
  });

  it('transfers width between the two panes a divider separates', async () => {
    const instance = await mountWithPanes(2);
    const [left, right] = panes();
    const beforeLeft = basis(left);
    const beforeRight = basis(right);

    // Dragging the divider left by 40 narrows the pane on its LEFT by 40
    // and widens its right neighbour by the same 40 (total unchanged).
    dragDivider(dividers()[0], 500, 460);
    expect(flex(left)).toBe(`0 0 ${beforeLeft - 40}px`);
    expect(flex(right)).toBe(`0 0 ${beforeRight + 40}px`);

    unmount(instance);
  });

  it('clamps a divider drag at the minimum pane width on both sides', async () => {
    const instance = await mountWithPanes(2);
    const [left, right] = panes();

    // A huge negative delta must stop at the store's PANE_MIN_WIDTH floor,
    // never collapse a pane to zero or write a negative basis; the freed
    // width lands in the right neighbour.
    dragDivider(dividers()[0], 500, -1500);
    expect(flex(left)).toBe(`0 0 ${PANE_MIN_WIDTH}px`);
    expect(basis(right)).toBe(1200 - 6 - PANE_MIN_WIDTH);

    unmount(instance);
  });

  it('moves each three-pane divider between exactly its two neighbours', async () => {
    const instance = await mountWithPanes(3);
    // A wider strip lifts every pane off the floor so the drags can move.
    splitView.setAvailableWidth(1800);
    flushSync();
    const [p0, p1, p2] = panes();
    const [w0, w1, w2] = panes().map(basis);
    expect([w0, w1, w2].every((w) => w >= PANE_MIN_WIDTH)).toBe(true);

    // Divider 0 (between p0 and p1) trades width between p0 and p1 only.
    dragDivider(dividers()[0], 500, 560);
    expect(basis(p0)).toBe(w0 + 60);
    expect(basis(p1)).toBe(w1 - 60);
    expect(basis(p2)).toBe(w2);

    // Divider 1 (between p1 and p2) trades between p1 and p2 only.
    dragDivider(dividers()[1], 900, 840);
    expect(basis(p0)).toBe(w0 + 60);
    expect(basis(p1)).toBe(w1 - 120);
    expect(basis(p2)).toBe(w2 + 60);

    unmount(instance);
  });

  it('coalesces pointermoves into one width update per animation frame and persists on stop', async () => {
    const moveSpy = vi.spyOn(splitView, 'moveDivider');
    try {
      const instance = await mountWithPanes(2);
      // A controllable rAF, installed after mount so nothing else in the
      // shell queues into it: frames fire only when the test flushes them.
      const frames = new Map<number, FrameRequestCallback>();
      let nextFrameId = 0;
      vi.stubGlobal('requestAnimationFrame', vi.fn((cb: FrameRequestCallback) => {
        frames.set(++nextFrameId, cb);
        return nextFrameId;
      }));
      vi.stubGlobal('cancelAnimationFrame', vi.fn((id: number) => {
        frames.delete(id);
      }));
      const [left, right] = panes();
      const beforeLeft = basis(left);
      const beforeRight = basis(right);
      const leftId = splitView.panes[0].id;
      const handle = dividers()[0];

      handle.dispatchEvent(new MouseEvent('pointerdown', { button: 0, clientX: 500, bubbles: true }));
      flushSync();
      expect(splitView.resizing).toBe(true);

      // Three moves inside one frame: nothing applies synchronously.
      document.dispatchEvent(new MouseEvent('pointermove', { clientX: 505, bubbles: true }));
      document.dispatchEvent(new MouseEvent('pointermove', { clientX: 512, bubbles: true }));
      document.dispatchEvent(new MouseEvent('pointermove', { clientX: 508, bubbles: true }));
      flushSync();
      expect(moveSpy).not.toHaveBeenCalled();
      expect(basis(left)).toBe(beforeLeft);

      // The frame flushes exactly one store call carrying the summed +8.
      const callbacks = [...frames.values()];
      frames.clear();
      expect(callbacks).toHaveLength(1);
      callbacks.forEach((cb) => cb(0));
      flushSync();
      expect(moveSpy).toHaveBeenCalledTimes(1);
      expect(moveSpy).toHaveBeenCalledWith(leftId, 8);
      expect(basis(left)).toBe(beforeLeft + 8);
      expect(basis(right)).toBe(beforeRight - 8);
      // Widths are not persisted mid-drag: the live widths already carry the
      // frame's delta, the blob does not.
      const persistedMidDrag = JSON.parse(
        localStorage.getItem(SPLIT_VIEW_STORAGE_KEY) as string,
      ) as { widths: number[] };
      expect(splitView.widths.slice()).toEqual([beforeLeft + 8, beforeRight - 8]);
      expect(persistedMidDrag.widths).not.toEqual([beforeLeft + 8, beforeRight - 8]);

      // A move after the frame stays buffered; pointerup flushes it
      // synchronously so the final pointer position is never lost.
      document.dispatchEvent(new MouseEvent('pointermove', { clientX: 503, bubbles: true }));
      document.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }));
      flushSync();
      expect(basis(left)).toBe(beforeLeft + 8 - 5);
      expect(splitView.resizing).toBe(false);
      const persisted = JSON.parse(
        localStorage.getItem(SPLIT_VIEW_STORAGE_KEY) as string,
      ) as { widths: number[] };
      expect(persisted.widths).toEqual([beforeLeft + 3, beforeRight - 3]);
      // The pending frame was cancelled, not left dangling.
      expect(frames.size).toBe(0);

      unmount(instance);
    } finally {
      moveSpy.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('clears the resizing flag on pointercancel', async () => {
    const instance = await mountWithPanes(2);
    const handle = dividers()[0];
    handle.dispatchEvent(new MouseEvent('pointerdown', { button: 0, clientX: 500, bubbles: true }));
    flushSync();
    expect(splitView.resizing).toBe(true);
    document.dispatchEvent(new MouseEvent('pointercancel', { bubbles: true }));
    flushSync();
    expect(splitView.resizing).toBe(false);
    unmount(instance);
  });

  it('suspends the transcript re-anchor while a drag runs and re-anchors once at the end', async () => {
    const instance = await mountWithPanes(2);
    const box = conversationBox();
    box.setContent(400);
    const leftId = splitView.panes[0].id;

    splitView.beginDividerDrag();
    splitView.moveDivider(leftId, -50);
    flushSync();
    // The transcript "resizes" (the drag rewraps it): the pinned write is
    // suspended while the drag runs.
    MockResizeObserver.resizeAll();
    expect(box.top()).toBe(0);

    splitView.endDividerDrag();
    flushSync();
    // The drag-end re-anchor lands the pinned viewport on the newest content
    // exactly once (scrollTop = scrollHeight = 400).
    expect(box.top()).toBe(400);

    unmount(instance);
  });

  it('leaves no pane below the minimum width when a third pane opens over wide panes', async () => {
    const instance = await mountWithPanes(2);
    const result = await splitView.openInSplit('t-pane-3');
    expect(result.ok).toBe(true);
    flushSync();

    const widths = panes().map(basis);
    expect(widths).toHaveLength(3);
    // The old behaviour squeezed the new (flexing) pane below its minimum;
    // the rebalance gives it its floor and shrinks the others instead.
    expect(widths.every((w) => w >= PANE_MIN_WIDTH)).toBe(true);
    expect(widths.reduce((s, w) => s + w, 0)).toBe(1200 - 2 * 6);

    unmount(instance);
  });

  it('activates an inactive pane through the overlay above its disabled composer', async () => {
    const instance = await mountWithPanes(2);
    // openInSplit activated the new pane, so pane 0 is the inactive one.
    const inactive = panes()[0];
    expect(inactive.getAttribute('data-pane-active')).toBe('false');
    expect(
      (inactive.querySelector('[data-testid="composer-input"]') as HTMLTextAreaElement).disabled,
    ).toBe(true);
    // The active pane has no hit layer.
    expect(panes()[1].querySelector('[data-testid="pane-activate-overlay"]')).toBeNull();

    // A disabled textarea swallows pointer events in real browsers; the
    // overlay is the click target that must reach the activation handler.
    const overlay = inactive.querySelector(
      '[data-testid="pane-activate-overlay"]',
    ) as HTMLElement;
    expect(overlay).not.toBeNull();
    overlay.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    flushSync();

    expect(inactive.getAttribute('data-pane-active')).toBe('true');
    // The overlay is gone and the composer is live again.
    expect(inactive.querySelector('[data-testid="pane-activate-overlay"]')).toBeNull();
    expect(
      (inactive.querySelector('[data-testid="composer-input"]') as HTMLTextAreaElement).disabled,
    ).toBe(false);

    unmount(instance);
  });
});

describe('ChatScreen sidebar collapse', () => {
  afterEach(() => {
    // A collection opened by a test must never leak into the next one: the
    // store is a singleton and the layout persists across mounts.
    collections.close();
  });

  function sidebar(): Element | null {
    return document.body.querySelector('aside.sidebar');
  }

  function restoreButton(): HTMLButtonElement | null {
    return document.body.querySelector(
      '[data-testid="sidebar-restore"]',
    ) as HTMLButtonElement | null;
  }

  function collapseButton(): HTMLButtonElement {
    return document.body.querySelector(
      '[data-testid="sidebar-collapse"]',
    ) as HTMLButtonElement;
  }

  /** Mount the shell, then open `count` panes total through the store. */
  async function mountWithPanes(count: 1 | 2) {
    seed();
    mock()
      .respondWith('thread_load', (args) => {
        const id = (args as { threadId: string }).threadId;
        return {
          id,
          title: `Pane ${id}`,
          messages: [{ id: 'm1', role: 'user', content: 'question' }],
          lastModel: null,
        };
      })
      .respond('get_cwd', undefined);
    const instance = mount(ChatScreen, { target: target() });
    flushSync();
    for (let n = 2; n <= count; n++) {
      const result = await splitView.openInSplit(`t-pane-${n}`);
      expect(result.ok).toBe(true);
      flushSync();
    }
    return instance;
  }

  it('hides the sidebar on the collapse button and restores it from the pane topbar', async () => {
    const instance = await mountWithPanes(1);
    expect(sidebar()).not.toBeNull();
    expect(restoreButton()).toBeNull();

    collapseButton().click();
    flushSync();

    // The sidebar (and its resize handle) leave the DOM entirely; the pane
    // area inherits the freed width.
    expect(sidebar()).toBeNull();
    expect(document.body.querySelector('[data-testid="sidebar-resize-handle"]')).toBeNull();
    const restore = restoreButton();
    expect(restore).not.toBeNull();
    // The restore button sits inside the pane topbar's title group, in flow
    // before the title (the approved mockup fix, never position: fixed).
    const group = restore!.closest('.topbar-group');
    expect(group?.querySelector('[data-testid="thread-title"]')).not.toBeNull();
    expect(group?.firstElementChild).toBe(restore);

    // Restoring brings the sidebar back and removes the button.
    restore!.click();
    flushSync();
    expect(sidebar()).not.toBeNull();
    expect(restoreButton()).toBeNull();

    unmount(instance);
  });

  it('shows the restore button only in the leftmost pane', async () => {
    const instance = await mountWithPanes(2);
    collapseButton().click();
    flushSync();

    expect(sidebar()).toBeNull();
    const panes = [...document.body.querySelectorAll('[data-testid="chat-pane"]')];
    expect(panes.length).toBe(2);
    expect(panes[0].querySelector('[data-testid="sidebar-restore"]')).not.toBeNull();
    expect(panes[1].querySelector('[data-testid="sidebar-restore"]')).toBeNull();

    // With the sidebar visible again, no pane carries the button.
    restoreButton()!.click();
    flushSync();
    expect(document.body.querySelectorAll('[data-testid="sidebar-restore"]').length).toBe(0);

    unmount(instance);
  });

  it('keeps the title in flow after the restore button, never overlaid', async () => {
    const instance = await mountWithPanes(1);
    collapseButton().click();
    flushSync();

    const restore = restoreButton()!;
    const title = document.body.querySelector('[data-testid="thread-title"]') as HTMLElement;
    expect(title).not.toBeNull();
    // DOM order pins the flow position: the title follows the button inside
    // the same group, so the button pushes it right and cannot cover it.
    expect(
      restore.compareDocumentPosition(title) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    // Source-level guard: the restore button's rule introduces no fixed or
    // absolute positioning (jsdom applies no stylesheet, so read the source).
    const block = chatPaneSource.match(/\.pane-restore\s*\{([^}]*)\}/);
    expect(block).not.toBeNull();
    expect(block![1]).not.toMatch(/position:\s*(fixed|absolute)/);

    unmount(instance);
  });

  it('opens a collection as a pane inside the split view over the collapsed sidebar', async () => {
    const instance = await mountWithPanes(1);
    expect(sidebar()).not.toBeNull();
    collapseButton().click();
    flushSync();
    expect(sidebar()).toBeNull();

    // Open a collection over the collapsed sidebar (the store call is the
    // app-level entry; the rows that would click it are hidden). The
    // collection becomes a pane next to the chat pane; the sidebar stays
    // hidden (the collapse flag is still set) and the restore button sits
    // in the leftmost pane (the chat pane).
    mock()
      .respond('collection_load', {
        id: 'col-1',
        title: 'Reads',
        createdAt: 10,
        updatedAt: 20,
        messages: [
          {
            id: 'e1',
            forwardedAt: 30,
            sourceThreadId: 'thread-a',
            sourceThreadTitle: 'Chat A',
            provenance: 'agent',
            message: { id: 'm1', role: 'assistant', content: 'Forwarded answer', createdAt: 25 },
          },
        ],
      });
    const result = splitView.openCollection('col-1');
    expect(result.ok).toBe(true);
    flushSync();
    const collectionPane = document.body.querySelector(
      '[data-testid="collection-pane"]',
    ) as HTMLElement;
    expect(collectionPane).not.toBeNull();
    expect(sidebar()).toBeNull();
    // The chat pane is still rendered next to the collection pane.
    expect(document.body.querySelector('[data-testid="chat-pane"]')).not.toBeNull();
    expect(splitView.panes.map((p) => p.kind)).toEqual(['chat', 'collection']);

    // The leftmost pane (the chat pane) carries the sidebar restore button.
    const restore = restoreButton();
    expect(restore).not.toBeNull();
    expect(restore!.closest('.topbar-group')?.querySelector('[data-testid="thread-title"]')).not.toBeNull();
    restore!.click();
    flushSync();
    expect(sidebar()).not.toBeNull();

    // Closing the collection pane leaves the chat pane behind.
    (collectionPane.querySelector('[data-testid="pane-close"]') as HTMLButtonElement).click();
    flushSync();
    expect(document.body.querySelector('[data-testid="collection-pane"]')).toBeNull();
    expect(document.body.querySelector('[data-testid="chat-pane"]')).not.toBeNull();

    unmount(instance);
  });
});

describe('ChatScreen split view: cross-pane streaming integration', () => {
  afterEach(() => {
    // Store singletons outlive the test file: an open collection, a pane
    // left mounted by a failing assertion or a stale ownership claim must
    // never leak into the next test.
    collections.close();
    resetPaneOwnership();
  });

  function paneEls(): HTMLElement[] {
    return [...document.body.querySelectorAll('[data-testid="chat-pane"]')] as HTMLElement[];
  }

  function composer(pane: HTMLElement): HTMLTextAreaElement {
    return pane.querySelector('[data-testid="composer-input"]') as HTMLTextAreaElement;
  }

  function sendButton(pane: HTMLElement): HTMLButtonElement {
    return pane.querySelector('[data-testid="send-btn"]') as HTMLButtonElement;
  }

  function typeIn(pane: HTMLElement, text: string): void {
    const input = composer(pane);
    input.value = text;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
  }

  /** Activate a pane the way the user does: a pointerdown on the pane. */
  function activate(pane: HTMLElement): void {
    pane.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    flushSync();
  }

  function transcript(pane: HTMLElement): string {
    const box = pane.querySelector('[data-testid="conversation"]') as HTMLElement;
    return box.textContent ?? '';
  }

  function occurrences(haystack: string, needle: string): number {
    return haystack.split(needle).length - 1;
  }

  function savesFor(threadId: string): number {
    return mock().invocations.filter(
      (i) =>
        i.cmd === 'thread_save' &&
        (i.args as { thread: { id: string } }).thread.id === threadId,
    ).length;
  }

  function loadsFor(threadId: string): number {
    return mock().invocations.filter(
      (i) => i.cmd === 'thread_load' && (i.args as { threadId: string }).threadId === threadId,
    ).length;
  }

  function requestsFor(threadId: string): number {
    return mock().invocations.filter(
      (i) => i.cmd === 'send_request' && (i.args as { threadId: string }).threadId === threadId,
    ).length;
  }

  async function sendIn(pane: HTMLElement, text: string): Promise<void> {
    typeIn(pane, text);
    sendButton(pane).click();
    await vi.waitFor(() => {
      expect(pane.querySelector('[data-testid="generating-pill"]')).not.toBeNull();
    });
  }

  /**
   * Mount the shell and open two panes on two threads (the store leaves the
   * second pane active, exactly like a real split-view session after the
   * user opened a second chat from the context menu).
   */
  async function mountTwoPanes() {
    seed();
    mock()
      .respondWith('thread_load', (args) => {
        const id = (args as { threadId: string }).threadId;
        return {
          id,
          title: `Pane ${id}`,
          messages: [{ id: 'm1', role: 'user', content: 'question' }],
          lastModel: null,
        };
      })
      .respond('get_cwd', undefined)
      .respondWith('send_request', (args) => {
        // The ack carries the thread id back as the request id, so each
        // pane's frames are addressable without shared mutable state.
        const threadId = (args as { threadId: string }).threadId;
        return { requestId: `r-${threadId}` };
      })
      .respond('thread_save', { id: 't', title: 'x', createdAt: 0, updatedAt: 0, messageCount: 2 });
    const instance = mount(ChatScreen, { target: target() });
    flushSync();
    // The restored first pane is blank: thread A opens in it, thread B in a
    // new pane to its right (which the store then activates).
    await splitView.openInActivePane('thread-a');
    flushSync();
    const second = await splitView.openInSplit('thread-b');
    expect(second.ok).toBe(true);
    flushSync();
    expect(paneEls().length).toBe(2);
    expect(splitView.paneOfThread('thread-b')?.id).toBe(splitView.activePaneId);
    return instance;
  }

  it('streams two panes simultaneously with no cross-pane frame bleed', async () => {
    const instance = await mountTwoPanes();
    const [paneA, paneB] = paneEls();

    // Send in pane A (activate it first: the store left pane B active),
    // then switch the active pane to B and send there too.
    activate(paneA);
    await sendIn(paneA, 'question for A');
    activate(paneB);
    await sendIn(paneB, 'question for B');

    // Interleaved delta frames for both request ids.
    mock().emit('backend://delta', { requestId: 'r-thread-a', threadId: 'thread-a', text: 'alpha' });
    mock().emit('backend://delta', { requestId: 'r-thread-b', threadId: 'thread-b', text: 'beta' });
    mock().emit('backend://delta', { requestId: 'r-thread-a', threadId: 'thread-a', text: ' more A' });
    flushSync();

    expect(transcript(paneA)).toContain('alpha more A');
    expect(transcript(paneA)).not.toContain('beta');
    expect(transcript(paneB)).toContain('beta');
    expect(transcript(paneB)).not.toContain('alpha');

    // Exactly one request per thread: sending in the other pane never
    // started a second request on a thread that is already streaming.
    expect(requestsFor('thread-a')).toBe(1);
    expect(requestsFor('thread-b')).toBe(1);

    // Terminal frames land in their own panes only.
    mock().emit('backend://result', {
      requestId: 'r-thread-b',
      threadId: 'thread-b',
      content: 'answer B',
      model: 'glm-5.3-flash',
    });
    mock().emit('backend://result', {
      requestId: 'r-thread-a',
      threadId: 'thread-a',
      content: 'answer A',
      model: 'glm-5.3-flash',
    });
    await vi.waitFor(() => {
      expect(paneA.querySelector('[data-testid="generating-pill"]')).toBeNull();
      expect(paneB.querySelector('[data-testid="generating-pill"]')).toBeNull();
    });
    expect(transcript(paneA)).toContain('answer A');
    expect(transcript(paneA)).not.toContain('answer B');
    expect(transcript(paneB)).toContain('answer B');
    expect(transcript(paneB)).not.toContain('answer A');

    unmount(instance);
  });

  it('delivers a background frame for thread B to pane B only, exactly once', async () => {
    const instance = await mountTwoPanes();
    const paneA = paneEls()[0];

    await sendIn(paneEls()[1], 'ask B');
    const savesBefore = savesFor('thread-b');
    const loadsBefore = loadsFor('thread-b');

    // A `backend://message` (the frame that used to park-and-persist in
    // every listener) plus a delta, both for pane B's thread.
    mock().emit('backend://message', { threadId: 'thread-b', content: 'background B answer' });
    mock().emit('backend://delta', { requestId: 'r-thread-b', threadId: 'thread-b', text: ' delta B' });
    flushSync();

    // The content appears exactly once in the whole rendered screen (pane 2).
    const body = document.body.textContent ?? '';
    expect(occurrences(body, 'background B answer')).toBe(1);
    expect(occurrences(body, 'delta B')).toBe(1);

    // Pane 1 (thread A) shows none of it.
    expect(transcript(paneA)).not.toContain('background B answer');
    expect(transcript(paneA)).not.toContain('delta B');

    // Pane 1 does not park thread B's frames as a background turn for
    // thread A: its orphan counter (delta frames the ownership guard must
    // block from being stashed) stays at zero.
    const firstPane = splitView.panes[0];
    expect(firstPane?.kind === 'chat' ? firstPane.chat.orphanDeltaCount : -1).toBe(0);

    // Exactly one copy saved to the threads store: the owner's own save.
    // The non-owner's duplicate persist is fully asynchronous
    // (`persistBackgroundTurn` runs a `thread_load` + `thread_save` pair in
    // a detached promise), and a plain `vi.waitFor` stops at its first
    // passing check, which can beat the duplicate by a microtask. So: wait
    // for the legitimate owner save, then let a settle elapse before
    // asserting the count is still exactly one. A late duplicate save (or
    // its telltale fresh `thread_load` of thread-b) keeps failing here.
    await vi.waitFor(() => {
      expect(savesFor('thread-b')).toBeGreaterThanOrEqual(savesBefore + 1);
    });
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(savesFor('thread-b') - savesBefore).toBe(1);
    expect(loadsFor('thread-b')).toBe(loadsBefore);

    unmount(instance);
  });

  it('keeps the surviving pane streaming after its neighbour pane closes', async () => {
    const instance = await mountTwoPanes();
    const [paneA, paneB] = paneEls();

    activate(paneA);
    await sendIn(paneA, 'question A');
    activate(paneB);
    await sendIn(paneB, 'question B');

    // Close pane 2 mid-stream through its topbar button.
    const savesBAfterClose = savesFor('thread-b');
    (paneB.querySelector('[data-testid="pane-close"]') as HTMLButtonElement).click();
    flushSync();
    expect(paneEls().length).toBe(1);
    expect(paneEls()[0]).toBe(paneA);

    // Pane A keeps streaming and receives its own result.
    mock().emit('backend://delta', {
      requestId: 'r-thread-a',
      threadId: 'thread-a',
      text: ' still A',
    });
    flushSync();
    expect(transcript(paneA)).toContain(' still A');

    // Late frames for the closed pane's old request: no crash, and nothing
    // lands in the survivor's transcript.
    mock().emit('backend://delta', { requestId: 'r-thread-b', threadId: 'thread-b', text: 'ghost' });
    mock().emit('backend://result', {
      requestId: 'r-thread-b',
      threadId: 'thread-b',
      content: 'ghost answer',
    });
    flushSync();
    expect(transcript(paneA)).not.toContain('ghost');

    // The disposed pane persisted nothing after its teardown. Its save
    // would be dispatched asynchronously, so observe the count through a
    // wait: a late save from the disposed pane keeps failing here.
    await vi.waitFor(() => {
      expect(savesFor('thread-b')).toBe(savesBAfterClose);
    });

    mock().emit('backend://result', {
      requestId: 'r-thread-a',
      threadId: 'thread-a',
      content: 'final A',
      model: 'glm-5.3-flash',
    });
    await vi.waitFor(() => {
      expect(paneA.querySelector('[data-testid="generating-pill"]')).toBeNull();
    });
    expect(transcript(paneA)).toContain('final A');

    unmount(instance);
  });

  it('never opens the same thread in a second pane and never re-requests it', async () => {
    const instance = await mountTwoPanes();

    // Re-open thread A through the split entry point: the existing pane is
    // activated, no second pane appears and the thread is not reloaded.
    // The load snapshot is taken BEFORE the call: a duplicate `thread_load`
    // fired by `openInSplit` itself would otherwise be invisible.
    const loadsBefore = loadsFor('thread-a');
    const result = await splitView.openInSplit('thread-a');
    expect(result.ok).toBe(true);
    flushSync();
    expect(paneEls().length).toBe(2);
    expect(splitView.activePaneId).toBe(splitView.paneOfThread('thread-a')?.id);

    // Sending in the (now active) thread A pane goes out exactly once.
    // Invocations accumulate across the file, so assert the delta.
    const requestsBefore = requestsFor('thread-a');
    const activePane = paneEls().find((p) => p.getAttribute('data-pane-active') === 'true')!;
    expect(activePane).toBe(paneEls()[0]);
    await sendIn(activePane, 'ask A again');

    expect(requestsFor('thread-a') - requestsBefore).toBe(1);
    expect(loadsFor('thread-a')).toBe(loadsBefore);

    unmount(instance);
  });

  it('keeps the inactive pane composer disabled and its draft untouched', async () => {
    const instance = await mountTwoPanes();
    const [paneA, paneB] = paneEls();

    // The store left pane B active: pane A's composer is read-only.
    expect(composer(paneA).disabled).toBe(true);
    expect(composer(paneB).disabled).toBe(false);

    // Typing in the active pane touches only that pane's draft.
    activate(paneA);
    typeIn(paneA, 'draft lives in A');
    flushSync();
    expect(composer(paneA).value).toBe('draft lives in A');
    expect(composer(paneB).value).toBe('');
    expect(composer(paneB).disabled).toBe(true);

    // The read-only pane cannot send at all.
    const requestsBefore = mock().invocations.filter((i) => i.cmd === 'send_request').length;
    sendButton(paneB).click();
    flushSync();
    expect(mock().invocations.filter((i) => i.cmd === 'send_request').length).toBe(requestsBefore);

    unmount(instance);
  });
});

describe('ChatScreen split view: file panes', () => {
  afterEach(() => {
    collections.close();
    resetPaneOwnership();
  });

  function filePaneEls(): HTMLElement[] {
    return [...document.body.querySelectorAll('[data-testid="file-pane"]')] as HTMLElement[];
  }

  function chatPaneEls(): HTMLElement[] {
    return [...document.body.querySelectorAll('[data-testid="chat-pane"]')] as HTMLElement[];
  }

  function dividers(): HTMLElement[] {
    return [...document.body.querySelectorAll('[data-testid="pane-divider"]')] as HTMLElement[];
  }

  function basis(el: HTMLElement): number {
    const match = el.style.flex.match(/^0 0 (\d+)px$/);
    if (match === null) throw new Error(`not a fixed-basis pane: "${el.style.flex}"`);
    return Number(match[1]);
  }

  function dragDivider(handle: HTMLElement, startX: number, endX: number): void {
    handle.dispatchEvent(new MouseEvent('pointerdown', { button: 0, clientX: startX, bubbles: true }));
    flushSync();
    document.dispatchEvent(new MouseEvent('pointermove', { clientX: endX, bubbles: true }));
    flushSync();
    document.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }));
    flushSync();
  }

  /** Mount the shell with one chat pane and one file pane. */
  async function mountWithFilePane() {
    seed();
    mock()
      .respondWith('thread_load', (args) => {
        const id = (args as { threadId: string }).threadId;
        return {
          id,
          title: `Pane ${id}`,
          messages: [{ id: 'm1', role: 'user', content: 'question' }],
          lastModel: null,
        };
      })
      .respond('get_cwd', undefined)
      .respond('read_text_file', {
        kind: 'text',
        content: 'hello from the file',
        truncated: false,
        size: 20,
        mtime: null,
      });
    const instance = mount(ChatScreen, { target: target() });
    flushSync();
    const result = splitView.openFile('/tmp/work/notes.md');
    expect(result.ok).toBe(true);
    flushSync();
    splitView.setAvailableWidth(1200);
    flushSync();
    return instance;
  }

  it('renders one ChatPane and one FilePane for a mixed layout', async () => {
    const instance = await mountWithFilePane();
    expect(chatPaneEls()).toHaveLength(1);
    const files = filePaneEls();
    expect(files).toHaveLength(1);
    // The file pane is the real component: basename title, parent-dir chip,
    // and no composer (a file pane cannot send anything).
    const title = files[0].querySelector('[data-testid="file-pane-title"]');
    expect(title?.textContent).toBe('notes.md');
    expect(files[0].querySelector('[data-testid="file-pane-chip"]')?.textContent).toContain(
      '/tmp/work',
    );
    expect(files[0].querySelector('[data-testid="composer-input"]')).toBeNull();
    // There is exactly one divider between the two panes.
    expect(dividers()).toHaveLength(1);
    unmount(instance);
  });

  it('reads the file through read_text_file and renders the content', async () => {
    const instance = await mountWithFilePane();
    await vi.waitFor(() => {
      expect(document.body.querySelector('[data-testid="md-viewer"]')?.textContent).toContain(
        'hello from the file',
      );
    });
    const read = mock().invocations.filter((i) => i.cmd === 'read_text_file').pop();
    expect(read?.args).toEqual({ path: '/tmp/work/notes.md' });
    unmount(instance);
  });

  it('gives the file pane a fixed basis that fills the strip together with the chat pane', async () => {
    const instance = await mountWithFilePane();
    const file = filePaneEls()[0];
    const chat = chatPaneEls()[0];
    expect(basis(file)).toBeGreaterThanOrEqual(PANE_MIN_WIDTH);
    expect(basis(chat)).toBeGreaterThanOrEqual(PANE_MIN_WIDTH);
    expect(basis(file) + basis(chat)).toBe(1200 - 6);
    unmount(instance);
  });

  it('still transfers width across the divider between a chat and a file pane', async () => {
    const instance = await mountWithFilePane();
    const chat = chatPaneEls()[0];
    const file = filePaneEls()[0];
    const beforeChat = basis(chat);
    const beforeFile = basis(file);

    dragDivider(dividers()[0], 500, 440);
    expect(basis(chat)).toBe(beforeChat - 60);
    expect(basis(file)).toBe(beforeFile + 60);

    unmount(instance);
  });

  it('closes the file pane from its close button', async () => {
    const instance = await mountWithFilePane();
    expect(filePaneEls()).toHaveLength(1);
    const close = filePaneEls()[0].querySelector('[data-testid="pane-close"]') as HTMLButtonElement;
    expect(close).not.toBeNull();
    close.click();
    flushSync();
    expect(filePaneEls()).toHaveLength(0);
    expect(chatPaneEls()).toHaveLength(1);
    unmount(instance);
  });

  it('activates the file pane on a pointerdown', async () => {
    const instance = await mountWithFilePane();
    const files = filePaneEls();
    // The open activated the file pane; activate the chat pane first so the
    // pointerdown on the file pane is a real switch.
    splitView.setActivePane(splitView.panes[0].id);
    flushSync();
    expect(files[0].getAttribute('data-pane-active')).toBe('false');
    files[0].dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    flushSync();
    expect(files[0].getAttribute('data-pane-active')).toBe('true');
    expect(splitView.activePane?.kind).toBe('file');
    unmount(instance);
  });

  it('keeps the sidebar visible while a file pane is active', async () => {
    const instance = await mountWithFilePane();
    // The file pane is the active one (the open activated it).
    expect(splitView.activePane?.kind).toBe('file');
    // The sidebar and the whole pane strip stay rendered: a file pane holds
    // no chat, but the layout must not collapse.
    expect(document.body.querySelector('[data-testid="split-panes"]')).not.toBeNull();
    expect(document.body.querySelector('aside.sidebar')).not.toBeNull();
    unmount(instance);
  });

  it('shows the sidebar restore button in the leftmost file pane when the sidebar is collapsed', async () => {
    // A restored layout whose only saved pane is a file pane: the restore
    // keeps it as a single file pane (no chat pane is appended) and the
    // persisted flag keeps the sidebar hidden. Closing the chat pane to reach
    // this state is refused by the store now, so the layout comes from
    // persistence.
    seed();
    mock()
      .respond('get_cwd', undefined)
      .respond('read_text_file', {
        kind: 'text',
        content: 'hello from the file',
        truncated: false,
        size: 20,
        mtime: null,
      })
      .respondWith('approve_view_file', (raw) => (raw as { path: string }).path);
    localStorage.setItem(
      SPLIT_VIEW_STORAGE_KEY,
      JSON.stringify({
        version: 3,
        panes: [{ kind: 'file', path: '/tmp/work/notes.md' }],
        activeIndex: 0,
        widths: [900],
        sidebarCollapsed: true,
      }),
    );
    const container = document.createElement('div');
    document.body.innerHTML = '';
    document.body.appendChild(container);
    const instance = mount(ChatScreen, { target: container });
    flushSync();
    await vi.waitFor(() => expect(filePaneEls()).toHaveLength(1));
    expect(chatPaneEls()).toHaveLength(0);
    expect(document.body.querySelector('aside.sidebar')).toBeNull();

    // The restore button lives in the leftmost pane, whatever its kind, and
    // sits before the title in the same group.
    const restore = document.body.querySelector('[data-testid="sidebar-restore"]');
    expect(restore).not.toBeNull();
    const title = document.body.querySelector('[data-testid="file-pane-title"]') as HTMLElement;
    expect(restore!.compareDocumentPosition(title) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // The restore click asks the store to expand the sidebar again; the
    // shell renders it from a stand-in chat (no chat pane exists yet).
    expect(splitView.sidebarCollapsed).toBe(true);
    (restore as HTMLButtonElement).click();
    flushSync();
    expect(splitView.sidebarCollapsed).toBe(false);
    expect(document.body.querySelector('aside.sidebar')).not.toBeNull();
    unmount(instance);
  });
});
