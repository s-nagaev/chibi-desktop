import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { transport } from '../../transport';
import type { MockTransport } from '../../transport/mock';
import type { AgentEventEvent, StoredDock, ToolEventEvent } from '../../transport/types';
import { fromStoredDock } from './state.dockPersist';
import { DOCK_VISIBLE_ROWS } from './dockLayout';
import { DOCK_FADE_MS, DOCK_TICK_MS, dockClock } from './dockTimers.svelte';
import { DOCK_TTL_MS, ChatState } from './state.svelte';
import SubagentsDock from './SubagentsDock.svelte';
import ToolCallsDock from './ToolCallsDock.svelte';

// Same conventions as ToolCallsDock.test.ts and state.docks.test.ts: shared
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
  instances.push(mount(SubagentsDock, { target: target(), props: { chat } }));
  flushSync();
}

/** Both docks of one chat, the way ChatPane mounts them. */
function mountBoth(chat: ChatState): void {
  document.body.innerHTML = '';
  const toolsHost = document.body.appendChild(document.createElement('div'));
  const subsHost = document.body.appendChild(document.createElement('div'));
  instances.push(mount(ToolCallsDock, { target: toolsHost, props: { chat } }));
  instances.push(mount(SubagentsDock, { target: subsHost, props: { chat } }));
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

function seededState(ready: { subagents?: boolean; toolEvents?: boolean } = { subagents: true, toolEvents: true }): ChatState {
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

/** Wire-faithful `agent_event` frame. */
function agentEvent(
  threadId: string,
  event: 'started' | 'finished',
  extra: Partial<AgentEventEvent> = {},
): AgentEventEvent {
  return { requestId: 'r-1', threadId, event, active: 1, ...extra };
}

/** A state with both gates armed and the clock driven by the test. */
async function armedState(): Promise<ChatState> {
  const state = seededState();
  state.attach();
  await vi.waitFor(() => expect(state.subagentsEnabled && state.toolEventsEnabled).toBe(true));
  vi.useFakeTimers();
  // The clock is a module singleton: republish it on this test's timeline.
  dockClock.now = Date.now();
  return state;
}

/** A thread_load answer for one thread id. */
function respondLoad(id: string): void {
  mock()
    .respond('thread_load', { id, title: id, createdAt: 0, messages: [], lastModel: null })
    .respond('get_cwd', undefined);
}

function q(selector: string): HTMLElement | null {
  return document.body.querySelector(selector) as HTMLElement | null;
}

function subRows(): HTMLElement[] {
  return [...document.body.querySelectorAll('[data-testid="subagent-row-group"] [data-testid="subagent-row"]')] as HTMLElement[];
}

function pillText(row: HTMLElement | null): string {
  return row?.querySelector('[data-role="pill"]')?.textContent?.trim() ?? '';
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

describe('SubagentsDock', () => {
  it('renders a started subagent row with its tag, model, timer, pill and the head counts', async () => {
    const state = await armedState();
    mountDock(state);
    const threadId = state.threadId;

    mock().emit('backend://agent_event', agentEvent(threadId, 'started', { name: 'glm-5.3-flash', id: 'abcd1234' }));
    flushSync();

    const row = subRows()[0];
    expect(subRows().length).toBe(1);
    expect(row?.getAttribute('data-state')).toBe('running');
    expect(row?.querySelector('.sub-name')?.textContent).toBe('glm-5.3-flash');
    expect(row?.querySelector('.sub-id')?.textContent).toBe(`#${state.dock.subs[0].tag}`);
    expect(row?.querySelector('.sub-id')?.textContent).toBe('#sa-abcd');
    expect(row?.querySelector('.sub-model')?.textContent).toBe('glm-5.3-flash');
    expect(row?.querySelector('.sub-time')?.textContent).toBe('0:00');
    expect(row?.querySelector('.dot')?.classList.contains('dot-run')).toBe(true);
    const pill = row?.querySelector('[data-role="pill"]');
    expect(pill?.textContent?.trim()).toBe('running');
    expect(pill?.classList.contains('running')).toBe(true);
    expect(pill?.querySelector('.spinner')).not.toBeNull();

    expect(q('[data-testid="subagents-count"]')?.textContent?.trim()).toBe('1');
    expect(q('[data-testid="subagents-summary"]')?.textContent).toBe('1 running \u00b7 0 done \u00b7 0 err');
  });

  it('shows the parsed delegation task line on a row bound to a parked delegate_task call', async () => {
    const state = await armedState();
    mountDock(state);
    const threadId = state.threadId;

    mock().emit(
      'backend://tool_event',
      toolEvent(threadId, 'start', 'delegate_task', {
        toolCallId: 'd1',
        subagentName: 'explorer',
        args: {
          provider_and_model: 'Minimax/MiniMax-M2.7',
          prompt: 'Map the dock store\nwith a second line',
        },
      }),
    );
    mock().emit('backend://agent_event', agentEvent(threadId, 'started', { name: 'MiniMax-M2.7', id: 'sa1' }));
    flushSync();

    const row = subRows()[0];
    expect(row?.querySelector('.sub-name')?.textContent).toBe('explorer');
    expect(row?.querySelector('.sub-model')?.textContent).toBe('MiniMax-M2.7');
    expect(row?.querySelector('.sub-task')?.textContent).toBe('Map the dock store');
  });

  it('nests the subagent tool calls under their own row and never in the tools dock', async () => {
    const state = await armedState();
    mountDock(state);
    const threadId = state.threadId;

    mock().emit('backend://agent_event', agentEvent(threadId, 'started', { name: 'explore', id: 'sa1' }));
    mock().emit(
      'backend://tool_event',
      toolEvent(threadId, 'start', 'grep', { toolCallId: 'n1', subagentId: 'sa1', args: { pattern: 'dock' } }),
    );
    mock().emit(
      'backend://tool_event',
      toolEvent(threadId, 'start', 'read_file', { toolCallId: 'n2', subagentId: 'sa1', args: { file_path: 'a.ts' } }),
    );
    flushSync();

    // The store keeps subagent-internal calls out of the main tool rows.
    expect(state.dock.tools).toHaveLength(0);
    expect(state.dock.subs[0].calls.map((call) => call.id)).toEqual(['n1', 'n2']);

    const nested = q('[data-testid="subagent-calls"]');
    expect(nested).not.toBeNull();
    const nestedRows = [...(nested?.querySelectorAll('[data-testid="tool-row"]') ?? [])] as HTMLElement[];
    expect(nestedRows.length).toBe(2);
    expect(nestedRows[0].getAttribute('data-nested')).toBe('true');
    expect(nestedRows[0].querySelector('.tool-name')?.textContent).toBe('grep');
    expect(nestedRows[0].querySelector('.tool-args')?.textContent).toBe('pattern: dock');
    // A nested call has no countdown of its own: it leaves with its parent.
    expect(nested?.querySelector('[data-role="exp"]')).toBeNull();
  });

  it('flips the row to done with its countdown when the finished frame lands', async () => {
    const state = await armedState();
    mountDock(state);
    const threadId = state.threadId;

    mock().emit('backend://agent_event', agentEvent(threadId, 'started', { name: 'explore', id: 'sa1' }));
    flushSync();
    vi.advanceTimersByTime(DOCK_TICK_MS);
    flushSync();
    mock().emit('backend://agent_event', agentEvent(threadId, 'finished', { name: 'explore', id: 'sa1' }));
    flushSync();

    const row = subRows()[0];
    expect(pillText(row)).toBe('done');
    expect(row?.querySelector('[data-role="pill"]')?.classList.contains('done')).toBe(true);
    expect(row?.querySelector('[data-role="pill"]')?.querySelector('.spinner')).toBeNull();
    expect(row?.querySelector('.dot')?.classList.contains('dot-ok')).toBe(true);
    expect(row?.querySelector('[data-role="exp"]')?.textContent).toBe('disappears in 5:00');
    expect(q('[data-testid="subagents-summary"]')?.textContent).toBe('0 running \u00b7 1 done \u00b7 0 err');
  });

  it('marks a failed delegation as error with the failure reason as its task line', async () => {
    const state = await armedState();
    mountDock(state);
    const threadId = state.threadId;

    mock().emit(
      'backend://tool_event',
      toolEvent(threadId, 'start', 'delegate_task', {
        toolCallId: 'd1',
        args: { provider_and_model: 'Minimax/MiniMax-M2.7', prompt: 'probe the store' },
      }),
    );
    mock().emit('backend://agent_event', agentEvent(threadId, 'started', { name: 'MiniMax-M2.7', id: 'sa1' }));
    flushSync();
    mock().emit(
      'backend://tool_event',
      toolEvent(threadId, 'end', 'delegate_task', {
        toolCallId: 'd1',
        ok: false,
        resultPreview: 'provider rejected the request',
      }),
    );
    flushSync();

    const row = subRows()[0];
    expect(pillText(row)).toBe('error');
    expect(row?.querySelector('[data-role="pill"]')?.classList.contains('error')).toBe(true);
    expect(row?.querySelector('[data-role="pill"]')?.getAttribute('title')).toBe('provider rejected the request');
    expect(row?.querySelector('.sub-task')?.textContent).toBe('provider rejected the request');
    expect(row?.querySelector('.dot')?.classList.contains('dot-err')).toBe(true);
    expect(q('[data-testid="subagents-summary"]')?.textContent).toBe('0 running \u00b7 0 done \u00b7 1 err');
  });

  it('renders a restored stale row with its frozen elapsed time and a live countdown', async () => {
    const state = seededState();
    state.attach();
    await vi.waitFor(() => expect(state.subagentsEnabled && state.toolEventsEnabled).toBe(true));
    const now = Date.now();
    const stored: StoredDock = {
      tools: [],
      subs: [
        {
          id: 'abcdef01',
          tag: 'sa-abcd',
          requestId: 'req-dead',
          name: 'explorer',
          model: 'glm-5.3-flash',
          task: 'Map the dock store',
          state: 'running',
          startedAt: now - 30_000,
          calls: [],
        },
      ],
    };
    const hydrated = fromStoredDock(stored, { now, snapshotAt: now - 10_000, liveRequestIds: new Set() });
    expect(hydrated).not.toBeNull();
    state.docks[state.threadId] = hydrated!;
    dockClock.now = now;
    mountDock(state);

    const row = subRows()[0];
    expect(row?.getAttribute('data-state')).toBe('stale');
    const pill = row?.querySelector('[data-role="pill"]');
    expect(pill?.textContent?.trim()).toBe('stale');
    // A stale row has no accent and no lying spinner.
    expect(pill?.classList.contains('running')).toBe(false);
    expect(pill?.classList.contains('done')).toBe(false);
    expect(pill?.classList.contains('error')).toBe(false);
    expect(pill?.querySelector('.spinner')).toBeNull();
    expect(row?.querySelector('.dot')?.classList.contains('dot-warn')).toBe(true);
    // The frozen elapsed is endedAt - startedAt (the snapshot moment).
    expect(row?.querySelector('.sub-time')?.textContent).toBe('0:20');
    expect(row?.querySelector('[data-role="exp"]')?.textContent).toBe('disappears in 4:50');
    // The summary counts stale rows apart, only when one exists.
    expect(q('[data-testid="subagents-summary"]')?.textContent).toBe('0 running \u00b7 0 done \u00b7 0 err \u00b7 1 stale');
  });

  it('removes the group and its nested calls together and holds the fade for DOCK_FADE_MS', async () => {
    const state = await armedState();
    mountDock(state);
    const threadId = state.threadId;

    mock().emit('backend://agent_event', agentEvent(threadId, 'started', { name: 'explore', id: 'sa1' }));
    mock().emit(
      'backend://tool_event',
      toolEvent(threadId, 'start', 'grep', { toolCallId: 'n1', subagentId: 'sa1', args: { pattern: 'dock' } }),
    );
    mock().emit('backend://agent_event', agentEvent(threadId, 'finished', { name: 'explore', id: 'sa1' }));
    flushSync();
    expect(state.dock.subs).toHaveLength(1);

    // One tick before the countdown runs out nothing has happened yet.
    vi.advanceTimersByTime(DOCK_TTL_MS - DOCK_TICK_MS);
    flushSync();
    expect(state.dock.subs).toHaveLength(1);
    expect(q('[data-testid="subagent-row-vanish"]')).toBeNull();

    // The expiry tick empties the dock and starts the fade in the same tick.
    vi.advanceTimersByTime(DOCK_TICK_MS);
    flushSync();
    expect(state.dock.subs).toHaveLength(0);
    const fading = q('[data-testid="subagent-row-vanish"]');
    expect(fading).not.toBeNull();
    expect(fading?.querySelector('[data-testid="subagent-row"]')).not.toBeNull();
    expect(fading?.querySelector('[data-testid="subagent-calls"] [data-testid="tool-row"]')).not.toBeNull();
    expect(fading?.getAttribute('data-sub-id')).toBe('sa1');

    vi.advanceTimersByTime(DOCK_FADE_MS - 1);
    flushSync();
    expect(q('[data-testid="subagent-row-vanish"]')).not.toBeNull();

    vi.advanceTimersByTime(1);
    flushSync();
    expect(q('[data-testid="subagent-row-vanish"]')).toBeNull();
    expect(q('[data-testid="subagent-row"]')).toBeNull();
    expect(q('[data-testid="subagent-calls"]')).toBeNull();
  });

  it('keeps a fading group exactly DOCK_FADE_MS when a new subagent starts during the fade', async () => {
    const state = await armedState();
    mountDock(state);
    const threadId = state.threadId;

    mock().emit('backend://agent_event', agentEvent(threadId, 'started', { name: 'explore', id: 'sa1' }));
    mock().emit('backend://agent_event', agentEvent(threadId, 'finished', { name: 'explore', id: 'sa1' }));
    flushSync();

    vi.advanceTimersByTime(DOCK_TTL_MS);
    flushSync();
    const fading = q('[data-testid="subagent-row-vanish"]');
    expect(fading).not.toBeNull();
    expect(fading?.getAttribute('data-sub-id')).toBe('sa1');

    // A new subagent spawning while the fade plays must neither cut nor
    // rebuild the fading node.
    vi.advanceTimersByTime(200);
    mock().emit('backend://agent_event', agentEvent(threadId, 'started', { name: 'explore', id: 'sa2' }));
    flushSync();
    const afterSpawn = q('[data-testid="subagent-row-vanish"]');
    expect(afterSpawn).toBe(fading);
    expect(afterSpawn?.getAttribute('data-sub-id')).toBe('sa1');

    // The new group renders normally next to the fading copy.
    expect(state.dock.subs.map((row) => row.id)).toEqual(['sa2']);
    const live = subRows();
    expect(live.length).toBe(1);
    expect(live[0].closest('[data-sub-id]')?.getAttribute('data-sub-id')).toBe('sa2');
    expect(live[0].getAttribute('data-state')).toBe('running');
    expect(pillText(live[0])).toBe('running');
    expect(q('[data-testid="subagents-count"]')?.textContent?.trim()).toBe('1');

    // The fade ends on its own schedule: 450 ms after the expiry.
    vi.advanceTimersByTime(DOCK_FADE_MS - 200 - 1);
    flushSync();
    expect(q('[data-testid="subagent-row-vanish"]')).not.toBeNull();
    vi.advanceTimersByTime(1);
    flushSync();
    expect(q('[data-testid="subagent-row-vanish"]')).toBeNull();
    expect(subRows().length).toBe(1);
    expect(subRows()[0].closest('[data-sub-id]')?.getAttribute('data-sub-id')).toBe('sa2');
  });

  it('collapses through the head button and keeps the rows in the DOM', async () => {
    const state = await armedState();
    mountDock(state);
    const threadId = state.threadId;
    mock().emit('backend://agent_event', agentEvent(threadId, 'started', { name: 'explore', id: 'sa1' }));
    flushSync();

    const dock = q('[data-testid="subagents-dock"]')!;
    const head = q('[data-testid="subagents-head"]')!;
    expect(dock.classList.contains('collapsed')).toBe(false);
    expect(head.getAttribute('aria-expanded')).toBe('true');

    head.click();
    flushSync();
    expect(dock.classList.contains('collapsed')).toBe(true);
    expect(head.getAttribute('aria-expanded')).toBe('false');
    expect(subRows().length).toBe(1);

    head.click();
    flushSync();
    expect(dock.classList.contains('collapsed')).toBe(false);
    expect(head.getAttribute('aria-expanded')).toBe('true');
    expect(subRows().length).toBe(1);
  });

  it('follows a new subagent row only while the reader is at the bottom of the dock body', async () => {
    const state = await armedState();
    mountDock(state);
    const threadId = state.threadId;
    // The body only exists once the dock has something to show.
    mock().emit('backend://agent_event', agentEvent(threadId, 'started', { name: 'explore', id: 'sa0' }));
    flushSync();
    const box = geometry(q('[data-testid="subagents-body"]')!, 300);

    // The reader sits at the bottom: a new row lands the body on it.
    box.scrollTo(106);
    box.grow(350);
    mock().emit('backend://agent_event', agentEvent(threadId, 'started', { name: 'explore', id: 'sa1' }));
    flushSync();
    expect(box.top()).toBe(350);

    // The reader scrolls up: a new row leaves the reading position alone.
    box.scrollTo(0);
    box.grow(520);
    mock().emit('backend://agent_event', agentEvent(threadId, 'started', { name: 'explore', id: 'sa2' }));
    flushSync();
    expect(box.top()).toBe(0);

    // Back at the bottom the follow re-arms.
    box.scrollTo(326);
    box.grow(600);
    mock().emit('backend://agent_event', agentEvent(threadId, 'started', { name: 'explore', id: 'sa3' }));
    flushSync();
    expect(box.top()).toBe(600);
  });

  it('drops the rows of a new chat without fading the previous thread, and shows them again on the way back', async () => {
    const state = await armedState();
    mountDock(state);
    const threadA = state.threadId;

    mock().emit('backend://agent_event', agentEvent(threadA, 'started', { name: 'explore', id: 'sa1' }));
    mock().emit('backend://agent_event', agentEvent(threadA, 'finished', { name: 'explore', id: 'sa1' }));
    flushSync();
    expect(subRows().length).toBe(1);

    // A new chat gets a fresh thread id: its dock is empty, with no ghost row
    // and no fade of the thread just left.
    state.newThread();
    flushSync();
    expect(subRows().length).toBe(0);
    expect(q('[data-testid="subagent-row-vanish"]')).toBeNull();
    // An empty dock is not in the DOM at all: no head, no zero counts.
    expect(q('[data-testid="subagents-dock"]')).toBeNull();
    expect(q('[data-testid="subagents-count"]')).toBeNull();
    expect(q('[data-testid="subagents-summary"]')).toBeNull();

    // The previous chat keeps its own rows: opening it shows them again.
    respondLoad(threadA);
    await state.openThread(threadA);
    flushSync();
    expect(subRows().length).toBe(1);
    expect(subRows()[0].closest('[data-sub-id]')?.getAttribute('data-sub-id')).toBe('sa1');
    expect(q('[data-testid="subagent-row-vanish"]')).toBeNull();
  });

  it('swaps the rows on a chat switch without fading the previous thread and keeps them on the way back', async () => {
    const state = await armedState();
    mountDock(state);
    const threadA = state.threadId;

    mock().emit('backend://agent_event', agentEvent(threadA, 'started', { name: 'explore', id: 'sa1' }));
    mock().emit('backend://agent_event', agentEvent(threadA, 'finished', { name: 'explore', id: 'sa1' }));
    flushSync();
    expect(subRows().length).toBe(1);

    respondLoad('thread-b');
    await state.openThread('thread-b');
    flushSync();

    // The other thread's dock is empty: no ghost row and no fade of A's rows.
    expect(subRows().length).toBe(0);
    expect(q('[data-testid="subagent-row-vanish"]')).toBeNull();
    expect(q('[data-testid="subagent-calls"]')).toBeNull();
    // An empty dock is not in the DOM at all: no head, no zero counts.
    expect(q('[data-testid="subagents-dock"]')).toBeNull();
    expect(q('[data-testid="subagents-count"]')).toBeNull();

    respondLoad(threadA);
    await state.openThread(threadA);
    flushSync();
    expect(subRows().length).toBe(1);
    expect(subRows()[0].closest('[data-sub-id]')?.getAttribute('data-sub-id')).toBe('sa1');
    expect(q('[data-testid="subagent-row-vanish"]')).toBeNull();
  });

  it('renders nothing at all while the dock is empty and opens on the first subagent frame', async () => {
    const state = await armedState();
    mountDock(state);
    const threadId = state.threadId;

    // No head, no zero counts, no body: the empty dock is not in the DOM.
    expect(q('[data-testid="subagents-dock"]')).toBeNull();
    expect(q('[data-testid="subagents-count"]')).toBeNull();
    expect(q('[data-testid="subagents-summary"]')).toBeNull();

    mock().emit('backend://agent_event', agentEvent(threadId, 'started', { name: 'explore', id: 'sa1' }));
    flushSync();

    expect(q('[data-testid="subagents-dock"]')).not.toBeNull();
    expect(q('[data-testid="subagents-count"]')?.textContent?.trim()).toBe('1');
    expect(q('[data-testid="subagents-dock"]')?.getAttribute('data-visible-rows')).toBe(
      String(DOCK_VISIBLE_ROWS),
    );
    expect(subRows().length).toBe(1);
  });

  it('keeps the dock while the last group fades and removes it when the fade ends', async () => {
    const state = await armedState();
    mountDock(state);
    const threadId = state.threadId;

    mock().emit('backend://agent_event', agentEvent(threadId, 'started', { name: 'explore', id: 'sa1' }));
    mock().emit('backend://agent_event', agentEvent(threadId, 'finished', { name: 'explore', id: 'sa1' }));
    flushSync();

    vi.advanceTimersByTime(DOCK_TTL_MS);
    flushSync();
    // The store dropped the row; the fading copy keeps the dock in the DOM.
    expect(state.dock.subs).toHaveLength(0);
    expect(q('[data-testid="subagents-dock"]')).not.toBeNull();
    expect(q('[data-testid="subagent-row-vanish"]')).not.toBeNull();
    expect(q('[data-testid="subagents-count"]')?.textContent?.trim()).toBe('0');

    vi.advanceTimersByTime(DOCK_FADE_MS - 1);
    flushSync();
    expect(q('[data-testid="subagents-dock"]')).not.toBeNull();

    vi.advanceTimersByTime(1);
    flushSync();
    expect(q('[data-testid="subagents-dock"]')).toBeNull();
    expect(q('[data-testid="subagents-body"]')).toBeNull();
    expect(subRows().length).toBe(0);
  });

  it('keeps every subagent row of an unlimited dock and caps only the viewport at DOCK_VISIBLE_ROWS', async () => {
    const state = await armedState();
    mountDock(state);
    const threadId = state.threadId;

    const total = DOCK_VISIBLE_ROWS + 2;
    for (let i = 0; i < total; i++) {
      mock().emit('backend://agent_event', agentEvent(threadId, 'started', { name: 'explore', id: `sa${i}` }));
    }
    flushSync();

    // The store is never capped and nothing is sliced out of the DOM.
    expect(state.dock.subs).toHaveLength(total);
    expect(q('[data-testid="subagents-count"]')?.textContent?.trim()).toBe(String(total));
    expect(subRows().length).toBe(total);
    // The summary counts every row, not only the visible ones.
    expect(q('[data-testid="subagents-summary"]')?.textContent).toBe(
      `${total} running \u00b7 0 done \u00b7 0 err`,
    );
    expect(q('[data-testid="subagents-dock"]')?.getAttribute('data-visible-rows')).toBe(
      String(DOCK_VISIBLE_ROWS),
    );
  });

  it('lands the body on the newest subagent row when the dock opens with more rows than fit', async () => {
    const state = await armedState();
    const threadId = state.threadId;
    const total = DOCK_VISIBLE_ROWS + 2;
    for (let i = 0; i < total; i++) {
      mock().emit('backend://agent_event', agentEvent(threadId, 'started', { name: 'explore', id: `sa${i}` }));
    }
    flushSync();

    // jsdom applies no CSS, so the metrics exist before the body mounts.
    const box = protoGeometry(600, 194);
    mountDock(state);

    expect(subRows().length).toBe(total);
    expect(box.top()).toBe(600);
  });

  it('nests a subagent-internal call that arrives before the started frame, never in the tools dock', async () => {
    const state = await armedState();
    mountBoth(state);
    const threadId = state.threadId;

    // The wire shape of backend feat/tool-event-id: the parent's delegation
    // call, then the subagent's own tool call, then the agent_event pair. The
    // frame families are not ordered, so the call lands first.
    mock().emit(
      'backend://tool_event',
      toolEvent(threadId, 'start', 'delegate_task', {
        toolCallId: 'D',
        subagentName: 'explorer',
        args: { provider_and_model: 'Minimax/MiniMax-M2.7', prompt: 'Map the dock store' },
      }),
    );
    mock().emit(
      'backend://tool_event',
      toolEvent(threadId, 'start', 'read_file', {
        toolCallId: 'k1',
        subagentId: 'abcd1234',
        subagentName: null,
        args: { file_path: 'a.ts' },
      }),
    );
    flushSync();

    // The row exists already, synthesized without any metadata, with the call
    // nested underneath it and nothing of it in the tools dock.
    expect(state.dock.tools.map((row) => row.id)).toEqual(['D']);
    let row = subRows()[0];
    expect(subRows().length).toBe(1);
    expect(row?.querySelector('.sub-name')?.textContent).toBe('subagent');
    expect(row?.querySelector('.sub-model')).toBeNull();
    expect(q('[data-testid="subagent-calls"] [data-tool-id="k1"]')).not.toBeNull();
    expect(q('[data-testid="tool-calls-body"] [data-tool-id="k1"]')).toBeNull();

    mock().emit('backend://agent_event', agentEvent(threadId, 'started', { name: 'MiniMax-M2.7', id: 'abcd1234' }));
    mock().emit(
      'backend://tool_event',
      toolEvent(threadId, 'end', 'read_file', { toolCallId: 'k1', subagentId: 'abcd1234', ok: true }),
    );
    mock().emit('backend://agent_event', agentEvent(threadId, 'finished', { name: 'MiniMax-M2.7', id: 'abcd1234' }));
    flushSync();

    // The started frame enriched the existing row in place: the delegation's
    // name, model and task, one row, and the call still nested under it.
    row = subRows()[0];
    expect(subRows().length).toBe(1);
    expect(row?.querySelector('.sub-name')?.textContent).toBe('explorer');
    expect(row?.querySelector('.sub-model')?.textContent).toBe('MiniMax-M2.7');
    expect(row?.querySelector('.sub-task')?.textContent).toBe('Map the dock store');
    expect(pillText(row)).toBe('done');
    const nested = q('[data-testid="subagent-calls"]');
    const nestedRows = [...(nested?.querySelectorAll('[data-testid="tool-row"]') ?? [])] as HTMLElement[];
    expect(nestedRows.map((call) => call.getAttribute('data-tool-id'))).toEqual(['k1']);
    expect(nestedRows[0].getAttribute('data-nested')).toBe('true');
    expect(state.dock.tools.map((call) => call.id)).toEqual(['D']);
    expect(q('[data-testid="tool-calls-body"] [data-tool-id="k1"]')).toBeNull();
    expect(q('[data-testid="tool-calls-body"] [data-tool-id="D"]')).not.toBeNull();
  });
});
