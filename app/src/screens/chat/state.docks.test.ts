import { flushSync } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { transport } from '../../transport';
import type { MockTransport } from '../../transport/mock';
import type { AgentEventEvent, StoredThread, ToolEventEvent } from '../../transport/types';
import { ChatState, DOCK_TTL_MS } from './state.svelte';

const mock = () => transport as MockTransport;
beforeEach(() => {
  mock().reset();
});
afterEach(() => {
  vi.restoreAllMocks();
});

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

function seededState(ready: { subagents?: boolean; toolEvents?: boolean } = {}): ChatState {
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

/** A thread_load answer for one thread id. */
function respondLoad(id: string): void {
  mock()
    .respond('thread_load', { id, title: id, createdAt: 0, messages: [], lastModel: null })
    .respond('get_cwd', undefined);
}

/** A thread_load/thread_save pair backed by a mutable per-id store. */
function scriptThreadStore(): { store: Map<string, StoredThread> } {
  const store = new Map<string, StoredThread>();
  mock()
    .respondWith('thread_load', (args) => {
      const id = (args as { threadId: string }).threadId;
      const stored = store.get(id);
      if (!stored) throw Object.assign(new Error('not found'), { code: 'not_found' });
      return JSON.parse(JSON.stringify(stored)) as StoredThread;
    })
    .respondWith('thread_save', (args) => {
      const thread = (args as { thread: StoredThread }).thread;
      store.set(thread.id, JSON.parse(JSON.stringify(thread)) as StoredThread);
      return {
        id: thread.id,
        title: thread.title,
        createdAt: thread.createdAt ?? 0,
        updatedAt: thread.updatedAt ?? 0,
        messageCount: thread.messages.length,
      };
    });
  return { store };
}

describe('Dock store: id-based pairing', () => {
  it('pairs two concurrent same-named main tools by toolCallId', async () => {
    const state = seededState({ toolEvents: true });
    state.attach();
    await vi.waitFor(() => expect(state.toolEventsEnabled).toBe(true));
    const threadId = state.threadId;

    mock().emit('backend://tool_event', toolEvent(threadId, 'start', 'read_file', { toolCallId: 'c1', args: { p: 1 } }));
    mock().emit('backend://tool_event', toolEvent(threadId, 'start', 'read_file', { toolCallId: 'c2', args: { p: 2 } }));
    // The FIRST call's end arrives first: name pairing would have closed the
    // newest row instead.
    mock().emit('backend://tool_event', toolEvent(threadId, 'end', 'read_file', { toolCallId: 'c1', ok: true, resultPreview: 'one' }));
    flushSync();

    const tools = state.dockFor(threadId).tools;
    expect(tools.map((row) => [row.id, row.state])).toEqual([
      ['c1', 'done'],
      ['c2', 'running'],
    ]);
    expect(tools[0].resultPreview).toBe('one');
    expect(state.activeTool).toEqual({ name: 'read_file', args: { p: 2 } });
  });

  it('nests two concurrent same-named subagent calls under the same subagentId and pairs them by id', async () => {
    const state = seededState({ subagents: true, toolEvents: true });
    state.attach();
    await vi.waitFor(() => expect(state.subagentsEnabled && state.toolEventsEnabled).toBe(true));
    const threadId = state.threadId;

    mock().emit('backend://agent_event', agentEvent(threadId, 'started', { name: 'glm-5.3-flash', id: 'sa1' }));
    mock().emit('backend://tool_event', toolEvent(threadId, 'start', 'read_file', { toolCallId: 'k1', subagentId: 'sa1' }));
    mock().emit('backend://tool_event', toolEvent(threadId, 'start', 'read_file', { toolCallId: 'k2', subagentId: 'sa1' }));
    mock().emit('backend://tool_event', toolEvent(threadId, 'end', 'read_file', { toolCallId: 'k1', subagentId: 'sa1', ok: true }));
    flushSync();

    // Nested calls never become main-level rows.
    expect(state.dockFor(threadId).tools).toHaveLength(0);
    const sub = state.dockFor(threadId).subs[0];
    expect(sub.calls.map((call) => [call.id, call.state])).toEqual([
      ['k1', 'done'],
      ['k2', 'running'],
    ]);
  });

  it('treats null, absent and empty subagentId as parent-level, and never nests by subagentName', async () => {
    const state = seededState({ subagents: true, toolEvents: true });
    state.attach();
    await vi.waitFor(() => expect(state.subagentsEnabled && state.toolEventsEnabled).toBe(true));
    const threadId = state.threadId;

    mock().emit('backend://tool_event', toolEvent(threadId, 'start', 'read_file', { toolCallId: 'a', subagentId: null }));
    mock().emit('backend://tool_event', toolEvent(threadId, 'start', 'read_file', { toolCallId: 'b' }));
    mock().emit('backend://tool_event', toolEvent(threadId, 'start', 'read_file', { toolCallId: 'c', subagentId: '' }));
    mock().emit('backend://tool_event', toolEvent(threadId, 'start', 'delegate_task', {
      toolCallId: 'd',
      subagentName: 'explore-transport',
      subagentId: null,
    }));
    flushSync();

    expect(state.dockFor(threadId).tools.map((row) => row.id)).toEqual(['a', 'b', 'c', 'd']);
    expect(state.dockFor(threadId).subs).toHaveLength(0);
  });

  it('keeps two same-named concurrent subagents as two rows with permanent distinct tags', async () => {
    const state = seededState({ subagents: true });
    state.attach();
    await vi.waitFor(() => expect(state.subagentsEnabled).toBe(true));
    const threadId = state.threadId;

    mock().emit('backend://agent_event', agentEvent(threadId, 'started', { name: 'explore', id: 'abcdef01' }));
    mock().emit('backend://agent_event', agentEvent(threadId, 'started', { name: 'explore', id: 'abcdef02' }));
    flushSync();

    let subs = state.dockFor(threadId).subs;
    expect(subs.map((row) => row.id)).toEqual(['abcdef01', 'abcdef02']);
    // The 4-character prefix collided, so the second tag extends it.
    expect(subs.map((row) => row.tag)).toEqual(['sa-abcd', 'sa-abcde']);
    expect(new Set(subs.map((row) => row.tag)).size).toBe(2);

    // A re-emitted finish neither reorders the rows nor changes their tags.
    mock().emit('backend://agent_event', agentEvent(threadId, 'finished', { name: 'explore', id: 'abcdef01' }));
    mock().emit('backend://agent_event', agentEvent(threadId, 'finished', { name: 'explore', id: 'abcdef01' }));
    flushSync();
    subs = state.dockFor(threadId).subs;
    expect(subs.map((row) => [row.id, row.tag, row.state])).toEqual([
      ['abcdef01', 'sa-abcd', 'done'],
      ['abcdef02', 'sa-abcde', 'running'],
    ]);
  });
});

describe('Dock store: missing-frame and ordering rules (D5)', () => {
  it('synthesizes a terminal row when an end arrives with no matching start', async () => {
    const state = seededState({ toolEvents: true });
    state.attach();
    await vi.waitFor(() => expect(state.toolEventsEnabled).toBe(true));
    const threadId = state.threadId;
    let clock = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);

    mock().emit('backend://tool_event', toolEvent(threadId, 'start', 'read_file', { toolCallId: 's1' }));
    clock = 1_000_100;
    mock().emit('backend://tool_event', toolEvent(threadId, 'end', 'grep', {
      toolCallId: 'lost',
      ok: false,
      resultPreview: 'no matches',
    }));
    flushSync();

    const tools = state.dockFor(threadId).tools;
    expect(tools.map((row) => row.id)).toEqual(['s1', 'lost']);
    expect(tools[1]).toMatchObject({
      state: 'error',
      ok: false,
      resultPreview: 'no matches',
      startedAt: clock,
      endedAt: clock,
      expiresAt: clock + DOCK_TTL_MS,
    });
  });

  it('closes the request\'s running tool rows as done on the result frame, nested calls included', async () => {
    const state = seededState({ subagents: true, toolEvents: true });
    state.attach();
    await vi.waitFor(() => expect(state.subagentsEnabled && state.toolEventsEnabled).toBe(true));
    mock()
      .respond('send_request', { requestId: 'r-done' })
      .respond('thread_save', { id: 't', title: 'x', createdAt: 0, updatedAt: 0, messageCount: 2 });
    const send = state.sendUserMessage('go');
    await vi.waitFor(() => expect(state.pendingCount).toBe(1));
    const threadId = state.threadId;
    let clock = 2_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);

    mock().emit('backend://agent_event', agentEvent(threadId, 'started', { name: 'explore', id: 'sa1' }));
    mock().emit('backend://tool_event', toolEvent(threadId, 'start', 'sleep', { toolCallId: 'm1', requestId: 'r-done' }));
    mock().emit('backend://tool_event', toolEvent(threadId, 'start', 'grep', {
      toolCallId: 'n1',
      requestId: 'r-done',
      subagentId: 'sa1',
    }));
    clock = 2_000_500;
    mock().emit('backend://result', { requestId: 'r-done', threadId, content: 'done' });
    await send;
    flushSync();

    const dock = state.dockFor(threadId);
    expect(dock.tools[0]).toMatchObject({ state: 'done', endedAt: clock, expiresAt: clock + DOCK_TTL_MS });
    expect(dock.subs[0].calls[0]).toMatchObject({
      state: 'done',
      endedAt: clock,
      expiresAt: clock + DOCK_TTL_MS,
    });
    // Subagent rows themselves outlive the result frame.
    expect(dock.subs[0].state).toBe('running');
  });

  it('closes the request\'s running tool rows as errors on the error frame', async () => {
    const state = seededState({ toolEvents: true });
    state.attach();
    await vi.waitFor(() => expect(state.toolEventsEnabled).toBe(true));
    mock()
      .respond('send_request', { requestId: 'r-fail' })
      .respond('thread_save', { id: 't', title: 'x', createdAt: 0, updatedAt: 0, messageCount: 2 });
    const send = state.sendUserMessage('go');
    await vi.waitFor(() => expect(state.pendingCount).toBe(1));
    const threadId = state.threadId;

    mock().emit('backend://tool_event', toolEvent(threadId, 'start', 'sleep', { requestId: 'r-fail' }));
    mock().emit('backend://error', { requestId: 'r-fail', threadId, code: 'failed', message: 'boom' });
    await send;
    flushSync();

    expect(state.dockFor(threadId).tools[0]).toMatchObject({ state: 'error', ok: false });
    expect(state.dockFor(threadId).tools[0].expiresAt).toBeGreaterThan(0);
  });

  it('corrects a dead-reckoned row with the late end frame and restarts its countdown', async () => {
    const state = seededState({ toolEvents: true });
    state.attach();
    await vi.waitFor(() => expect(state.toolEventsEnabled).toBe(true));
    mock()
      .respond('send_request', { requestId: 'r-late' })
      .respond('thread_save', { id: 't', title: 'x', createdAt: 0, updatedAt: 0, messageCount: 2 });
    const send = state.sendUserMessage('go');
    await vi.waitFor(() => expect(state.pendingCount).toBe(1));
    const threadId = state.threadId;
    let clock = 3_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);

    mock().emit('backend://tool_event', toolEvent(threadId, 'start', 'sleep', { toolCallId: 'c1', requestId: 'r-late' }));
    clock = 3_000_200;
    mock().emit('backend://result', { requestId: 'r-late', threadId, content: 'done' });
    await send;
    flushSync();
    expect(state.dockFor(threadId).tools[0]).toMatchObject({
      state: 'done',
      ok: true,
      endedAt: clock,
      expiresAt: clock + DOCK_TTL_MS,
    });

    // The end frame lands behind the result and corrects the dead reckoning.
    clock = 3_000_900;
    mock().emit('backend://tool_event', toolEvent(threadId, 'end', 'sleep', {
      toolCallId: 'c1',
      requestId: 'r-late',
      ok: false,
      resultPreview: 'timed out',
    }));
    flushSync();
    const row = state.dockFor(threadId).tools[0];
    expect(row).toMatchObject({ state: 'error', ok: false, resultPreview: 'timed out', endedAt: clock });
    expect(row.expiresAt).toBe(clock + DOCK_TTL_MS);

    // A repeated end on a terminal row keeps the countdown it has.
    clock = 3_002_000;
    mock().emit('backend://tool_event', toolEvent(threadId, 'end', 'sleep', {
      toolCallId: 'c1',
      requestId: 'r-late',
      ok: false,
      resultPreview: 'timed out',
    }));
    flushSync();
    expect(state.dockFor(threadId).tools[0].endedAt).toBe(3_000_900);
    expect(state.dockFor(threadId).tools).toHaveLength(1);
  });

  it('opens a late start already terminal per the recorded outcome', async () => {
    const state = seededState({ toolEvents: true });
    state.attach();
    await vi.waitFor(() => expect(state.toolEventsEnabled).toBe(true));
    mock()
      .respond('send_request', { requestId: 'r-late-start' })
      .respond('thread_save', { id: 't', title: 'x', createdAt: 0, updatedAt: 0, messageCount: 2 });
    const send = state.sendUserMessage('go');
    await vi.waitFor(() => expect(state.pendingCount).toBe(1));
    const threadId = state.threadId;
    let clock = 4_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);

    mock().emit('backend://result', { requestId: 'r-late-start', threadId, content: 'done' });
    await send;
    flushSync();

    // The whole call reordered behind the result: it must not stay running.
    clock = 4_000_400;
    mock().emit('backend://tool_event', toolEvent(threadId, 'start', 'grep', {
      toolCallId: 'late',
      requestId: 'r-late-start',
    }));
    flushSync();
    expect(state.dockFor(threadId).tools[0]).toMatchObject({
      id: 'late',
      state: 'done',
      startedAt: clock,
      endedAt: clock,
      expiresAt: clock + DOCK_TTL_MS,
    });

    // Its end frame still corrects the outcome.
    clock = 4_000_800;
    mock().emit('backend://tool_event', toolEvent(threadId, 'end', 'grep', {
      toolCallId: 'late',
      requestId: 'r-late-start',
      ok: false,
    }));
    flushSync();
    expect(state.dockFor(threadId).tools[0]).toMatchObject({ state: 'error', endedAt: clock });
  });

  it('counts a superseded request as failed for a start that arrives after the supersede', async () => {
    const state = seededState({ toolEvents: true });
    state.attach();
    await vi.waitFor(() => expect(state.toolEventsEnabled).toBe(true));
    scriptThreadStore();
    let sendSeq = 0;
    mock()
      .respondWith('send_request', () => ({ requestId: `r-sup-${sendSeq++}` }))
      .respond('get_cwd', undefined);
    const threadId = state.threadId;

    await state.sendUserMessage('first');
    await vi.waitFor(() => expect(state.pendingCount).toBe(1));
    await state.sendUserMessage('second');
    await vi.waitFor(() => expect(state.pendingCount).toBe(1));

    mock().emit('backend://tool_event', toolEvent(threadId, 'start', 'grep', {
      toolCallId: 'c-late',
      requestId: 'r-sup-0',
    }));
    flushSync();
    expect(state.dockFor(threadId).tools[0]).toMatchObject({ id: 'c-late', requestId: 'r-sup-0', state: 'error' });
  });
});

describe('Dock store: per-chat persistence and expiry', () => {
  it('keeps the dock rows intact across a chat switch and back, countdown included', async () => {
    const state = seededState({ subagents: true, toolEvents: true });
    state.attach();
    await vi.waitFor(() => expect(state.subagentsEnabled && state.toolEventsEnabled).toBe(true));
    const threadA = state.threadId;
    let clock = 5_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);

    mock().emit('backend://tool_event', toolEvent(threadA, 'start', 'read_file', { toolCallId: 'c1' }));
    mock().emit('backend://tool_event', toolEvent(threadA, 'end', 'read_file', { toolCallId: 'c1', ok: true }));
    mock().emit('backend://agent_event', agentEvent(threadA, 'started', { name: 'explore', id: 'sa1' }));
    flushSync();
    const before = state.dockFor(threadA);
    const expiresAt = before.tools[0].expiresAt;

    respondLoad('thread-b');
    await state.openThread('thread-b');
    expect(state.dockFor('thread-b').tools).toHaveLength(0);
    expect(state.dockFor('thread-b').subs).toHaveLength(0);

    // A settings visit is just another round trip away from the thread.
    respondLoad(threadA);
    await state.openThread(threadA);
    const after = state.dockFor(threadA);
    expect(after.tools).toHaveLength(1);
    expect(after.tools[0]).toMatchObject({ id: 'c1', state: 'done', expiresAt });
    expect(after.subs).toHaveLength(1);
    expect(after.subs[0]).toMatchObject({ id: 'sa1', state: 'running' });
  });

  it('starts a new chat with an empty dock and keeps the rows of the chat just left under its own id', async () => {
    const state = seededState({ subagents: true, toolEvents: true });
    state.attach();
    await vi.waitFor(() => expect(state.subagentsEnabled && state.toolEventsEnabled).toBe(true));
    const threadA = state.threadId;
    let clock = 9_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);

    mock().emit('backend://tool_event', toolEvent(threadA, 'start', 'read_file', { toolCallId: 'c1' }));
    clock = 9_000_400;
    mock().emit('backend://tool_event', toolEvent(threadA, 'end', 'read_file', { toolCallId: 'c1', ok: true }));
    mock().emit('backend://agent_event', agentEvent(threadA, 'started', { name: 'explore', id: 'sa1' }));
    flushSync();
    const expiresAt = state.dockFor(threadA).tools[0].expiresAt;

    // A new chat is a fresh thread id: its dock is empty, no ghost rows.
    state.newThread();
    expect(state.threadId).not.toBe(threadA);
    expect(state.dock.tools).toHaveLength(0);
    expect(state.dock.subs).toHaveLength(0);
    expect(state.subagentRows).toHaveLength(0);
    expect(state.subagentSummary).toEqual({ running: 0, done: 0, error: 0 });
    expect(state.activeTool).toBeNull();

    // The rows of the chat just left stay in that chat's own record.
    expect(state.dockFor(threadA).tools.map((row) => row.id)).toEqual(['c1']);
    expect(state.dockFor(threadA).subs.map((row) => row.id)).toEqual(['sa1']);

    // Coming back to that chat shows them again with their countdown intact.
    respondLoad(threadA);
    await state.openThread(threadA);
    expect(state.dock.tools[0]).toMatchObject({ id: 'c1', state: 'done', expiresAt });
    expect(state.dock.subs).toHaveLength(1);
    expect(state.dock.subs[0]).toMatchObject({ id: 'sa1', state: 'running' });
  });

  it('removes a row exactly at expiresAt and leaves it alone before that', async () => {
    const state = seededState({ toolEvents: true });
    state.attach();
    await vi.waitFor(() => expect(state.toolEventsEnabled).toBe(true));
    const threadId = state.threadId;
    let clock = 6_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);

    mock().emit('backend://tool_event', toolEvent(threadId, 'start', 'read_file', { toolCallId: 'c1' }));
    clock = 6_000_300;
    mock().emit('backend://tool_event', toolEvent(threadId, 'end', 'read_file', { toolCallId: 'c1', ok: true }));
    flushSync();
    const expiresAt = 6_000_300 + DOCK_TTL_MS;

    state.expireDockRows(expiresAt - 1);
    expect(state.dockFor(threadId).tools).toHaveLength(1);
    state.expireDockRows(expiresAt);
    expect(state.dockFor(threadId).tools).toHaveLength(0);
  });

  it('removes a subagent row with its nested calls and drops the derived counts', async () => {
    const state = seededState({ subagents: true, toolEvents: true });
    state.attach();
    await vi.waitFor(() => expect(state.subagentsEnabled && state.toolEventsEnabled).toBe(true));
    const threadId = state.threadId;
    let clock = 7_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);

    mock().emit('backend://agent_event', agentEvent(threadId, 'started', { name: 'explore', id: 'sa1' }));
    mock().emit('backend://tool_event', toolEvent(threadId, 'start', 'read_file', { toolCallId: 'k1', subagentId: 'sa1' }));
    clock = 7_000_200;
    mock().emit('backend://agent_event', agentEvent(threadId, 'finished', { name: 'explore', id: 'sa1', active: 0 }));
    flushSync();
    expect(state.subagentSummary).toEqual({ running: 0, done: 1, error: 0 });
    expect(state.dockFor(threadId).subs[0].calls).toHaveLength(1);

    state.expireDockRows(7_000_200 + DOCK_TTL_MS);
    expect(state.dockFor(threadId).subs).toHaveLength(0);
    expect(state.subagentSummary).toEqual({ running: 0, done: 0, error: 0 });
  });

  it('does not touch the row arrays when nothing has expired', async () => {
    const state = seededState({ toolEvents: true });
    state.attach();
    await vi.waitFor(() => expect(state.toolEventsEnabled).toBe(true));
    const threadId = state.threadId;
    let clock = 8_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);

    mock().emit('backend://tool_event', toolEvent(threadId, 'start', 'read_file', { toolCallId: 'c1' }));
    mock().emit('backend://tool_event', toolEvent(threadId, 'end', 'read_file', { toolCallId: 'c1', ok: true }));
    flushSync();
    const tools = state.dockFor(threadId).tools;

    state.expireDockRows(8_000_000 + 1000);
    expect(state.dockFor(threadId).tools).toBe(tools);
    expect(state.dockFor(threadId).tools).toHaveLength(1);
  });
});

describe('Dock store: background threads and activity reads', () => {
  it('lands frames of a background thread in that thread\'s own record', async () => {
    const state = seededState({ subagents: true, toolEvents: true });
    state.attach();
    await vi.waitFor(() => expect(state.subagentsEnabled && state.toolEventsEnabled).toBe(true));
    const threadId = state.threadId;

    mock().emit('backend://tool_event', toolEvent('bg-thread', 'start', 'read_file', { toolCallId: 'c1' }));
    mock().emit('backend://agent_event', agentEvent('bg-thread', 'started', { name: 'explore', id: 'sa1' }));
    flushSync();

    expect(state.dockFor('bg-thread').tools.map((row) => row.id)).toEqual(['c1']);
    expect(state.dockFor('bg-thread').subs.map((row) => row.id)).toEqual(['sa1']);
    // The open thread's record stays empty.
    expect(state.dockFor(threadId).tools).toHaveLength(0);
    expect(state.dockFor(threadId).subs).toHaveLength(0);
    // A running subagent row keeps the background thread's working status.
    expect(state.workingStatus('bg-thread')).toBe('working');

    mock().emit('backend://agent_event', agentEvent('bg-thread', 'finished', { name: 'explore', id: 'sa1', active: 0 }));
    flushSync();
    expect(state.workingStatus('bg-thread')).toBeNull();
  });

  it('keeps the working status of a background thread with a running tool row of a live request', async () => {
    const state = seededState({ toolEvents: true });
    state.attach();
    await vi.waitFor(() => expect(state.toolEventsEnabled).toBe(true));
    const threadA = state.threadId;
    scriptThreadStore();
    mock().respond('send_request', { requestId: 'r-bg-work' }).respond('get_cwd', undefined);

    await state.sendUserMessage('long turn');
    await vi.waitFor(() => expect(state.pendingCount).toBe(1));
    mock().emit('backend://tool_event', toolEvent(threadA, 'start', 'sleep', {
      toolCallId: 'c1',
      requestId: 'r-bg-work',
    }));
    respondLoad('thread-b');
    await state.openThread('thread-b');

    expect(state.workingStatus(threadA)).toBe('working');
  });

  it('updates the dock record of a background thread when its late end lands', async () => {
    const state = seededState({ toolEvents: true });
    state.attach();
    await vi.waitFor(() => expect(state.toolEventsEnabled).toBe(true));
    const threadA = state.threadId;
    const { store } = scriptThreadStore();
    mock().respond('send_request', { requestId: 'r-bg-late' }).respond('get_cwd', undefined);

    await state.sendUserMessage('long turn');
    await vi.waitFor(() => expect(state.pendingCount).toBe(1));
    mock().emit('backend://tool_event', toolEvent(threadA, 'start', 'sleep', {
      toolCallId: 'c1',
      requestId: 'r-bg-late',
    }));
    store.set('thread-b', { id: 'thread-b', title: 'B', createdAt: 2, messages: [] });
    await state.openThread('thread-b');
    mock().emit('backend://result', { requestId: 'r-bg-late', threadId: threadA, content: 'woke' });
    await vi.waitFor(() => {
      expect(store.get(threadA)?.messages.some((m) => m.content === 'woke')).toBe(true);
    });

    // The end frame lands after the real turn settled and its stash is gone.
    mock().emit('backend://tool_event', toolEvent(threadA, 'end', 'sleep', {
      toolCallId: 'c1',
      requestId: 'r-bg-late',
      ok: false,
      resultPreview: 'timed out',
    }));
    flushSync();
    expect(state.dockFor(threadA).tools[0]).toMatchObject({
      id: 'c1',
      state: 'error',
      ok: false,
      resultPreview: 'timed out',
    });
  });

  it('reads the activity tool from the dock: nested subagent calls never become it', async () => {
    const state = seededState({ subagents: true, toolEvents: true });
    state.attach();
    await vi.waitFor(() => expect(state.subagentsEnabled && state.toolEventsEnabled).toBe(true));
    const threadId = state.threadId;

    // A subagent with a running internal call only: no main-level tool, but
    // the subagent count keeps the activity line busy.
    mock().emit('backend://agent_event', agentEvent(threadId, 'started', { name: 'explore', id: 'sa1' }));
    mock().emit('backend://tool_event', toolEvent(threadId, 'start', 'read_file', {
      toolCallId: 'k1',
      subagentId: 'sa1',
    }));
    flushSync();
    expect(state.activeTool).toBeNull();
    expect(state.subagentSummary.running).toBe(1);

    // A main-level row drives the activity tool, newest running first.
    mock().emit('backend://tool_event', toolEvent(threadId, 'start', 'grep', { toolCallId: 'm1', args: { q: 'x' } }));
    flushSync();
    expect(state.activeTool).toEqual({ name: 'grep', args: { q: 'x' } });

    mock().emit('backend://tool_event', toolEvent(threadId, 'end', 'grep', { toolCallId: 'm1', ok: true }));
    flushSync();
    expect(state.activeTool).toBeNull();
    // The nested subagent call is still running: it never became activeTool.
    expect(state.dockFor(threadId).subs[0].calls[0].state).toBe('running');
  });
});

describe('Dock store: a subagent-internal call that precedes its started frame', () => {
  it('enriches the synthesized subagent row in place and keeps the call nested under it', async () => {
    const state = seededState({ subagents: true, toolEvents: true });
    state.attach();
    await vi.waitFor(() => expect(state.subagentsEnabled && state.toolEventsEnabled).toBe(true));
    const threadId = state.threadId;
    let clock = 10_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);

    // The wire shape of backend feat/tool-event-id: the parent's delegation
    // call, then the subagent's own tool call, then the agent_event pair. The
    // frame families are not ordered, so the call lands before the started.
    mock().emit('backend://tool_event', toolEvent(threadId, 'start', 'delegate_task', {
      toolCallId: 'D',
      subagentName: 'explorer',
      args: { provider_and_model: 'Minimax/MiniMax-M2.7', prompt: 'Map the dock store\nsecond line' },
    }));
    mock().emit('backend://tool_event', toolEvent(threadId, 'start', 'read_file', {
      toolCallId: 'k1',
      subagentId: 'abcd1234',
      subagentName: null,
      args: { file_path: 'a.ts' },
    }));
    clock = 10_000_400;
    mock().emit('backend://tool_event', toolEvent(threadId, 'end', 'read_file', {
      toolCallId: 'k1',
      subagentId: 'abcd1234',
      ok: true,
    }));
    flushSync();

    // The row exists already, synthesized from the call alone: no model, the
    // fallback label, the call nested underneath and never in the tools list.
    let subs = state.dockFor(threadId).subs;
    expect(subs.map((row) => row.id)).toEqual(['abcd1234']);
    expect(subs[0]).toMatchObject({ name: 'subagent', model: null, startedAt: 10_000_000 });
    expect(subs[0].calls.map((call) => [call.id, call.state])).toEqual([['k1', 'done']]);
    expect(state.dockFor(threadId).tools.map((row) => row.id)).toEqual(['D']);

    // The started frame lands late: it enriches that same row in place with
    // the label and the parked delegation, never restarting or duplicating it.
    clock = 10_000_900;
    mock().emit('backend://agent_event', agentEvent(threadId, 'started', { name: 'MiniMax-M2.7', id: 'abcd1234' }));
    flushSync();

    subs = state.dockFor(threadId).subs;
    expect(subs).toHaveLength(1);
    expect(subs[0]).toMatchObject({
      id: 'abcd1234',
      name: 'explorer',
      model: 'MiniMax-M2.7',
      task: 'Map the dock store',
      delegateCallId: 'D',
      state: 'running',
      startedAt: 10_000_000,
    });
    expect(subs[0].calls.map((call) => call.id)).toEqual(['k1']);
    expect(state.dockFor(threadId).tools.map((row) => row.id)).toEqual(['D']);

    // The finished frame retires the enriched row; the nested call stays with
    // it and the delegation call stays the only main-level row.
    clock = 10_001_200;
    mock().emit('backend://agent_event', agentEvent(threadId, 'finished', { name: 'MiniMax-M2.7', id: 'abcd1234' }));
    flushSync();

    subs = state.dockFor(threadId).subs;
    expect(subs).toHaveLength(1);
    expect(subs[0]).toMatchObject({ state: 'done', endedAt: clock, expiresAt: clock + DOCK_TTL_MS });
    expect(subs[0].calls.map((call) => call.id)).toEqual(['k1']);
    expect(state.dockFor(threadId).tools.map((row) => row.id)).toEqual(['D']);
  });

  it('never revives a terminal row and consumes no parked delegation on a duplicate started', async () => {
    const state = seededState({ subagents: true, toolEvents: true });
    state.attach();
    await vi.waitFor(() => expect(state.subagentsEnabled && state.toolEventsEnabled).toBe(true));
    const threadId = state.threadId;
    let clock = 11_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);

    mock().emit('backend://agent_event', agentEvent(threadId, 'started', { name: 'explore', id: 'sa1' }));
    clock = 11_000_500;
    mock().emit('backend://agent_event', agentEvent(threadId, 'finished', { name: 'explore', id: 'sa1' }));
    flushSync();

    // A repeated started for a complete, terminal row changes nothing: it is
    // not duplicated, not restarted and never revived to running.
    clock = 11_001_000;
    mock().emit('backend://agent_event', agentEvent(threadId, 'started', { name: 'explore', id: 'sa1' }));
    flushSync();
    let subs = state.dockFor(threadId).subs;
    expect(subs).toHaveLength(1);
    expect(subs[0]).toMatchObject({
      id: 'sa1',
      state: 'done',
      startedAt: 11_000_000,
      endedAt: 11_000_500,
    });

    // The delegation parked for the next subagent survives that duplicate
    // start and still binds to the row it belongs to.
    mock().emit('backend://tool_event', toolEvent(threadId, 'start', 'delegate_task', {
      toolCallId: 'D2',
      subagentName: 'second',
      args: { provider_and_model: 'Minimax/MiniMax-M2.7', prompt: 'second task' },
    }));
    mock().emit('backend://agent_event', agentEvent(threadId, 'started', { name: 'explore', id: 'sa1' }));
    mock().emit('backend://agent_event', agentEvent(threadId, 'started', { name: 'MiniMax-M2.7', id: 'sa2' }));
    flushSync();

    subs = state.dockFor(threadId).subs;
    expect(subs.map((row) => row.id)).toEqual(['sa1', 'sa2']);
    expect(subs[1]).toMatchObject({
      id: 'sa2',
      name: 'second',
      model: 'MiniMax-M2.7',
      task: 'second task',
      delegateCallId: 'D2',
      state: 'running',
    });
  });
});

describe('Dock store: the backend retire signal closes the rows it stopped counting', () => {
  /**
   * The reported bug (2027-01-02): two background delegations whose tool calls
   * render under their subagent rows, then the owner sends a new message. The
   * new request resets the backend's per-thread subagent counters and emits
   * one nameless zero-active `finished`; the subagents' own finishes are
   * dropped backend-side, so that frame is the only completion signal the
   * dock ever gets. Both rows must end done, nested calls included, instead of
   * staying running forever.
   */
  it('closes both running rows and their nested calls when the retire frame arrives after the calls', async () => {
    const state = seededState({ subagents: true, toolEvents: true });
    state.attach();
    await vi.waitFor(() => expect(state.subagentsEnabled && state.toolEventsEnabled).toBe(true));
    const threadId = state.threadId;
    let clock = 20_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);

    // Two delegations spawned from the same parent turn: the delegation calls
    // park their metadata, the started frames open two rows.
    mock().emit('backend://tool_event', toolEvent(threadId, 'start', 'delegate_task', {
      toolCallId: 'D1',
      subagentName: 'Kraków weather (sleep 60)',
      args: { provider_and_model: 'Gemini/models/gemini-3.8-flash', prompt: 'Sleep a minute, then report Kraków weather.' },
    }));
    mock().emit('backend://tool_event', toolEvent(threadId, 'start', 'delegate_task', {
      toolCallId: 'D2',
      subagentName: 'Zakopane weather (sleep 180)',
      args: { provider_and_model: 'Gemini/models/gemini-3.8-flash', prompt: 'Sleep three minutes, then report Zakopane weather.' },
    }));
    mock().emit('backend://agent_event', agentEvent(threadId, 'started', {
      name: 'models/gemini-3.8-flash',
      id: '9928cca5d2754871a83d61d6a778fd4e',
      total: 2,
    }));
    mock().emit('backend://agent_event', agentEvent(threadId, 'started', {
      name: 'models/gemini-3.8-flash',
      id: 'bcd3764efeb34071a84d1ae30734998b',
      total: 2,
    }));
    flushSync();
    expect(state.subagentSummary).toEqual({ running: 2, done: 0, error: 0 });

    // The subagents' own tool calls render nested under their rows.
    const first = '9928cca5d2754871a83d61d6a778fd4e';
    const second = 'bcd3764efeb34071a84d1ae30734998b';
    clock = 20_000_500;
    mock().emit('backend://tool_event', toolEvent(threadId, 'start', 'run_command_in_terminal', {
      toolCallId: 'k1',
      subagentId: first,
      args: { cmd: 'sleep 60', timeout: 80 },
    }));
    clock = 20_001_000;
    mock().emit('backend://tool_event', toolEvent(threadId, 'end', 'run_command_in_terminal', {
      toolCallId: 'k1',
      subagentId: first,
      ok: true,
      resultPreview: '{"return_code": 0}',
    }));
    // The second subagent is still sleeping inside its terminal call when the
    // owner sends a new message: the new request resets the backend counters.
    mock().emit('backend://tool_event', toolEvent(threadId, 'start', 'run_command_in_terminal', {
      toolCallId: 'k2',
      subagentId: second,
      args: { cmd: 'sleep 180', timeout: 240 },
    }));
    flushSync();

    clock = 20_030_000;
    mock().emit('backend://agent_event', {
      requestId: 'r-1',
      threadId,
      event: 'finished',
      active: 0,
    });
    flushSync();

    const dock = state.dockFor(threadId);
    expect(dock.subs.map((row) => [row.id, row.name, row.state])).toEqual([
      [first, 'Kraków weather (sleep 60)', 'done'],
      [second, 'Zakopane weather (sleep 180)', 'done'],
    ]);
    expect(state.subagentSummary).toEqual({ running: 0, done: 2, error: 0 });
    // Both rows start their countdown from the retire frame.
    for (const row of dock.subs) {
      expect(row.endedAt).toBe(clock);
      expect(row.expiresAt).toBe(clock + DOCK_TTL_MS);
    }
    // The nested calls are closed with them: the finished one keeps its own
    // end time, the call still running is dead-reckoned done.
    expect(dock.subs[0].calls.map((call) => [call.id, call.state])).toEqual([['k1', 'done']]);
    expect(dock.subs[0].calls[0].endedAt).toBe(20_001_000);
    expect(dock.subs[1].calls[0]).toMatchObject({
      id: 'k2',
      state: 'done',
      deadReckoned: true,
      endedAt: clock,
      expiresAt: clock + DOCK_TTL_MS,
    });
    // No row claims live work anymore, so the activity line stops too.
    expect(state.workingStatus(threadId)).toBeNull();

    // A late end frame for the dead-reckoned call still corrects it.
    clock = 20_040_000;
    mock().emit('backend://tool_event', toolEvent(threadId, 'end', 'run_command_in_terminal', {
      toolCallId: 'k2',
      subagentId: second,
      ok: false,
      resultPreview: 'exit 1',
    }));
    flushSync();
    expect(dock.subs[1].calls[0]).toMatchObject({
      state: 'error',
      ok: false,
      resultPreview: 'exit 1',
      endedAt: clock,
      expiresAt: clock + DOCK_TTL_MS,
    });
    expect(dock.subs[1].calls[0].deadReckoned).toBe(false);
    // The row stays done and keeps the subagent's own activity alive: its
    // countdown slides to the late frame instead of running out under it.
    expect(dock.subs[1].state).toBe('done');
    expect(dock.subs[1].endedAt).toBe(20_030_000);
    expect(dock.subs[1].expiresAt).toBe(20_040_000 + DOCK_TTL_MS);
  });

  it('closes the remaining running rows on a named zero-active finish', async () => {
    const state = seededState({ subagents: true });
    state.attach();
    await vi.waitFor(() => expect(state.subagentsEnabled).toBe(true));
    const threadId = state.threadId;
    let clock = 30_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);

    mock().emit('backend://agent_event', agentEvent(threadId, 'started', { name: 'explore', id: 'sa1' }));
    mock().emit('backend://agent_event', agentEvent(threadId, 'started', { name: 'explore', id: 'sa2' }));
    flushSync();

    // The last natural finish states active 0: the row it names is closed by
    // id and the one still marked running never got its own finish.
    clock = 30_001_000;
    mock().emit('backend://agent_event', agentEvent(threadId, 'finished', {
      name: 'explore',
      id: 'sa1',
      active: 0,
    }));
    flushSync();

    const subs = state.dockFor(threadId).subs;
    expect(subs.map((row) => [row.id, row.state])).toEqual([
      ['sa1', 'done'],
      ['sa2', 'done'],
    ]);
    expect(subs[0].endedAt).toBe(30_001_000);
    expect(subs[1].endedAt).toBe(30_001_000);
    expect(state.subagentSummary).toEqual({ running: 0, done: 2, error: 0 });
  });

  it('leaves an error row untouched when the retire frame arrives', async () => {
    const state = seededState({ subagents: true, toolEvents: true });
    state.attach();
    await vi.waitFor(() => expect(state.subagentsEnabled && state.toolEventsEnabled).toBe(true));
    const threadId = state.threadId;
    let clock = 40_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);

    mock().emit('backend://tool_event', toolEvent(threadId, 'start', 'delegate_task', {
      toolCallId: 'D1',
      args: { provider_and_model: 'Gemini/models/gemini-3.8-flash' },
    }));
    mock().emit('backend://agent_event', agentEvent(threadId, 'started', { name: 'models/gemini-3.8-flash', id: 'sa1' }));
    mock().emit('backend://agent_event', agentEvent(threadId, 'started', { name: 'models/gemini-3.8-flash', id: 'sa2' }));
    clock = 40_000_500;
    mock().emit('backend://tool_event', toolEvent(threadId, 'end', 'delegate_task', {
      toolCallId: 'D1',
      ok: false,
      resultPreview: 'Timed out waiting for delegated task to complete!',
    }));
    flushSync();
    expect(state.subagentSummary).toEqual({ running: 1, done: 0, error: 1 });
    const failed = state.dockFor(threadId).subs.find((row) => row.state === 'error');
    expect(failed?.error).toBe('Timed out waiting for delegated task to complete!');
    const failedEndedAt = failed?.endedAt;

    // The retire closes only the row still running: the failure keeps its
    // state, its reason and its own countdown.
    clock = 40_002_000;
    mock().emit('backend://agent_event', { requestId: 'r-1', threadId, event: 'finished', active: 0 });
    flushSync();
    expect(state.subagentSummary).toEqual({ running: 0, done: 1, error: 1 });
    expect(failed).toMatchObject({
      state: 'error',
      error: 'Timed out waiting for delegated task to complete!',
      endedAt: failedEndedAt,
    });
  });

  it('slides a retired row countdown while its subagent still issues calls', async () => {
    const state = seededState({ subagents: true, toolEvents: true });
    state.attach();
    await vi.waitFor(() => expect(state.subagentsEnabled && state.toolEventsEnabled).toBe(true));
    const threadId = state.threadId;
    let clock = 50_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);

    mock().emit('backend://agent_event', agentEvent(threadId, 'started', { name: 'explore', id: 'sa1' }));
    clock = 50_001_000;
    mock().emit('backend://agent_event', { requestId: 'r-1', threadId, event: 'finished', active: 0 });
    flushSync();
    expect(state.dockFor(threadId).subs[0]).toMatchObject({
      state: 'done',
      endedAt: 50_001_000,
      expiresAt: 50_001_000 + DOCK_TTL_MS,
    });

    // The subagent is demonstrably still working: its own call lands in the
    // retired row. The row must live on with it instead of expiring (and
    // being re-synthesized running, with no finish ever to come).
    clock = 50_200_000;
    mock().emit('backend://tool_event', toolEvent(threadId, 'start', 'read_web_page', {
      toolCallId: 'k1',
      subagentId: 'sa1',
      args: { url: 'https://wttr.in/Krakow?format=j1' },
    }));
    flushSync();

    let subs = state.dockFor(threadId).subs;
    expect(subs).toHaveLength(1);
    expect(subs[0]).toMatchObject({
      id: 'sa1',
      state: 'done',
      endedAt: 50_001_000,
      expiresAt: 50_200_000 + DOCK_TTL_MS,
    });
    expect(subs[0].calls.map((call) => [call.id, call.state])).toEqual([['k1', 'running']]);

    // The countdown that the retire frame started no longer removes the row.
    state.expireDockRows(50_001_000 + DOCK_TTL_MS);
    expect(state.dockFor(threadId).subs).toHaveLength(1);
    // The call's own end frame closes it inside the same row.
    clock = 50_201_000;
    mock().emit('backend://tool_event', toolEvent(threadId, 'end', 'read_web_page', {
      toolCallId: 'k1',
      subagentId: 'sa1',
      ok: true,
      resultPreview: '{"current_condition": []}',
    }));
    flushSync();
    subs = state.dockFor(threadId).subs;
    expect(subs).toHaveLength(1);
    expect(subs[0].calls.map((call) => [call.id, call.state])).toEqual([['k1', 'done']]);
  });
});
