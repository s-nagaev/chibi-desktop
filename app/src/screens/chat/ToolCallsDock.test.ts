import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { transport } from '../../transport';
import type { MockTransport } from '../../transport/mock';
import type { ToolEventEvent } from '../../transport/types';
import { DOCK_VISIBLE_ROWS } from './dockLayout';
import { DOCK_FADE_MS, DOCK_TICK_MS, dockClock } from './dockTimers.svelte';
import { DOCK_TTL_MS, ChatState } from './state.svelte';
import SubagentsDock from './SubagentsDock.svelte';
import ToolCallsDock from './ToolCallsDock.svelte';

// Same conventions as MessageBubble.test.ts and state.docks.test.ts: shared
// Svelte runtime, one target per test, unmount in afterEach, frames driven
// through the in-memory MockTransport.
const mock = () => transport as MockTransport;

beforeEach(() => {
  mock().reset();
});

let instances: ReturnType<typeof mount>[] = [];

/** Prototype stubs handed out by `protoGeometry`, undone after every test. */
let protoRestores: (() => void)[] = [];

afterEach(() => {
  for (const instance of instances) unmount(instance);
  instances = [];
  for (const restore of protoRestores) restore();
  protoRestores = [];
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function target(): HTMLElement {
  document.body.innerHTML = '';
  const div = document.createElement('div');
  document.body.appendChild(div);
  return div;
}

function mountDock(chat: ChatState): void {
  instances.push(mount(ToolCallsDock, { target: target(), props: { chat } }));
  flushSync();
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

function seededState(ready: { subagents?: boolean; toolEvents?: boolean } = { toolEvents: true }): ChatState {
  mock()
    .respond('get_connection_state', { state: 'connected', mock: true })
    .respond('get_ready_info', {
      protocolVersion: 1,
      commands: [],
      models: false,
      subagents: ready.subagents ?? false,
      toolEvents: ready.toolEvents ?? false,
    })
    .respond('get_app_settings', SEED_SETTINGS)
    .respond('thread_list', []);
  const state = new ChatState();
  state.newThread();
  return state;
}

/** Wire-faithful `tool_event` frame. */
function toolEvent(
  threadId: string,
  phase: 'start' | 'end',
  name: string,
  extra: Partial<ToolEventEvent> = {},
): ToolEventEvent {
  return { requestId: 'r-1', threadId, phase, name, ...extra };
}

/** A state with the tool-event gate armed and the clock driven by the test. */
async function armedState(): Promise<ChatState> {
  const state = seededState();
  state.attach();
  await vi.waitFor(() => expect(state.toolEventsEnabled).toBe(true));
  vi.useFakeTimers();
  // The clock is a module singleton: republish it on this test's timeline.
  dockClock.now = Date.now();
  return state;
}

function q(selector: string): HTMLElement | null {
  return document.body.querySelector(selector) as HTMLElement | null;
}

function rows(): HTMLElement[] {
  return [...document.body.querySelectorAll('[data-testid="tool-row"]')] as HTMLElement[];
}

/** `scrollHeight` / `clientHeight` / `scrollTop` stubs for the jsdom body. */
function geometry(
  scroller: HTMLElement,
  initialContent: number,
  initialTop = 0,
): { top(): number; grow(content: number): void; scrollTo(top: number): void } {
  let content = initialContent;
  let top = initialTop;
  Object.defineProperty(scroller, 'scrollHeight', { configurable: true, get: () => content });
  Object.defineProperty(scroller, 'clientHeight', { configurable: true, get: () => 194 });
  Object.defineProperty(scroller, 'scrollTop', {
    configurable: true,
    get: () => top,
    set: (value: number) => {
      top = value;
    },
  });
  return {
    top: () => top,
    grow: (next) => {
      content = next;
    },
    scrollTo: (next) => {
      top = next;
      scroller.dispatchEvent(new Event('scroll'));
      flushSync();
    },
  };
}

/**
 * The same metrics one level up, on the prototype: a body that mounts with
 * rows already in the store has no element to stub beforehand, so the stubs
 * must exist the moment the node is created. Restored in afterEach.
 */
function protoGeometry(content: number, viewport: number): { top(): number } {
  let top = 0;
  const proto = HTMLElement.prototype as unknown as Record<string, unknown>;
  const saved = new Map<string, PropertyDescriptor | undefined>();
  const define = (name: string, descriptor: PropertyDescriptor): void => {
    saved.set(name, Object.getOwnPropertyDescriptor(proto, name));
    Object.defineProperty(proto, name, { configurable: true, ...descriptor });
  };
  define('scrollHeight', { get: () => content });
  define('clientHeight', { get: () => viewport });
  define('scrollTop', {
    get: () => top,
    set: (value: number) => {
      top = value;
    },
  });
  protoRestores.push(() => {
    for (const [name, descriptor] of saved) {
      if (descriptor === undefined) delete proto[name];
      else Object.defineProperty(proto, name, descriptor);
    }
  });
  return { top: () => top };
}

describe('ToolCallsDock', () => {
  it('renders nothing at all while the dock is empty and opens on the first tool_event', async () => {
    const state = await armedState();
    mountDock(state);
    const threadId = state.threadId;

    // No head, no zero count, no body: the empty dock is not in the DOM.
    expect(q('[data-testid="tool-calls-dock"]')).toBeNull();
    expect(q('[data-testid="tool-calls-count"]')).toBeNull();
    expect(q('[data-testid="tool-calls-body"]')).toBeNull();

    mock().emit(
      'backend://tool_event',
      toolEvent(threadId, 'start', 'read_file', { toolCallId: 'c1', args: { file_path: '/tmp/a.txt' } }),
    );
    flushSync();

    expect(q('[data-testid="tool-calls-dock"]')).not.toBeNull();
    expect(q('.dock-title')?.textContent).toBe('Tool calls');
    expect(q('[data-testid="tool-calls-count"]')?.textContent?.trim()).toBe('1');
    expect(q('[data-testid="tool-calls-summary"]')?.textContent).toBe('read_file file_path: /tmp/a.txt');
    expect(q('[data-testid="tool-calls-dock"]')?.getAttribute('data-visible-rows')).toBe(
      String(DOCK_VISIBLE_ROWS),
    );
    expect(rows().length).toBe(1);
  });

  it('keeps the dock while the last row fades and removes it when the fade ends', async () => {
    const state = await armedState();
    mountDock(state);
    const threadId = state.threadId;

    mock().emit('backend://tool_event', toolEvent(threadId, 'start', 'read_file', { toolCallId: 'c1' }));
    mock().emit('backend://tool_event', toolEvent(threadId, 'end', 'read_file', { toolCallId: 'c1', ok: true }));
    flushSync();

    vi.advanceTimersByTime(DOCK_TTL_MS);
    flushSync();
    // The store dropped the row; the fading copy is all that is left and it
    // keeps the dock in the DOM until the fade is over.
    expect(state.dock.tools).toHaveLength(0);
    expect(q('[data-testid="tool-calls-dock"]')).not.toBeNull();
    expect(q('[data-testid="tool-row-vanish"]')).not.toBeNull();
    expect(q('[data-testid="tool-calls-count"]')?.textContent?.trim()).toBe('0');

    vi.advanceTimersByTime(DOCK_FADE_MS - 1);
    flushSync();
    expect(q('[data-testid="tool-calls-dock"]')).not.toBeNull();

    vi.advanceTimersByTime(1);
    flushSync();
    expect(q('[data-testid="tool-calls-dock"]')).toBeNull();
    expect(q('[data-testid="tool-calls-body"]')).toBeNull();
    expect(rows().length).toBe(0);
  });

  it('keeps every row of an unlimited dock and caps only the viewport at DOCK_VISIBLE_ROWS', async () => {
    const state = await armedState();
    mountDock(state);
    const threadId = state.threadId;

    const total = DOCK_VISIBLE_ROWS + 2;
    for (let i = 0; i < total; i++) {
      mock().emit('backend://tool_event', toolEvent(threadId, 'start', `tool${i}`, { toolCallId: `c${i}` }));
    }
    flushSync();

    // The store is never capped and nothing is sliced out of the DOM: the
    // older rows stay in the body for the reader to scroll up to.
    expect(state.dock.tools).toHaveLength(total);
    expect(q('[data-testid="tool-calls-count"]')?.textContent?.trim()).toBe(String(total));
    const rendered = rows();
    expect(rendered.map((row) => row.getAttribute('data-tool-id'))).toEqual(
      Array.from({ length: total }, (_, i) => `c${i}`),
    );
    expect(q('[data-testid="tool-calls-dock"]')?.getAttribute('data-visible-rows')).toBe(
      String(DOCK_VISIBLE_ROWS),
    );

    // The head summary counts every row, not only the visible ones.
    for (let i = 0; i < total; i++) {
      mock().emit('backend://tool_event', toolEvent(threadId, 'end', `tool${i}`, { toolCallId: `c${i}`, ok: true }));
    }
    flushSync();
    expect(q('[data-testid="tool-calls-count"]')?.textContent?.trim()).toBe(String(total));
    expect(q('[data-testid="tool-calls-summary"]')?.textContent?.trim()).toBe(`${total} finished`);
  });

  it('lands the body on the newest row when the dock opens with more rows than fit', async () => {
    const state = await armedState();
    const threadId = state.threadId;
    const total = DOCK_VISIBLE_ROWS + 2;
    for (let i = 0; i < total; i++) {
      mock().emit('backend://tool_event', toolEvent(threadId, 'start', `tool${i}`, { toolCallId: `c${i}` }));
    }
    flushSync();

    // jsdom applies no CSS, so the metrics exist before the body mounts.
    const box = protoGeometry(600, 194);
    mountDock(state);

    expect(rows().length).toBe(total);
    expect(box.top()).toBe(600);
  });

  it('renders one row per dock row in arrival order with its name, args, time, duration and pill', async () => {
    const state = await armedState();
    mountDock(state);
    const threadId = state.threadId;

    mock().emit(
      'backend://tool_event',
      toolEvent(threadId, 'start', 'read_file', { toolCallId: 'c1', args: { file_path: '/tmp/a.txt' } }),
    );
    mock().emit(
      'backend://tool_event',
      toolEvent(threadId, 'start', 'bash', { toolCallId: 'c2', args: { command: 'ls' } }),
    );
    flushSync();

    expect(state.dock.tools.map((row) => row.id)).toEqual(['c1', 'c2']);
    let rendered = rows();
    expect(rendered.length).toBe(2);
    expect(rendered[0].getAttribute('data-tool-id')).toBe('c1');
    expect(rendered[0].getAttribute('data-state')).toBe('running');
    expect(rendered[0].querySelector('.tool-name')?.textContent).toBe('read_file');
    expect(rendered[0].querySelector('.tool-args')?.textContent).toBe('file_path: /tmp/a.txt');
    expect(rendered[0].querySelector('.t-time')?.textContent).toMatch(/^\d{2}:\d{2}:\d{2}$/);
    expect(rendered[0].querySelector('.t-dur')?.textContent).toMatch(/^\d+:\d{2}$/);
    expect(rendered[0].querySelector('.dot')?.classList.contains('dot-run')).toBe(true);
    const runningPill = rendered[0].querySelector('[data-role="pill"]');
    expect(runningPill?.textContent?.trim()).toBe('running');
    expect(runningPill?.classList.contains('running')).toBe(true);
    expect(runningPill?.querySelector('.spinner')).not.toBeNull();
    expect(rendered[1].querySelector('.tool-name')?.textContent).toBe('bash');

    // The terminal frames flip the pills: done loses the spinner, error keeps
    // its failure reason in the hover text.
    mock().emit('backend://tool_event', toolEvent(threadId, 'end', 'read_file', { toolCallId: 'c1', ok: true }));
    mock().emit(
      'backend://tool_event',
      toolEvent(threadId, 'end', 'bash', {
        toolCallId: 'c2',
        ok: false,
        resultPreview: 'permission denied',
      }),
    );
    flushSync();

    rendered = rows();
    const donePill = rendered[0].querySelector('[data-role="pill"]');
    expect(donePill?.textContent?.trim()).toBe('done');
    expect(donePill?.classList.contains('done')).toBe(true);
    expect(donePill?.querySelector('.spinner')).toBeNull();
    expect(rendered[0].querySelector('.dot')?.classList.contains('dot-ok')).toBe(true);
    const errorPill = rendered[1].querySelector('[data-role="pill"]');
    expect(errorPill?.textContent?.trim()).toBe('error');
    expect(errorPill?.classList.contains('error')).toBe(true);
    expect(errorPill?.getAttribute('title')).toBe('permission denied');
    expect(rendered[1].querySelector('.dot')?.classList.contains('dot-err')).toBe(true);
  });

  it('summarizes the newest running row, then the finished count, and tracks the row count', async () => {
    const state = await armedState();
    mountDock(state);
    const threadId = state.threadId;

    mock().emit(
      'backend://tool_event',
      toolEvent(threadId, 'start', 'read_file', { toolCallId: 'c1', args: { file_path: '/tmp/a.txt' } }),
    );
    flushSync();

    expect(q('[data-testid="tool-calls-count"]')?.textContent?.trim()).toBe('1');
    const summary = q('[data-testid="tool-calls-summary"]');
    expect(summary?.textContent).toBe('read_file file_path: /tmp/a.txt');
    expect(summary?.querySelector('b')?.textContent).toBe('read_file');

    mock().emit('backend://tool_event', toolEvent(threadId, 'end', 'read_file', { toolCallId: 'c1', ok: true }));
    flushSync();
    expect(q('[data-testid="tool-calls-summary"]')?.textContent?.trim()).toBe('1 finished');

    // A newer running row takes the summary back, and the count follows.
    mock().emit(
      'backend://tool_event',
      toolEvent(threadId, 'start', 'bash', { toolCallId: 'c2', args: { command: 'ls' } }),
    );
    flushSync();
    expect(q('[data-testid="tool-calls-summary"]')?.textContent).toBe('bash command: ls');
    expect(q('[data-testid="tool-calls-count"]')?.textContent?.trim()).toBe('2');
  });

  it('counts down from 5:00 on a terminal row and ticks the remaining time', async () => {
    const state = await armedState();
    mountDock(state);
    const threadId = state.threadId;

    mock().emit('backend://tool_event', toolEvent(threadId, 'start', 'read_file', { toolCallId: 'c1' }));
    flushSync();
    // One tick publishes the clock the countdown reads from.
    vi.advanceTimersByTime(DOCK_TICK_MS);
    flushSync();
    mock().emit('backend://tool_event', toolEvent(threadId, 'end', 'read_file', { toolCallId: 'c1', ok: true }));
    flushSync();

    const ended = state.dock.tools[0];
    expect(ended.expiresAt).toBe((ended.endedAt ?? 0) + DOCK_TTL_MS);
    expect(q('[data-role="exp"]')?.textContent).toBe('disappears in 5:00');

    vi.advanceTimersByTime(60_000);
    flushSync();
    expect(q('[data-role="exp"]')?.textContent).toBe('disappears in 4:00');
  });

  it('ticks the elapsed time of a running row', async () => {
    const state = await armedState();
    mountDock(state);
    const threadId = state.threadId;

    mock().emit('backend://tool_event', toolEvent(threadId, 'start', 'read_file', { toolCallId: 'c1' }));
    flushSync();
    expect(q('.t-dur')?.textContent).toBe('0:00');

    vi.advanceTimersByTime(3000);
    flushSync();
    expect(q('.t-dur')?.textContent).toBe('0:03');
  });

  it('collapses through the head button and keeps the rows in the DOM', async () => {
    const state = await armedState();
    mountDock(state);
    const threadId = state.threadId;
    mock().emit('backend://tool_event', toolEvent(threadId, 'start', 'read_file', { toolCallId: 'c1' }));
    flushSync();

    const dock = q('[data-testid="tool-calls-dock"]')!;
    const head = q('[data-testid="tool-calls-head"]')!;
    expect(dock.classList.contains('collapsed')).toBe(false);
    expect(head.getAttribute('aria-expanded')).toBe('true');

    head.click();
    flushSync();
    expect(dock.classList.contains('collapsed')).toBe(true);
    expect(head.getAttribute('aria-expanded')).toBe('false');
    // The body is hidden with CSS, not by unmounting the rows.
    expect(rows().length).toBe(1);

    head.click();
    flushSync();
    expect(dock.classList.contains('collapsed')).toBe(false);
    expect(head.getAttribute('aria-expanded')).toBe('true');
    expect(rows().length).toBe(1);
  });

  it('drops the row from the store at its expiry and fades the detached node out', async () => {
    const state = await armedState();
    mountDock(state);
    const threadId = state.threadId;

    mock().emit('backend://tool_event', toolEvent(threadId, 'start', 'read_file', { toolCallId: 'c1' }));
    mock().emit('backend://tool_event', toolEvent(threadId, 'end', 'read_file', { toolCallId: 'c1', ok: true }));
    flushSync();
    expect(state.dock.tools).toHaveLength(1);

    // One tick before the countdown runs out: nothing has happened yet.
    vi.advanceTimersByTime(DOCK_TTL_MS - DOCK_TICK_MS);
    flushSync();
    expect(state.dock.tools).toHaveLength(1);
    expect(q('[data-testid="tool-row-vanish"]')).toBeNull();

    // The expiry tick empties the store and starts the fade in the same tick.
    vi.advanceTimersByTime(DOCK_TICK_MS);
    flushSync();
    expect(state.dock.tools).toHaveLength(0);
    const fading = q('[data-testid="tool-row-vanish"]');
    expect(fading).not.toBeNull();
    expect(fading?.querySelector('[data-testid="tool-row"]')).not.toBeNull();

    // Halfway through the fade the node is still there.
    vi.advanceTimersByTime(DOCK_FADE_MS - 1);
    flushSync();
    expect(q('[data-testid="tool-row-vanish"]')).not.toBeNull();

    vi.advanceTimersByTime(1);
    flushSync();
    expect(q('[data-testid="tool-row-vanish"]')).toBeNull();
    expect(rows().length).toBe(0);
  });

  it('keeps a fading row exactly DOCK_FADE_MS when another row arrives during the fade', async () => {
    const state = await armedState();
    mountDock(state);
    const threadId = state.threadId;

    mock().emit('backend://tool_event', toolEvent(threadId, 'start', 'read_file', { toolCallId: 'c1' }));
    mock().emit('backend://tool_event', toolEvent(threadId, 'end', 'read_file', { toolCallId: 'c1', ok: true }));
    mock().emit('backend://tool_event', toolEvent(threadId, 'start', 'bash', { toolCallId: 'c2' }));
    flushSync();

    vi.advanceTimersByTime(DOCK_TTL_MS);
    flushSync();
    const fading = q('[data-testid="tool-row-vanish"]');
    expect(fading?.querySelector('[data-tool-id="c1"]')).not.toBeNull();

    // A new row spawned while the fade plays must not cut or rebuild it.
    vi.advanceTimersByTime(200);
    mock().emit('backend://tool_event', toolEvent(threadId, 'start', 'grep', { toolCallId: 'c3' }));
    flushSync();
    const afterSpawn = q('[data-testid="tool-row-vanish"]');
    expect(afterSpawn).toBe(fading);
    expect(afterSpawn?.querySelector('[data-tool-id="c1"]')).not.toBeNull();

    // The fade ends on its own schedule: 450 ms after the expiry.
    vi.advanceTimersByTime(DOCK_FADE_MS - 200 - 1);
    flushSync();
    expect(q('[data-testid="tool-row-vanish"]')).not.toBeNull();
    vi.advanceTimersByTime(1);
    flushSync();
    expect(q('[data-testid="tool-row-vanish"]')).toBeNull();
  });

  it('follows a new row only while the reader is at the bottom of the dock body', async () => {
    const state = await armedState();
    mountDock(state);
    const threadId = state.threadId;
    // The body only exists once the dock has something to show.
    mock().emit('backend://tool_event', toolEvent(threadId, 'start', 'read_file', { toolCallId: 'c0' }));
    flushSync();
    const box = geometry(q('[data-testid="tool-calls-body"]')!, 300);

    // The reader sits at the bottom: a new row lands the body on it.
    box.scrollTo(106);
    box.grow(350);
    mock().emit('backend://tool_event', toolEvent(threadId, 'start', 'read_file', { toolCallId: 'c1' }));
    flushSync();
    expect(box.top()).toBe(350);

    // The reader scrolls up: a new row leaves the reading position alone.
    box.scrollTo(0);
    box.grow(520);
    mock().emit('backend://tool_event', toolEvent(threadId, 'start', 'bash', { toolCallId: 'c2' }));
    flushSync();
    expect(box.top()).toBe(0);

    // Back at the bottom the follow re-arms.
    box.scrollTo(326);
    box.grow(600);
    mock().emit('backend://tool_event', toolEvent(threadId, 'start', 'grep', { toolCallId: 'c3' }));
    flushSync();
    expect(box.top()).toBe(600);
  });

  it('arms one interval for both docks and expires each chat once per tick', async () => {
    const state = await armedState();
    const setSpy = vi.spyOn(globalThis, 'setInterval');
    const clearSpy = vi.spyOn(globalThis, 'clearInterval');
    const expireSpy = vi.spyOn(state, 'expireDockRows');

    instances.push(mount(ToolCallsDock, { target: target(), props: { chat: state } }));
    const subsTarget = document.body.appendChild(document.createElement('div'));
    instances.push(mount(SubagentsDock, { target: subsTarget, props: { chat: state } }));
    flushSync();
    // Empty docks run no timers at all.
    expect(setSpy).toHaveBeenCalledTimes(0);

    const threadId = state.threadId;
    mock().emit('backend://tool_event', toolEvent(threadId, 'start', 'read_file', { toolCallId: 'c1' }));
    mock().emit('backend://tool_event', toolEvent(threadId, 'start', 'bash', { toolCallId: 'c2' }));
    flushSync();
    expect(setSpy).toHaveBeenCalledTimes(1);

    // Rows in both docks share the single interval the first consumer armed.
    mock().emit('backend://agent_event', {
      requestId: 'r-1',
      threadId,
      event: 'started',
      active: 1,
      name: 'explore',
      id: 'sa1',
    });
    flushSync();
    expect(setSpy).toHaveBeenCalledTimes(1);

    expireSpy.mockClear();
    vi.advanceTimersByTime(DOCK_TICK_MS);
    flushSync();
    // One call per retained chat, not one per row.
    expect(expireSpy).toHaveBeenCalledTimes(1);
    expect(expireSpy).toHaveBeenCalledWith(expect.any(Number));

    instances.forEach((instance) => unmount(instance));
    instances = [];
    expect(clearSpy).toHaveBeenCalledTimes(1);
  });
});
