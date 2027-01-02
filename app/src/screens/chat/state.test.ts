import { flushSync } from 'svelte';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { transport } from '../../transport';
import type { MockTransport } from '../../transport/mock';
import type { AgentEventEvent, StoredThread, ThreadMeta, ToolEventEvent } from '../../transport/types';
import { errors } from '../../stores/errors.svelte';
import { threads } from '../../stores/threads.svelte';
import { groupThreadsByAge } from '../../stores/groupThreads';
import { ChatState, DOCK_TTL_MS, mergeStash } from './state.svelte';
import { loadHiddenMessageIds } from './hiddenMessages';

const mock = () => transport as MockTransport;
beforeEach(() => {
  mock().reset();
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

function seededState(
  ready: { models?: boolean; subagents?: boolean; toolEvents?: boolean } = {},
): ChatState {
  mock()
    .respond('get_connection_state', { state: 'connected', mock: true })
    .respond('get_ready_info', {
      protocolVersion: 1,
      commands: [],
      models: ready.models ?? false,
      subagents: ready.subagents ?? false,
      toolEvents: ready.toolEvents ?? false,
    })
    .respond('get_app_settings', SEED_SETTINGS)
    .respond('thread_list', []);
  const state = new ChatState();
  state.newThread();
  return state;
}

describe('ChatState streaming lifecycle', () => {
  it('streams deltas into the assistant message and finalizes on result', async () => {
    const state = seededState();
    state.attach();
    mock()
      .respond('send_request', { requestId: 'r-1' })
      .respond('thread_save', {
        id: state.threadId,
        title: 'x',
        createdAt: 0,
        updatedAt: 0,
        messageCount: 2,
      });

    const send = state.sendUserMessage('hello world');
    // Wait until send_request has registered the pending entry before the
    // stream events fire (the turn is wired after an await inside send).
    await vi.waitFor(() => expect(state.pendingCount).toBe(1));
    mock().emit('backend://delta', { requestId: 'r-1', threadId: state.threadId, text: 'Hel' });
    mock().emit('backend://delta', { requestId: 'r-1', threadId: state.threadId, text: 'lo' });
    flushSync();

    const assistant = state.messages.find((m) => m.role === 'assistant');
    expect(assistant?.content).toBe('Hello');
    expect(assistant?.streaming).toBe(true);
    expect(state.inFlight).toBe(true);

    mock().emit('backend://result', {
      requestId: 'r-1',
      threadId: state.threadId,
      content: 'Hello, world.',
      model: 'glm-5.3-flash',
      usage: { inputTokens: 23_000, outputTokens: 120, contextWindow: 200_000 },
    });
    await send;
    flushSync();

    expect(assistant?.content).toBe('Hello, world.');
    expect(assistant?.model).toBe('glm-5.3-flash');
    expect(assistant?.streaming).toBe(false);
    expect(state.inFlight).toBe(false);
    expect(state.lastUsage?.inputTokens).toBe(23_000);
    // The result frame's model is the id the backend ran: the selector follows
    // it, so the persisted lastModel stays in the same id space.
    expect(state.model).toBe('glm-5.3-flash');

    // Thread persisted after the terminal frame.
    const save = mock().invocations.filter((i) => i.cmd === 'thread_save').pop();
    const stored = (save?.args as { thread: StoredThread }).thread;
    expect(stored.messages.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(stored.messages[1].content).toBe('Hello, world.');
    expect(stored.lastModel).toBe('glm-5.3-flash');
    // The meter's data rides the snapshot so the reopen shows it again.
    expect(stored.lastUsage).toEqual({
      inputTokens: 23_000,
      outputTokens: 120,
      contextWindow: 200_000,
    });
  });

  it('marks the request failed on backend://error and renders cancelled cleanly', async () => {
    const state = seededState();
    state.attach();
    mock()
      .respond('send_request', { requestId: 'r-2' })
      .respond('thread_save', {
        id: state.threadId,
        title: 'x',
        createdAt: 0,
        updatedAt: 0,
        messageCount: 2,
      });

    const send = state.sendUserMessage('go');
    await vi.waitFor(() => expect(state.pendingCount).toBe(1));
    mock().emit('backend://error', {
      requestId: 'r-2',
      threadId: state.threadId,
      code: 'cancelled',
      message: 'interrupted by user',
    });
    await send;

    const assistant = state.messages.find((m) => m.role === 'assistant');
    expect(assistant?.error).toEqual({ code: 'cancelled', message: 'interrupted by user' });
    expect(assistant?.streaming).toBe(false);
    expect(state.inFlight).toBe(false);
  });

  it('applies deltas that race ahead of the send_request ack', async () => {
    const state = seededState();
    state.attach();
    // No send_request script yet: the ack resolves later.
    let resolveAck: (value: { requestId: string }) => void = () => {};
    mock().respondWith(
      'send_request',
      (() =>
        new Promise<{ requestId: string }>((resolve) => {
          resolveAck = resolve;
        })) as unknown as (args: unknown) => { requestId: string },
    );

    const baselineSends = mock().invocations.filter((i) => i.cmd === 'send_request').length;
    const send = state.sendUserMessage('early');
    // The ack is scripted to a promise we resolve manually; wait until OUR
    // send_request script has actually run (resolveAck assigned).
    await vi.waitFor(() =>
      expect(
        mock().invocations.filter((i) => i.cmd === 'send_request').length,
      ).toBe(baselineSends + 1),
    );
    mock().emit('backend://delta', { requestId: 'r-3', threadId: state.threadId, text: 'early bird' });
    resolveAck({ requestId: 'r-3' });
    await send;

    const assistant = state.messages.find((m) => m.role === 'assistant');
    expect(assistant?.content).toBe('early bird');
  });

  it('appends background messages as assistant turns', async () => {
    const state = seededState();
    state.attach();
    mock().respond('thread_save', {
      id: state.threadId,
      title: 'x',
      createdAt: 0,
      updatedAt: 0,
      messageCount: 1,
    });
    mock().emit('backend://message', { threadId: state.threadId, content: 'background answer' });

    expect(state.messages).toHaveLength(1);
    expect(state.messages[0].role).toBe('assistant');
    expect(state.messages[0].content).toBe('background answer');
  });

  it('ignores stream events from other threads', () => {
    const state = seededState();
    state.attach();
    mock().emit('backend://message', { threadId: 'other-thread', content: 'not mine' });
    mock().emit('backend://delta', { requestId: 'rx', threadId: 'other-thread', text: 'zzz' });
    expect(state.messages).toHaveLength(0);
  });
});

describe('Subagent panel state (agent_event only)', () => {
  /** Wire-faithful `agent_event` frame for the open thread. */
  function agentEvent(
    threadId: string,
    event: 'started' | 'finished',
    active: number,
    extra: { total?: number; name?: string; id?: string } = {},
  ): AgentEventEvent {
    return { requestId: 'r-9', threadId, event, active, ...extra };
  }

  it('tracks started/finished rows and the done counter', async () => {
    const state = seededState({ models: false, subagents: true });
    state.attach();
    // The gate arms when the scripted get_ready_info settles.
    await vi.waitFor(() => expect(state.subagentsEnabled).toBe(true));
    const threadId = state.threadId;

    mock().emit('backend://agent_event', agentEvent(threadId, 'started', 1, { total: 3, name: 'explore' }));
    mock().emit('backend://agent_event', agentEvent(threadId, 'started', 2, { total: 3, name: 'run-tests' }));
    flushSync();
    expect(state.subagentSummary).toEqual({ running: 2, done: 0, error: 0 });

    mock().emit('backend://agent_event', agentEvent(threadId, 'finished', 1, { name: 'explore' }));
    expect(state.subagentSummary).toEqual({ running: 1, done: 1, error: 0 });

    // The zero-active finished is the authoritative retire signal.
    mock().emit('backend://agent_event', agentEvent(threadId, 'finished', 0, { name: 'run-tests' }));
    expect(state.subagentSummary).toEqual({ running: 0, done: 2, error: 0 });
  });

  it('stays fully inert when the capability is not advertised', () => {
    const state = seededState();
    state.attach();
    expect(state.subagentsEnabled).toBe(false);

    mock().emit('backend://agent_event', agentEvent(state.threadId, 'started', 1, { total: 2, name: 'explore' }));
    flushSync();
    expect(state.subagentRows).toHaveLength(0);
    expect(state.subagentSummary).toEqual({ running: 0, done: 0, error: 0 });
  });

  it('arms on a ready event that advertises subagents', () => {
    const state = seededState();
    state.attach();
    expect(state.subagentsEnabled).toBe(false);

    mock().emit('backend://ready', {
      protocolVersion: 1,
      commands: [],
      models: false,
      subagents: true,
    });
    expect(state.subagentsEnabled).toBe(true);
    mock().emit('backend://agent_event', agentEvent(state.threadId, 'started', 1, { total: 1, name: 'explore' }));
    flushSync();
    expect(state.subagentSummary).toEqual({ running: 1, done: 0, error: 0 });
  });

  it('retires every running row on the nameless zero-active finished', async () => {
    const state = seededState({ subagents: true });
    state.attach();
    await vi.waitFor(() => expect(state.subagentsEnabled).toBe(true));
    const threadId = state.threadId;
    const before = Date.now();

    mock().emit('backend://agent_event', agentEvent(threadId, 'started', 1, { total: 1, name: 'explore' }));
    // The backend force-emits a nameless zero-active finished when a new
    // request resets its counters (or a stop flushes them): the subagents it
    // stopped counting never report their own finish, so every row still
    // running is retired here instead of staying running forever.
    mock().emit('backend://agent_event', agentEvent(threadId, 'finished', 0));
    flushSync();
    expect(state.subagentRows).toHaveLength(1);
    expect(state.subagentRows[0]).toMatchObject({ name: 'explore', model: 'explore', state: 'done' });
    expect(state.subagentSummary).toEqual({ running: 0, done: 1, error: 0 });
    const row = state.dockFor(threadId).subs[0];
    expect(row.endedAt).toBeGreaterThanOrEqual(before);
    expect(row.expiresAt).toBe((row.endedAt ?? 0) + DOCK_TTL_MS);
  });

  it('keeps terminal rows after the result frame until their 5:00 expiry runs out', async () => {
    const state = seededState({ subagents: true });
    state.attach();
    mock()
      .respond('send_request', { requestId: 'r-sub' })
      .respond('thread_save', { id: state.threadId, title: 'x', createdAt: 0, updatedAt: 0, messageCount: 2 });
    const send = state.sendUserMessage('go');
    await vi.waitFor(() => expect(state.pendingCount).toBe(1));
    const threadId = state.threadId;

    mock().emit('backend://agent_event', agentEvent(threadId, 'started', 1, { total: 1, name: 'explore' }));
    mock().emit('backend://agent_event', agentEvent(threadId, 'finished', 0, { name: 'explore' }));
    expect(state.subagentRows).toHaveLength(1);

    mock().emit('backend://result', { requestId: 'r-sub', threadId, content: 'done', model: 'glm-5.3-flash' });
    await send;
    flushSync();
    // The result frame touches no subagent row: the terminal row stays for its
    // countdown instead of vanishing with the turn.
    expect(state.subagentRows).toHaveLength(1);
    expect(state.subagentSummary).toEqual({ running: 0, done: 1, error: 0 });
    const row = state.dockFor(threadId).subs[0];
    expect(row.expiresAt).toBe((row.endedAt ?? 0) + DOCK_TTL_MS);

    state.expireDockRows((row.expiresAt ?? 0) - 1);
    expect(state.subagentRows).toHaveLength(1);
    state.expireDockRows(row.expiresAt ?? 0);
    expect(state.subagentRows).toHaveLength(0);
    expect(state.subagentSummary).toEqual({ running: 0, done: 0, error: 0 });
  });

  it('keeps subagent rows across the result frame and retires them on the nameless retire', async () => {
    const state = seededState({ subagents: true });
    state.attach();
    mock()
      .respond('send_request', { requestId: 'r-bg' })
      .respond('thread_save', { id: state.threadId, title: 'x', createdAt: 0, updatedAt: 0, messageCount: 2 });
    const send = state.sendUserMessage('go');
    await vi.waitFor(() => expect(state.pendingCount).toBe(1));
    const threadId = state.threadId;

    mock().emit('backend://agent_event', agentEvent(threadId, 'started', 1, { total: 2, name: 'a' }));
    mock().emit('backend://agent_event', agentEvent(threadId, 'started', 2, { total: 2, name: 'b' }));
    mock().emit('backend://agent_event', agentEvent(threadId, 'finished', 1, { name: 'a' }));
    expect(state.subagentRows).toHaveLength(2);

    // The result seals the request, but background activity keeps reporting:
    // both rows survive the result frame.
    mock().emit('backend://result', { requestId: 'r-bg', threadId, content: 'done' });
    await send;
    flushSync();
    expect(state.subagentRows).toHaveLength(2);
    expect(state.subagentRows[1]).toMatchObject({ name: 'b', model: 'b', state: 'running' });

    // The backend's nameless zero-active finished is its retire signal: the
    // row still running is closed as done, never left running forever.
    mock().emit('backend://agent_event', agentEvent(threadId, 'finished', 0));
    expect(state.subagentSummary).toEqual({ running: 0, done: 2, error: 0 });
  });

  it('keeps every row: there is no row cap, expiry is the only removal', async () => {
    const state = seededState({ subagents: true });
    state.attach();
    await vi.waitFor(() => expect(state.subagentsEnabled).toBe(true));
    const threadId = state.threadId;

    for (let i = 0; i < 25; i++) {
      mock().emit('backend://agent_event', agentEvent(threadId, 'started', i + 1, { total: 25, name: `s${i}`, id: `id${i}` }));
    }
    for (let i = 0; i < 6; i++) {
      mock().emit('backend://agent_event', agentEvent(threadId, 'finished', 25 - i, { name: `s${i}`, id: `id${i}` }));
    }
    flushSync();
    // No eviction at any size: the rows stay in arrival order (D7).
    expect(state.subagentRows).toHaveLength(25);
    expect(state.subagentRows[0].name).toBe('s0');
    expect(state.subagentSummary).toEqual({ running: 19, done: 6, error: 0 });
  });

  it('keeps each chat its own dock rows across a thread switch', async () => {
    const state = seededState({ subagents: true });
    state.attach();
    await vi.waitFor(() => expect(state.subagentsEnabled).toBe(true));
    const threadA = state.threadId;
    mock().emit('backend://agent_event', agentEvent(threadA, 'started', 1, { total: 1, name: 'explore' }));
    expect(state.subagentRows).toHaveLength(1);

    mock()
      .respond('thread_load', {
        id: 'thread-b',
        title: 'Other',
        createdAt: 1,
        messages: [],
        lastModel: null,
      })
      .respond('get_cwd', undefined);
    await state.openThread('thread-b');
    // Thread B has its own (empty) record; thread A's rows are untouched.
    expect(state.subagentRows).toHaveLength(0);
    expect(state.dockFor('thread-b').subs).toHaveLength(0);
    expect(state.dockFor(threadA).subs).toHaveLength(1);

    // A late event for thread A updates thread A's record only.
    mock().emit('backend://agent_event', agentEvent(threadA, 'finished', 0, { name: 'explore' }));
    expect(state.subagentRows).toHaveLength(0);
    expect(state.dockFor(threadA).subs[0].state).toBe('done');
  });

  it('keeps the rows of a thread in its own record across a switch and back', async () => {
    const state = seededState({ subagents: true });
    state.attach();
    await vi.waitFor(() => expect(state.subagentsEnabled).toBe(true));
    const threadA = state.threadId;
    mock().emit('backend://agent_event', agentEvent(threadA, 'started', 2, { total: 2, name: 'explore', id: 'a1' }));
    mock().emit('backend://agent_event', agentEvent(threadA, 'started', 2, { total: 2, name: 'run-tests', id: 'a2' }));
    expect(state.subagentRows.map((r) => r.state)).toEqual(['running', 'running']);

    mock()
      .respond('thread_load', {
        id: 'thread-b',
        title: 'Other',
        createdAt: 1,
        messages: [],
        lastModel: null,
      })
      .respond('get_cwd', undefined);
    await state.openThread('thread-b');
    expect(state.subagentRows).toHaveLength(0);

    // While thread A is in the background its frames go to its own record.
    mock().emit('backend://agent_event', agentEvent(threadA, 'finished', 1, { name: 'explore', id: 'a1' }));
    mock().emit('backend://agent_event', agentEvent(threadA, 'started', 2, { name: 'polish', id: 'a3' }));

    mock()
      .respond('thread_load', {
        id: threadA,
        title: 'A',
        createdAt: 0,
        messages: [],
        lastModel: null,
      })
      .respond('get_cwd', undefined);
    await state.openThread(threadA);
    // Back on A the rows are exactly as the background frames left them.
    expect(state.subagentRows.map((r) => [r.id, r.state])).toEqual([
      ['a1', 'done'],
      ['a2', 'running'],
      ['a3', 'running'],
    ]);
    expect(state.subagentSummary).toEqual({ running: 2, done: 1, error: 0 });
    expect(state.subagentRows[1].startedAt).toBeGreaterThan(0);
  });

  it('keeps a background row across the reopen until its own expiry runs out', async () => {
    const state = seededState({ subagents: true });
    state.attach();
    await vi.waitFor(() => expect(state.subagentsEnabled).toBe(true));
    const threadA = state.threadId;
    mock().emit('backend://agent_event', agentEvent(threadA, 'started', 1, { total: 1, name: 'explore', id: 'a1' }));

    mock()
      .respond('thread_load', {
        id: 'thread-b',
        title: 'Other',
        createdAt: 1,
        messages: [],
        lastModel: null,
      })
      .respond('get_cwd', undefined);
    await state.openThread('thread-b');
    // The background turn finishes while the thread is away.
    mock().emit('backend://agent_event', agentEvent(threadA, 'finished', 0, { name: 'explore', id: 'a1' }));

    mock()
      .respond('thread_load', {
        id: threadA,
        title: 'A',
        createdAt: 0,
        messages: [],
        lastModel: null,
      })
      .respond('get_cwd', undefined);
    await state.openThread(threadA);
    // Rows live in the chat's own record until they expire: the reopen drops
    // nothing, the finished row is still counting down.
    expect(state.subagentRows.map((r) => [r.id, r.state])).toEqual([['a1', 'done']]);
    expect(state.subagentSummary).toEqual({ running: 0, done: 1, error: 0 });
    const row = state.dockFor(threadA).subs[0];
    state.expireDockRows(row.expiresAt ?? 0);
    expect(state.subagentRows).toHaveLength(0);
  });

  it('keeps same-named concurrent subagents as distinct id-keyed rows', async () => {
    const state = seededState({ subagents: true });
    state.attach();
    await vi.waitFor(() => expect(state.subagentsEnabled).toBe(true));
    const threadId = state.threadId;

    mock().emit('backend://agent_event', agentEvent(threadId, 'started', 1, { total: 2, name: 'explore', id: 'a1' }));
    mock().emit('backend://agent_event', agentEvent(threadId, 'started', 2, { total: 2, name: 'explore', id: 'a2' }));
    flushSync();
    // The bug: a name-keyed panel collapsed these two into one row.
    expect(state.subagentRows).toHaveLength(2);
    expect(state.subagentRows.map((r) => r.id)).toEqual(['a1', 'a2']);
    expect(state.subagentSummary).toEqual({ running: 2, done: 0, error: 0 });

    // A finish for one instance retires exactly that row, by id.
    mock().emit('backend://agent_event', agentEvent(threadId, 'finished', 1, { name: 'explore', id: 'a1' }));
    flushSync();
    expect(state.subagentRows.map((r) => r.state)).toEqual(['done', 'running']);
    expect(state.subagentSummary).toEqual({ running: 1, done: 1, error: 0 });
  });

  it('retires the oldest running same-named row when an id-less finish arrives', async () => {
    const state = seededState({ subagents: true });
    state.attach();
    await vi.waitFor(() => expect(state.subagentsEnabled).toBe(true));
    const threadId = state.threadId;

    mock().emit('backend://agent_event', agentEvent(threadId, 'started', 1, { total: 2, name: 'worker', id: 'w1' }));
    mock().emit('backend://agent_event', agentEvent(threadId, 'started', 2, { total: 2, name: 'worker', id: 'w2' }));
    flushSync();

    // An older backend omits the id on its finish frame: the name is the only
    // key, so the OLDEST still-running row with that name is the one retired.
    mock().emit('backend://agent_event', agentEvent(threadId, 'finished', 1, { name: 'worker' }));
    flushSync();
    expect(state.subagentRows.map((r) => r.state)).toEqual(['done', 'running']);
    expect(state.subagentSummary).toEqual({ running: 1, done: 1, error: 0 });
  });
});

describe('Subagent panel enrichment (delegate tool_event frames)', () => {
  /** Wire-faithful `agent_event` frame for the open thread. */
  function agentEvent(
    threadId: string,
    event: 'started' | 'finished',
    active: number,
    extra: { total?: number; name?: string; id?: string } = {},
  ): AgentEventEvent {
    return { requestId: 'r-9', threadId, event, active, ...extra };
  }

  /** Wire-faithful `tool_event` frame for a delegation call on the open thread. */
  function delegateEvent(
    threadId: string,
    phase: 'start' | 'end',
    extra: {
      args?: unknown;
      ok?: boolean;
      resultPreview?: string;
      subagentName?: string | null;
      toolCallId?: string;
    } = {},
  ): ToolEventEvent {
    return { requestId: 'r-d', threadId, phase, name: 'delegate_task', ...extra };
  }

  it('labels the row with subagent_name and the parsed model', async () => {
    const state = seededState({ subagents: true, toolEvents: true });
    state.attach();
    await vi.waitFor(() => expect(state.subagentsEnabled).toBe(true));
    const threadId = state.threadId;

    // The delegation start frame precedes the spawn it produces.
    mock().emit('backend://tool_event', delegateEvent(threadId, 'start', {
      args: { prompt: 'explore the repo', provider_and_model: 'Melious/glm-5.3-flash' },
      subagentName: 'explore-transport',
    }));
    mock().emit('backend://agent_event', agentEvent(threadId, 'started', 1, { name: 'glm-5.3-flash' }));
    flushSync();

    expect(state.subagentRows).toHaveLength(1);
    expect(state.subagentRows[0]).toMatchObject({
      name: 'explore-transport',
      model: 'glm-5.3-flash',
      state: 'running',
    });
  });

  it('falls back to the model label on frames without subagent_name', async () => {
    const state = seededState({ subagents: true, toolEvents: true });
    state.attach();
    await vi.waitFor(() => expect(state.subagentsEnabled).toBe(true));
    const threadId = state.threadId;

    mock().emit('backend://tool_event', delegateEvent(threadId, 'start', {
      args: { provider_and_model: 'Melious/glm-5.3-flash' },
    }));
    mock().emit('backend://agent_event', agentEvent(threadId, 'started', 1, { name: 'glm-5.3-flash' }));
    flushSync();

    expect(state.subagentRows[0]).toMatchObject({ name: 'glm-5.3-flash', model: 'glm-5.3-flash' });
  });

  it('parses the legacy model_name pair and matches the spawn by model', async () => {
    const state = seededState({ subagents: true, toolEvents: true });
    state.attach();
    await vi.waitFor(() => expect(state.subagentsEnabled).toBe(true));
    const threadId = state.threadId;

    mock().emit('backend://tool_event', delegateEvent(threadId, 'start', {
      args: { prompt: 'x', provider_name: 'Melious', model_name: 'deepseek-v4.1-flash' },
      subagentName: 'worker',
    }));
    mock().emit('backend://agent_event', agentEvent(threadId, 'started', 1, { name: 'deepseek-v4.1-flash' }));
    flushSync();

    expect(state.subagentRows[0]).toMatchObject({ name: 'worker', model: 'deepseek-v4.1-flash' });
  });

  it('keeps the model-label display when the toolEvents gate is off', async () => {
    const state = seededState({ subagents: true });
    state.attach();
    await vi.waitFor(() => expect(state.subagentsEnabled).toBe(true));
    const threadId = state.threadId;

    mock().emit('backend://agent_event', agentEvent(threadId, 'started', 1, { name: 'glm-5.3-flash' }));
    flushSync();
    expect(state.subagentRows[0]).toMatchObject({ name: 'glm-5.3-flash', model: 'glm-5.3-flash' });
  });

  it('fails the oldest running row on an ok:false delegation end and keeps the error through the finish', async () => {
    const state = seededState({ subagents: true, toolEvents: true });
    state.attach();
    await vi.waitFor(() => expect(state.subagentsEnabled).toBe(true));
    const threadId = state.threadId;

    mock().emit('backend://tool_event', delegateEvent(threadId, 'start', {
      args: { provider_and_model: 'Melious/glm-5.3-flash' },
      subagentName: 'fix-lint',
    }));
    mock().emit('backend://agent_event', agentEvent(threadId, 'started', 1, { name: 'glm-5.3-flash', id: 'w1' }));
    mock().emit('backend://tool_event', delegateEvent(threadId, 'start', {
      args: { provider_and_model: 'Melious/glm-5.3-flash' },
      subagentName: 'run-tests',
    }));
    mock().emit('backend://agent_event', agentEvent(threadId, 'started', 2, { name: 'glm-5.3-flash', id: 'w2' }));
    flushSync();

    mock().emit('backend://tool_event', delegateEvent(threadId, 'end', {
      ok: false,
      resultPreview: 'clippy -D warnings failed\nexit 1',
    }));
    flushSync();
    expect(state.subagentRows.map((r) => r.state)).toEqual(['error', 'running']);
    expect(state.subagentRows[0].error).toBe('clippy -D warnings failed');
    expect(state.subagentSummary).toEqual({ running: 1, done: 0, error: 1 });

    // The generic finished event never downgrades a failed row.
    mock().emit('backend://agent_event', agentEvent(threadId, 'finished', 1, { name: 'glm-5.3-flash', id: 'w1' }));
    flushSync();
    expect(state.subagentRows[0].state).toBe('error');
    expect(state.subagentSummary).toEqual({ running: 1, done: 0, error: 1 });
  });

  it('keeps a failed subagent row after the result frame until its countdown runs out', async () => {
    const state = seededState({ subagents: true, toolEvents: true });
    state.attach();
    mock()
      .respond('send_request', { requestId: 'r-err' })
      .respond('thread_save', { id: 't', title: 'x', createdAt: 0, updatedAt: 0, messageCount: 2 });
    const send = state.sendUserMessage('go');
    await vi.waitFor(() => expect(state.pendingCount).toBe(1));
    const threadId = state.threadId;

    mock().emit('backend://tool_event', delegateEvent(threadId, 'start', { args: {} }));
    mock().emit('backend://agent_event', agentEvent(threadId, 'started', 1, { name: 'm' }));
    mock().emit('backend://tool_event', delegateEvent(threadId, 'end', { ok: false, resultPreview: 'boom' }));
    flushSync();
    expect(state.subagentRows.map((r) => r.state)).toEqual(['error']);

    mock().emit('backend://result', { requestId: 'r-err', threadId, content: 'done' });
    await send;
    flushSync();
    // The result frame drops nothing: the error row lives until it expires.
    expect(state.subagentRows.map((r) => r.state)).toEqual(['error']);
    expect(state.subagentSummary).toEqual({ running: 0, done: 0, error: 1 });
    const row = state.dockFor(threadId).subs[0];
    expect(row.expiresAt).toBe((row.endedAt ?? 0) + DOCK_TTL_MS);
    state.expireDockRows(row.expiresAt ?? 0);
    expect(state.subagentRows).toHaveLength(0);
    expect(state.subagentSummary).toEqual({ running: 0, done: 0, error: 0 });
  });

  it('attribution of a failed delegation follows its bound delegate_call_id', async () => {
    const state = seededState({ subagents: true, toolEvents: true });
    state.attach();
    await vi.waitFor(() => expect(state.subagentsEnabled).toBe(true));
    const threadId = state.threadId;

    // Two delegation calls and two spawns, bound by model match, out of
    // arrival order: w2 is spawned first but belongs to call c2.
    mock().emit('backend://tool_event', delegateEvent(threadId, 'start', {
      args: { provider_and_model: 'Melious/model-a' },
      subagentName: 'alpha',
      toolCallId: 'c1',
    }));
    mock().emit('backend://tool_event', delegateEvent(threadId, 'start', {
      args: { provider_and_model: 'Melious/model-b' },
      subagentName: 'beta',
      toolCallId: 'c2',
    }));
    mock().emit('backend://agent_event', agentEvent(threadId, 'started', 1, { name: 'model-b', id: 'w2' }));
    mock().emit('backend://agent_event', agentEvent(threadId, 'started', 2, { name: 'model-a', id: 'w1' }));
    flushSync();
    expect(state.subagentRows.map((r) => [r.id, r.name])).toEqual([
      ['w2', 'beta'],
      ['w1', 'alpha'],
    ]);

    // The failed end names c1: the row bound to c1 fails, not the oldest one.
    mock().emit('backend://tool_event', delegateEvent(threadId, 'end', {
      toolCallId: 'c1',
      ok: false,
      resultPreview: 'alpha blew up',
    }));
    flushSync();
    expect(state.subagentRows.map((r) => r.state)).toEqual(['running', 'error']);
    expect(state.subagentRows[1].error).toBe('alpha blew up');
    expect(state.subagentSummary).toEqual({ running: 1, done: 0, error: 1 });
  });

  it('lands delegation frames of a background thread in that thread\'s own dock', async () => {
    const state = seededState({ subagents: true, toolEvents: true });
    state.attach();
    await vi.waitFor(() => expect(state.subagentsEnabled).toBe(true));

    mock().emit('backend://tool_event', delegateEvent('other-thread', 'start', {
      args: { provider_and_model: 'Melious/glm-5.3-flash' },
      subagentName: 'elsewhere',
      toolCallId: 'c9',
    }));
    flushSync();
    // The open thread's spawn consumes nothing: the parked metadata belongs to
    // the background thread's record.
    mock().emit('backend://agent_event', agentEvent(state.threadId, 'started', 1, { name: 'glm-5.3-flash' }));
    flushSync();
    expect(state.subagentRows[0]).toMatchObject({ name: 'glm-5.3-flash', model: 'glm-5.3-flash' });
    expect(state.dockFor('other-thread').tools.map((row) => row.name)).toEqual(['delegate_task']);

    // The background spawn binds to that thread's parked metadata.
    mock().emit('backend://agent_event', agentEvent('other-thread', 'started', 1, { name: 'glm-5.3-flash', id: 'b1' }));
    flushSync();
    expect(state.dockFor('other-thread').subs[0]).toMatchObject({
      id: 'b1',
      name: 'elsewhere',
      model: 'glm-5.3-flash',
    });
    expect(state.dockFor('other-thread').subs[0].delegateCallId).toBe('c9');
  });
});

describe('Lost-request marking (disconnected)', () => {
  it('marks in-flight requests lost and offers re-submit of the last prompt', async () => {
    const state = seededState();
    state.attach();
    mock()
      .respond('send_request', { requestId: 'r-lost' })
      .respond('thread_save', {
        id: state.threadId, title: 'x', createdAt: 0, updatedAt: 0, messageCount: 2,
      });

    const send = state.sendUserMessage('fragile prompt');
    await vi.waitFor(() => expect(state.pendingCount).toBe(1));
    mock().emit('backend://connection', { state: 'disconnected', detail: 'pipe broken' });
    await send;
    flushSync();

    const assistant = state.messages.find((m) => m.role === 'assistant');
    expect(assistant?.lost).toBe(true);
    expect(assistant?.streaming).toBe(false);
    expect(state.lostCount).toBe(1);
    expect(state.lostPrompt).toBe('fragile prompt');
    expect(state.inFlight).toBe(false);

    // Re-submit sends the same prompt as a NEW request (no auto-resubmit, §9.2).
    const baseline = mock().invocations.filter((i) => i.cmd === 'send_request').length;
    mock().respond('send_request', { requestId: 'r-again' });
    await state.resubmit();
    const sends = mock().invocations.filter((i) => i.cmd === 'send_request');
    expect(sends.length).toBe(baseline + 1);
    expect((sends[sends.length - 1].args as { prompt: string }).prompt).toBe('fragile prompt');
    expect(state.lostPrompt).toBeNull();
  });

  it('does not mark anything when the connection drops while idle', () => {
    const state = seededState();
    state.attach();
    mock().emit('backend://connection', { state: 'disconnected' });
    expect(state.lostPrompt).toBeNull();
    expect(state.messages).toHaveLength(0);
  });
});

describe('Thread persistence via commands', () => {
  it('loads a stored thread and maps the snapshot to messages', async () => {
    const state = seededState();
    const stored: StoredThread = {
      id: 'thread-1',
      title: 'Old chat',
      createdAt: 1_000,
      messages: [
        { id: 'm1', role: 'user', content: 'question' },
        { id: 'm2', role: 'assistant', content: 'answer', model: 'glm-5.3' },
      ],
      lastModel: 'glm-5.3',
    };
    mock()
      .respond('thread_load', stored)
      .respond('get_cwd', undefined);

    await state.openThread('thread-1');
    expect(state.threadId).toBe('thread-1');
    // The stored title is the persisted override: it wins over re-derivation.
    expect(state.title).toBe('Old chat');
    expect(state.model).toBe('glm-5.3');
    expect(state.messages.map((m) => m.content)).toEqual(['question', 'answer']);
    expect(mock().invocations.some((i) => i.cmd === 'get_cwd')).toBe(true);
  });

  it('restores stored usage on openThread and persists the latest usage on save', async () => {
    const state = seededState();
    mock()
      .respond('thread_load', {
        id: 'thread-u',
        title: 'Usage chat',
        createdAt: 1_000,
        messages: [{ id: 'm1', role: 'user', content: 'question' }],
        lastUsage: { inputTokens: 23_000, outputTokens: 120, contextWindow: 200_000 },
      })
      .respond('get_cwd', undefined)
      .respond('thread_save', {
        id: 'thread-u',
        title: 'Usage chat',
        createdAt: 0,
        updatedAt: 0,
        messageCount: 1,
      });

    await state.openThread('thread-u');
    // Reopening shows the thread's real context usage, not the blank 0k.
    expect(state.lastUsage).toEqual({
      inputTokens: 23_000,
      outputTokens: 120,
      contextWindow: 200_000,
    });

    await state.save();
    const save = mock().invocations.filter((i) => i.cmd === 'thread_save').pop();
    expect((save?.args as { thread: StoredThread }).thread.lastUsage).toEqual({
      inputTokens: 23_000,
      outputTokens: 120,
      contextWindow: 200_000,
    });
  });

  it('keeps the meter blank when the snapshot carries no usage', async () => {
    const state = seededState();
    mock()
      .respond('thread_load', {
        id: 'thread-v',
        title: 'No usage',
        createdAt: 1_000,
        messages: [{ id: 'm1', role: 'user', content: 'question' }],
      })
      .respond('get_cwd', undefined);

    await state.openThread('thread-v');
    expect(state.lastUsage).toBeNull();
  });

  it('surfaces a send failure as an inline error without a terminal frame', async () => {
    const state = seededState();
    mock().respond('send_request', Object.assign(new Error('no bridge'), {
      code: 'not_connected',
      message: 'backend not connected',
    }));
    await state.sendUserMessage('hi');
    const assistant = state.messages.find((m) => m.role === 'assistant');
    expect(assistant?.error?.code).toBe('not_connected');
    expect(assistant?.streaming).toBe(false);
    expect(state.inFlight).toBe(false);
  });

  it('cancel() targets the newest pending request', async () => {
    const state = seededState();
    state.attach();
    mock()
      .respond('send_request', { requestId: 'r-c' })
      .respond('cancel_request', undefined)
      .respond('thread_save', {
        id: state.threadId, title: 'x', createdAt: 0, updatedAt: 0, messageCount: 2,
      });
    await state.sendUserMessage('long running');
    await state.cancel();
    const cancel = mock().invocations.find((i) => i.cmd === 'cancel_request');
    expect((cancel?.args as { requestId: string }).requestId).toBe('r-c');
  });
});

describe('openMostRecentThread (startup)', () => {
  const SEED_READY = { protocolVersion: 1, commands: [], models: false };

  it('opens the newest thread when the list is non-empty and the state is blank', async () => {
    const state = new ChatState();
    mock()
      .respond('get_ready_info', SEED_READY)
      .respond('thread_list', [
        { id: 't-old', title: 'Older', createdAt: 0, updatedAt: 1, messageCount: 1 },
        { id: 't-new', title: 'Newest', createdAt: 0, updatedAt: 9, messageCount: 2 },
      ])
      .respond('thread_load', {
        id: 't-new',
        title: 'Newest',
        messages: [{ id: 'm1', role: 'user', content: 'recent question' }],
        lastModel: null,
      })
      .respond('get_cwd', undefined);

    await state.openMostRecentThread();
    expect(state.threadId).toBe('t-new');
    expect(state.title).toBe('Newest');
    expect(state.messages.map((m) => m.content)).toEqual(['recent question']);
  });

  it('stays blank when the thread list is empty', async () => {
    const state = new ChatState();
    const loadBaseline = mock().invocations.filter((i) => i.cmd === 'thread_load').length;
    mock()
      .respond('get_ready_info', SEED_READY)
      .respond('thread_list', []);

    await state.openMostRecentThread();
    expect(state.threadId).toBe('');
    expect(state.messages).toHaveLength(0);
    expect(mock().invocations.filter((i) => i.cmd === 'thread_load')).toHaveLength(loadBaseline);
  });

  it('stays blank when the newest thread fails to load', async () => {
    const state = new ChatState();
    mock()
      .respond('get_ready_info', SEED_READY)
      .respond('thread_list', [
        { id: 't-bad', title: 'Broken', createdAt: 0, updatedAt: 1, messageCount: 1 },
      ])
      // The mock singleton outlives one test: force the failure explicitly.
      .respond('thread_load', new Error('broken snapshot'));

    await state.openMostRecentThread();
    expect(state.threadId).toBe('');
    expect(state.messages).toHaveLength(0);
  });

  it('does not clobber a thread the user started before the refresh settles', async () => {
    const state = new ChatState();
    let resolveList: (value: ThreadMeta[]) => void = () => {};
    mock()
      .respond('get_ready_info', SEED_READY)
      .respondWith(
        'thread_list',
        (() =>
          new Promise<ThreadMeta[]>((resolve) => {
            resolveList = resolve;
          })) as unknown as (args: unknown) => ThreadMeta[],
      )
      .respond('thread_load', { id: 't-x', title: 'x', messages: [], lastModel: null });

    const startup = state.openMostRecentThread();
    await vi.waitFor(() =>
      expect(mock().invocations.some((i) => i.cmd === 'thread_list')).toBe(true),
    );
    // The user starts interacting while the refresh is still in flight.
    state.newThread();
    state.messages.push({
      id: 'm1',
      role: 'user',
      content: 'typed already',
      createdAt: Date.now(),
      streaming: false,
      lost: false,
    });
    resolveList([{ id: 't-x', title: 'x', createdAt: 0, updatedAt: 1, messageCount: 1 }]);
    await startup;

    expect(state.threadId).not.toBe('t-x');
    expect(state.messages.map((m) => m.content)).toEqual(['typed already']);
  });
});

describe('clearConversation (local /clear)', () => {
  it('starts a fresh thread id and empties the transcript', () => {
    const state = seededState();
    const before = state.threadId;
    state.clearConversation();
    expect(state.threadId).not.toBe(before);
    expect(state.messages).toHaveLength(0);
  });
});

describe('cwd updates', () => {
  it('records the thread cwd from backend://cwd_update', () => {
    const state = seededState();
    state.attach();
    mock().emit('backend://cwd_update', { threadId: state.threadId, cwd: '/tmp/proj' });
    expect(state.cwd).toBe('/tmp/proj');
    mock().emit('backend://cwd_update', { threadId: 'other', cwd: '/other' });
    expect(state.cwd).toBe('/tmp/proj');
  });
});

describe('Thread renames (backend://thread_renamed)', () => {
  it('overrides the derived title when the rename hits the current thread', () => {
    const state = seededState();
    state.attach();
    mock().emit('backend://thread_renamed', { threadId: state.threadId, name: 'Sprint plan' });
    expect(state.title).toBe('Sprint plan');
  });

  it('ignores renames for other threads', () => {
    const state = seededState();
    state.attach();
    mock().emit('backend://thread_renamed', { threadId: 'other', name: 'Not mine' });
    expect(state.title).toBe('New chat');
  });

  it('patches the sidebar entry immediately and persists the open-thread rename', async () => {
    const state = seededState();
    mock().respond('thread_list', [
      { id: state.threadId, title: 'Old', createdAt: 0, updatedAt: 0, messageCount: 0 },
    ]);
    state.attach();
    await threads.refresh();

    const baselineLists = mock().invocations.filter((i) => i.cmd === 'thread_list').length;
    mock()
      .respond('thread_save', {
        id: state.threadId,
        title: 'Fresh name',
        createdAt: 0,
        updatedAt: 1,
        messageCount: 0,
      })
      .respond('thread_list', [
        { id: state.threadId, title: 'Fresh name', createdAt: 0, updatedAt: 1, messageCount: 0 },
      ]);
    mock().emit('backend://thread_renamed', { threadId: state.threadId, name: 'Fresh name' });
    flushSync();
    // The patch is instant: the row never flashes the old name.
    expect(threads.list[0].title).toBe('Fresh name');

    // The rename also lands in the stored snapshot: the regular snapshot only
    // rides send/terminal frames, so without this the reopen would restore
    // the old name (the stale active-title bug).
    await vi.waitFor(() => {
      const save = mock().invocations.filter((i) => i.cmd === 'thread_save').pop();
      expect(save).toBeDefined();
      expect((save?.args as { thread: StoredThread }).thread.title).toBe('Fresh name');
      expect(mock().invocations.filter((i) => i.cmd === 'thread_list').length).toBeGreaterThan(
        baselineLists,
      );
    });
  });

  it('persists an agent rename of a background thread through the store', async () => {
    const state = seededState();
    mock().respond('thread_list', [
      { id: state.threadId, title: 'Open', createdAt: 0, updatedAt: 5, messageCount: 1 },
      { id: 't-bg', title: 'Old name', createdAt: 0, updatedAt: 1, messageCount: 2 },
    ]);
    state.attach();
    await threads.refresh();
    mock()
      .respond('thread_load', {
        id: 't-bg',
        title: 'Old name',
        createdAt: 0,
        messages: [
          { id: 'm1', role: 'user', content: 'first' },
          { id: 'm2', role: 'assistant', content: 'second' },
        ],
        lastModel: null,
      })
      .respond('thread_save', {
        id: 't-bg',
        title: 'New name',
        createdAt: 0,
        updatedAt: 1,
        messageCount: 2,
      })
      .respond('thread_list', [
        { id: state.threadId, title: 'Open', createdAt: 0, updatedAt: 5, messageCount: 1 },
        { id: 't-bg', title: 'New name', createdAt: 0, updatedAt: 1, messageCount: 2 },
      ]);

    mock().emit('backend://thread_renamed', { threadId: 't-bg', name: 'New name' });
    flushSync();
    // The row updates instantly from the in-place patch.
    expect(threads.list.find((t) => t.id === 't-bg')?.title).toBe('New name');

    await vi.waitFor(() => {
      // The stored snapshot carries the new title and keeps its messages.
      const save = mock().invocations.filter((i) => i.cmd === 'thread_save').pop();
      const stored = (save?.args as { thread: StoredThread }).thread;
      expect(stored.id).toBe('t-bg');
      expect(stored.title).toBe('New name');
      expect(stored.messages.map((m) => m.content)).toEqual(['first', 'second']);
      // The refresh after the save keeps the row on the new name.
      expect(threads.list.find((t) => t.id === 't-bg')?.title).toBe('New name');
    });
    // The open thread is untouched.
    expect(state.title).toBe('New chat');
  });

  it('adopts the patched list title on reopen when the store still lags', async () => {
    const state = seededState();
    mock().respond('thread_list', [
      { id: 't-agent', title: 'Fresh rename', createdAt: 0, updatedAt: 2, messageCount: 1 },
    ]);
    state.attach();
    await threads.refresh();
    // The store has not received the rename yet: the load returns the old name.
    mock()
      .respond('thread_load', {
        id: 't-agent',
        title: 'Old name',
        createdAt: 1_000,
        messages: [{ id: 'm1', role: 'user', content: 'question' }],
        lastModel: null,
      })
      .respond('get_cwd', undefined);

    await state.openThread('t-agent');
    // The list patch wins: the active title never flashes the old name.
    expect(state.title).toBe('Fresh rename');
  });

  it('resets the override on newThread and clearConversation', () => {
    const state = seededState();
    state.attach();
    mock().emit('backend://thread_renamed', { threadId: state.threadId, name: 'Renamed' });
    expect(state.title).toBe('Renamed');
    state.newThread();
    expect(state.title).toBe('New chat');
    mock().emit('backend://thread_renamed', { threadId: state.threadId, name: 'Renamed again' });
    state.clearConversation();
    expect(state.title).toBe('New chat');
  });

  it('restores the override from the stored title and persists it on save', async () => {
    const state = seededState();
    mock()
      .respond('thread_load', {
        id: 'thread-1',
        title: 'Renamed on the backend',
        createdAt: 1_000,
        messages: [{ id: 'm1', role: 'user', content: 'question' }],
      })
      .respond('get_cwd', undefined)
      .respond('thread_save', {
        id: 'thread-1',
        title: 'Renamed on the backend',
        createdAt: 0,
        updatedAt: 0,
        messageCount: 1,
      });
    state.attach();
    await state.openThread('thread-1');
    expect(state.title).toBe('Renamed on the backend');

    await state.save();
    const save = mock().invocations.filter((i) => i.cmd === 'thread_save').pop();
    expect((save?.args as { thread: StoredThread }).thread.title).toBe('Renamed on the backend');
  });
});

describe('attach lifecycle', () => {
  it('detaches cleanly so a second attach does not double-apply', () => {
    const state = seededState();
    const detach = state.attach();
    detach();
    state.attach();
    mock().emit('backend://message', { threadId: state.threadId, content: 'once' });
    expect(state.messages).toHaveLength(1);
    vi.restoreAllMocks();
  });
});

describe('ChatState.rename (user-initiated)', () => {
  it('sets the override and persists the new title via thread_save', async () => {
    const state = seededState();
    mock()
      .respond('thread_save', {
        id: state.threadId, title: 'Old', createdAt: 0, updatedAt: 0, messageCount: 0,
      })
      // The post-save refresh reflects what the store persisted.
      .respond('thread_list', [
        { id: state.threadId, title: 'My rename', createdAt: 0, updatedAt: 0, messageCount: 0 },
      ]);

    await state.rename('My rename');
    expect(state.title).toBe('My rename');
    expect(threads.list[0]?.title).toBe('My rename');
    const save = mock().invocations.filter((i) => i.cmd === 'thread_save').pop();
    expect((save?.args as { thread: StoredThread }).thread.title).toBe('My rename');
  });

  it('sends the backend rename command after the local save', async () => {
    const state = seededState();
    mock()
      .respond('thread_save', {
        id: state.threadId, title: 'Old', createdAt: 0, updatedAt: 0, messageCount: 0,
      })
      .respond('thread_list', [])
      .respond('rename_thread', { requestId: 'rt-1' });

    await state.rename('Durable name');
    await vi.waitFor(() =>
      expect(mock().invocations.some((i) => i.cmd === 'rename_thread')).toBe(true),
    );
    const call = mock().invocations.filter((i) => i.cmd === 'rename_thread').pop();
    expect(call?.args).toEqual({ threadId: state.threadId, name: 'Durable name' });
  });

  it('keeps the local rename when the backend command fails', async () => {
    const state = seededState();
    mock()
      .respond('thread_save', {
        id: state.threadId, title: 'Old', createdAt: 0, updatedAt: 0, messageCount: 0,
      })
      .respond('thread_list', [])
      .respond(
        'rename_thread',
        Object.assign(new Error('not connected'), {
          code: 'not_connected',
          message: 'The backend is not connected.',
        }),
      );

    // The rename itself must not throw: the backend persistence is
    // fire-and-forget, the local title is already authoritative.
    await state.rename('Still mine');
    expect(state.title).toBe('Still mine');
    await vi.waitFor(() =>
      expect(mock().invocations.some((i) => i.cmd === 'rename_thread')).toBe(true),
    );
  });

  it('ignores an empty title and saves nothing', async () => {
    const state = seededState();
    const baseline = mock().invocations.filter((i) => i.cmd === 'thread_save').length;
    const renamesBefore = mock().invocations.filter((i) => i.cmd === 'rename_thread').length;
    await state.rename('   ');
    expect(state.title).toBe('New chat');
    expect(mock().invocations.filter((i) => i.cmd === 'thread_save').length).toBe(baseline);
    // The invocation log is a file-wide singleton: assert on deltas.
    expect(mock().invocations.filter((i) => i.cmd === 'rename_thread').length).toBe(renamesBefore);
  });

  it('targets the backend rename at the thread the rename started on, even after a switch', async () => {
    const state = seededState();
    state.attach();
    const threadA = state.threadId;
    const { store } = scriptThreadStore();
    store.set('thread-b', {
      id: 'thread-b', title: 'Beta', createdAt: 2, messages: [],
    });
    mock()
      .respond('thread_list', [])
      .respond('get_cwd', undefined)
      .respond('rename_thread', { requestId: 'rt-defer' });

    // Hold the rename's snapshot save in flight.
    let releaseSave: () => void = () => {};
    const saved = new Promise<void>((resolve) => {
      releaseSave = resolve;
    });
    mock().respondWith('thread_save', () =>
      saved.then(() => ({
        id: threadA, title: 'X', createdAt: 0, updatedAt: 0, messageCount: 0,
      })),
    );

    const renaming = state.rename('X');
    await vi.waitFor(() =>
      expect(mock().invocations.some((i) => i.cmd === 'thread_save')).toBe(true),
    );
    // Switch while the save is in flight: the open thread id moves to B,
    // the backend rename must still carry A's id.
    await state.openThread('thread-b');
    expect(state.threadId).toBe('thread-b');
    releaseSave();
    await renaming;
    await vi.waitFor(() =>
      expect(mock().invocations.some((i) => i.cmd === 'rename_thread')).toBe(true),
    );
    const call = mock().invocations.filter((i) => i.cmd === 'rename_thread').pop();
    expect(call?.args).toEqual({ threadId: threadA, name: 'X' });
  });
});

/** `list_models` calls so far (the transport singleton outlives one test). */
function listModelsCalls(): number {
  return mock().invocations.filter((i) => i.cmd === 'list_models').length;
}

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

describe('Model catalog (capability-gated)', () => {
  it('fetches the catalog when the ready frame advertises the capability', async () => {
    const state = seededState({ models: true });
    mock().respond('list_models', CATALOG);
    state.attach();

    await vi.waitFor(() => expect(state.modelsLoaded).toBe(true));
    expect(state.models.map((m) => m.name)).toEqual(['glm-5.3-flash', 'deepseek-v4.1-flash']);
    const call = mock().invocations.filter((i) => i.cmd === 'list_models').pop();
    // The catalog is asked for the thread the UI has open.
    expect(call?.args).toEqual({ threadId: state.threadId });
  });

  it('never calls list_models when the capability is absent', async () => {
    const baseline = listModelsCalls();
    const state = seededState({ models: false });
    state.attach();

    await vi.waitFor(() => expect(state.modelsLoaded).toBe(true));
    expect(state.models).toEqual([]);
    expect(listModelsCalls()).toBe(baseline);
  });

  it('retries once the ready event reports the capability', async () => {
    // The first attempt races the handshake and sees no ready info...
    const baseline = listModelsCalls();
    const state = seededState({ models: false });
    state.attach();
    await vi.waitFor(() => expect(state.modelsLoaded).toBe(true));
    expect(listModelsCalls()).toBe(baseline);

    // ...then the ready frame arrives advertising the catalog.
    mock()
      .respond('get_ready_info', { protocolVersion: 1, commands: [], models: true })
      .respond('list_models', CATALOG);
    mock().emit('backend://ready', {
      protocolVersion: 1,
      commands: [],
      models: true,
    });
    await vi.waitFor(() => expect(state.models).toHaveLength(2));
  });

  it('adopts a catalog pushed on backend://models', () => {
    const state = seededState();
    state.attach();
    mock().emit('backend://models', CATALOG);
    flushSync();
    expect(state.models).toHaveLength(2);
    expect(state.modelsLoaded).toBe(true);
  });

  it('re-fetches on a ready event even when the list is non-empty', async () => {
    // A partial round (one provider's enumeration failed) leaves a non-empty
    // but incomplete catalog: the stale list must not wedge the session.
    const partial = {
      models: [CATALOG.models[0]],
      default: { provider: 'Melious', model: 'glm-5.3-flash' },
    };
    const state = seededState({ models: true });
    mock().respond('list_models', partial);
    state.attach();
    await vi.waitFor(() => expect(state.modelsLoaded).toBe(true));
    expect(state.models.map((m) => m.name)).toEqual(['glm-5.3-flash']);

    // The next full handshake (startup retry or reconnect) re-lists models:
    // the full catalog replaces the partial one, no merge.
    mock().respond('list_models', CATALOG);
    mock().emit('backend://ready', { protocolVersion: 1, commands: [], models: true });
    await vi.waitFor(() => expect(state.models.map((m) => m.name)).toEqual([
      'glm-5.3-flash',
      'deepseek-v4.1-flash',
    ]));
  });

  it('the manual refresh replaces the catalog and dedupes in-flight rounds', async () => {
    const state = seededState({ models: true });
    const rounds = () => mock().invocations.filter((i) => i.cmd === 'list_models').length;
    let resolveFirst: (value: typeof CATALOG) => void = () => {};
    mock().respondWith('list_models', () => {
      return new Promise<typeof CATALOG>((resolve) => {
        resolveFirst = resolve;
      });
    });
    state.attach();
    await vi.waitFor(() => expect(rounds()).toBe(1));
    const baseline = rounds();

    // A second round started while the first is in flight is dropped.
    await state.refreshModels();
    expect(rounds()).toBe(baseline);
    expect(state.modelsFetching).toBe(true);
    resolveFirst(CATALOG);
    await vi.waitFor(() => expect(state.modelsFetching).toBe(false));
    expect(state.models).toHaveLength(2);

    // The button's round: a later fetch replaces the previous catalog.
    const narrower = {
      models: [CATALOG.models[1]],
      default: null,
    };
    mock().respond('list_models', narrower);
    await state.refreshModels();
    expect(state.models.map((m) => m.name)).toEqual(['deepseek-v4.1-flash']);
    expect(state.modelsFetching).toBe(false);
  });

  it('keeps the previous catalog when a refresh fails transiently', async () => {
    const state = seededState({ models: true });
    mock().respond('list_models', CATALOG);
    await state.refreshModels();
    expect(state.models.map((m) => m.name)).toEqual(['glm-5.3-flash', 'deepseek-v4.1-flash']);

    // A transient failure (a busy backend, a timeout, a backend error frame)
    // surfaces as a rejected invoke: the prior catalog must stay usable
    // instead of wiping the picker to empty.
    mock().respond('list_models', new Error('timed out after 5000 ms waiting for the models answer'));
    await state.refreshModels();

    expect(state.models.map((m) => m.name)).toEqual(['glm-5.3-flash', 'deepseek-v4.1-flash']);
    expect(state.modelsLoaded).toBe(true);
    expect(state.modelsFetching).toBe(false);
  });

  it('keeps the previous catalog when the handshake info is momentarily unavailable', async () => {
    const state = seededState({ models: true });
    mock().respond('list_models', CATALOG);
    await state.refreshModels();
    expect(state.models).toHaveLength(2);

    // No ready info right now (not connected yet, mid-reconnect): this is a
    // transient state, so the catalog is kept, not cleared.
    mock().respond('get_ready_info', null);
    await state.refreshModels();
    expect(state.models.map((m) => m.name)).toEqual(['glm-5.3-flash', 'deepseek-v4.1-flash']);
    expect(state.modelsLoaded).toBe(true);

    // A later handshake that explicitly reports the capability as
    // unadvertised is the only signal that clears the list.
    mock().respond('get_ready_info', { protocolVersion: 1, commands: [], models: false });
    await state.refreshModels();
    expect(state.models).toEqual([]);
    expect(state.modelsLoaded).toBe(true);
  });
});

describe('Model selection on the wire', () => {
  it('carries the selected model id on send_request', async () => {
    const state = seededState();
    mock()
      .respond('send_request', { requestId: 'r-sel' })
      .respond('thread_save', { id: 't', title: 'x', createdAt: 0, updatedAt: 0, messageCount: 2 });
    state.model = 'deepseek-v4.1-flash';
    await state.sendUserMessage('run on the cheap model');

    const send = mock().invocations.filter((i) => i.cmd === 'send_request').pop();
    expect((send?.args as { model: string | null }).model).toBe('deepseek-v4.1-flash');
    const save = mock().invocations.filter((i) => i.cmd === 'thread_save').pop();
    expect((save?.args as { thread: StoredThread }).thread.lastModel).toBe('deepseek-v4.1-flash');
  });

  it('sends null when nothing is selected (backend default)', async () => {
    const state = seededState();
    mock()
      .respond('send_request', { requestId: 'r-def' })
      .respond('thread_save', { id: 't', title: 'x', createdAt: 0, updatedAt: 0, messageCount: 2 });
    await state.sendUserMessage('default please');

    const send = mock().invocations.filter((i) => i.cmd === 'send_request').pop();
    expect((send?.args as { model: string | null }).model).toBeNull();
  });

  it('keeps a stored lastModel the catalog does not carry', async () => {
    const state = seededState({ models: true });
    mock()
      .respond('list_models', CATALOG)
      .respond('get_cwd', undefined)
      .respond('thread_load', {
        id: 'thread-old',
        title: 'Old chat',
        createdAt: 1_000,
        messages: [],
        lastModel: 'retired-model',
      });
    state.attach();
    await vi.waitFor(() => expect(state.modelsLoaded).toBe(true));

    await state.openThread('thread-old');
    // Not silently reset to the default: the unknown id stays selected.
    expect(state.model).toBe('retired-model');
    expect(state.models.some((m) => m.name === 'retired-model')).toBe(false);
  });
});

describe('Sidebar age regroup on new activity', () => {
  it('bumps updatedAt on a completed response and regroups the thread under Today', async () => {
    const now = Date.now();
    // TZ-safe like the groupThreadsByAge tests: local calendar arithmetic,
    // seeded at yesterday noon so the bucket is unambiguous.
    const seedDate = new Date(now);
    seedDate.setDate(seedDate.getDate() - 1);
    seedDate.setHours(12, 0, 0, 0);
    const yesterday = seedDate.getTime();

    const meta = {
      id: 't-age',
      title: 'Yesterday thread',
      createdAt: yesterday - 1_000,
      updatedAt: yesterday,
      messageCount: 1,
    };
    const state = seededState();
    // Re-script thread_list after seededState (it seeds an empty list). The
    // transport singleton outlives one test, so only this test's saves count.
    const baselineSaves = mock().invocations.filter((i) => i.cmd === 'thread_save').length;
    mock().respondWith('thread_list', () => {
      const saves = mock()
        .invocations.filter((i) => i.cmd === 'thread_save')
        .slice(baselineSaves);
      const lastSave = saves[saves.length - 1];
      const bumped = lastSave
        ? ((lastSave.args as { thread: StoredThread }).thread.updatedAt ?? yesterday)
        : yesterday;
      return [{ ...meta, updatedAt: bumped }];
    });
    mock()
      .respond('get_cwd', undefined)
      .respond('thread_load', {
        id: meta.id,
        title: meta.title,
        createdAt: meta.createdAt,
        updatedAt: yesterday,
        messages: [{ id: 'm1', role: 'user', content: 'earlier question' }],
      })
      .respond('send_request', { requestId: 'r-age' })
      .respond('thread_save', {
        id: meta.id,
        title: meta.title,
        createdAt: meta.createdAt,
        updatedAt: 0,
        messageCount: 2,
      });
    await threads.refresh();
    state.attach();
    await state.openThread(meta.id);

    // Baseline: the sidebar groups the stale thread under Yesterday.
    const before = groupThreadsByAge(threads.list, now);
    expect(before.find((g) => g.threads.some((t) => t.id === meta.id))?.key).toBe('yesterday');

    const send = state.sendUserMessage('wake up');
    await vi.waitFor(() => expect(state.pendingCount).toBe(1));
    mock().emit('backend://result', {
      requestId: 'r-age',
      threadId: meta.id,
      content: 'fresh answer',
      model: 'glm-5.3-flash',
    });
    await send;

    // The terminal save carries a fresh updatedAt alongside the completed
    // turn (this is the bump the age grouping reads).
    await vi.waitFor(() => {
      const save = mock().invocations.filter((i) => i.cmd === 'thread_save').pop();
      const stored = (save?.args as { thread: StoredThread }).thread;
      expect(stored.updatedAt ?? 0).toBeGreaterThan(yesterday);
      // The reopened thread keeps its earlier turn; the completed one is last.
      expect(stored.messages.map((m) => m.role)).toEqual(['user', 'user', 'assistant']);
      expect(stored.messages[2]?.content).toBe('fresh answer');
    });
    // The save's post-persist refresh re-fetched the list, so the sidebar
    // regroups reactively: the thread moved to Today without a restart.
    await vi.waitFor(() => {
      const after = groupThreadsByAge(threads.list, now);
      expect(after.find((g) => g.threads.some((t) => t.id === meta.id))?.key).toBe('today');
    });
    const entry = threads.list.find((t) => t.id === meta.id);
    expect(entry?.updatedAt).toBeGreaterThan(yesterday);
    flushSync();
  });
});

describe('Default model preselect (models_result.default)', () => {
  it('preselects the account default on a fresh new chat', async () => {
    const state = seededState({ models: true });
    mock().respond('list_models', CATALOG);
    state.attach();

    await vi.waitFor(() => expect(state.model).toBe('glm-5.3-flash'));
    expect(state.defaultModel).toEqual({ provider: 'Melious', model: 'glm-5.3-flash' });
  });

  it('keeps no selection when the catalog reports default: null', async () => {
    const state = seededState({ models: true });
    mock().respond('list_models', { models: CATALOG.models, default: null });
    state.attach();

    await vi.waitFor(() => expect(state.modelsLoaded).toBe(true));
    expect(state.model).toBeUndefined();
    expect(state.defaultModel).toBeNull();
  });

  it('a manual pick wins over the default and survives a catalog re-push', async () => {
    const state = seededState({ models: true });
    mock().respond('list_models', CATALOG);
    state.attach();
    await vi.waitFor(() => expect(state.model).toBe('glm-5.3-flash'));

    state.model = 'deepseek-v4.1-flash';
    mock().emit('backend://models', CATALOG);
    flushSync();
    expect(state.model).toBe('deepseek-v4.1-flash');
  });

  it('an existing thread keeps its stored (absent) model', async () => {
    const state = seededState({ models: true });
    mock()
      .respond('list_models', CATALOG)
      .respond('get_cwd', undefined)
      .respond('thread_load', {
        id: 'thread-old',
        title: 'Old chat',
        createdAt: 1_000,
        messages: [],
        lastModel: null,
      });
    state.attach();
    await vi.waitFor(() => expect(state.modelsLoaded).toBe(true));

    await state.openThread('thread-old');
    // The catalog re-pushing after the open must not touch the stored model.
    mock().emit('backend://models', CATALOG);
    flushSync();
    expect(state.model).toBeUndefined();
  });

  it('preselects again after the user starts another new chat', async () => {
    const state = seededState({ models: true });
    mock().respond('list_models', CATALOG);
    state.attach();
    await vi.waitFor(() => expect(state.model).toBe('glm-5.3-flash'));

    state.newThread();
    expect(state.model).toBe('glm-5.3-flash');
  });
});

describe('Thread fork (sidebar, /new_thread_with_current_context)', () => {
  /** In-memory snapshot store keyed by id: fork reads the source, writes the copy. */
  function snapshotStore(): {
    snapshots: Map<string, StoredThread>;
    put: (thread: StoredThread) => void;
    scriptSave: () => void;
  } {
    const snapshots = new Map<string, StoredThread>();
    return {
      snapshots,
      put: (thread) => snapshots.set(thread.id, thread),
      scriptSave: () =>
        mock().respondWith('thread_save', (args) => {
          const thread = (args as { thread: StoredThread }).thread;
          snapshots.set(thread.id, thread);
          return {
            id: thread.id,
            title: thread.title,
            createdAt: thread.createdAt ?? 0,
            updatedAt: thread.updatedAt ?? 0,
            messageCount: thread.messages.length,
          };
        }),
    };
  }

  function scriptLoadFrom(snapshots: Map<string, StoredThread>): void {
    mock().respondWith('thread_load', (args) => {
      const id = (args as { threadId: string }).threadId;
      const stored = snapshots.get(id);
      if (!stored) throw new Error(`no snapshot for ${id}`);
      return stored;
    });
  }

  function forkableState(): { state: ChatState; snapshots: Map<string, StoredThread> } {
    const store = snapshotStore();
    const state = seededState();
    state.attach();
    state.newThread();
    state.messages.push({
      id: 'm1',
      role: 'user',
      content: 'hello from the source thread',
      createdAt: 1,
      streaming: false,
      lost: false,
    });
    store.put({
      id: state.threadId,
      title: 'Demo',
      createdAt: 1,
      messages: [{ id: 'm1', role: 'user', content: 'hello from the source thread', createdAt: 1 }],
      lastModel: null,
    });
    scriptLoadFrom(store.snapshots);
    store.scriptSave();
    mock().respond('get_cwd', undefined);
    return { state, snapshots: store.snapshots };
  }

  it('forks, saves the copy and opens it', async () => {
    const { state } = forkableState();
    const sourceId = state.threadId;
    mock().respond('fork_thread', { requestId: 'f-1', threadId: 'unused' });

    const done = state.fork();
    await vi.waitFor(() =>
      expect(mock().invocations.some((i) => i.cmd === 'fork_thread')).toBe(true),
    );
    // The terminal listeners attach before the invoke, so the ack is just
    // a sequencing await here.
    await new Promise((resolve) => setTimeout(resolve, 0));
    const forkArgs = (
      mock().invocations.filter((i) => i.cmd === 'fork_thread').pop()?.args ?? {}
    ) as { sourceThreadId: string; newThreadId: string; name?: string };
    expect(forkArgs.sourceThreadId).toBe(sourceId);
    // The clone registers this name on the backend, so the stored name never
    // degrades to the numeric wire id placeholder.
    expect(forkArgs.name).toBe('Fork of Demo');

    // The backend's terminal frame travels on the destination thread's id;
    // the regular handlers must ignore it, the fork wait must resolve on it.
    mock().emit('backend://result', {
      requestId: 'f-1',
      threadId: forkArgs.newThreadId,
      content: '✅ Thread cloned: Demo (ID: 42). 1 messages copied.',
    });
    await done;

    const saved = mock()
      .invocations.filter((i) => i.cmd === 'thread_save')
      .map((i) => (i.args as { thread: StoredThread }).thread);
    const copy = saved.find((t) => t.id === forkArgs.newThreadId);
    expect(copy?.title).toBe('Fork of Demo');
    expect(copy?.messages.map((m) => m.content)).toEqual(['hello from the source thread']);
    // Forking the open thread opens the copy.
    expect(state.threadId).toBe(forkArgs.newThreadId);
    expect(state.title).toBe('Fork of Demo');
    expect(state.forking).toBe(false);
    expect(errors.current).toBeNull();
  });

  it('starts the forked thread with no dock rows and keeps the source dock', async () => {
    const { state, snapshots } = forkableState();
    const sourceId = state.threadId;
    const sourceDock = {
      tools: [
        {
          id: 'c1',
          requestId: 'r1',
          name: 'bash',
          state: 'done' as const,
          ok: true,
          startedAt: 1,
          endedAt: 200,
          expiresAt: 200 + DOCK_TTL_MS,
        },
      ],
      subs: [],
    };
    snapshots.set(sourceId, { ...(snapshots.get(sourceId) as StoredThread), dock: sourceDock });
    mock().respond('fork_thread', { requestId: 'f-dock', threadId: 'unused' });

    const done = state.fork();
    await vi.waitFor(() =>
      expect(mock().invocations.some((i) => i.cmd === 'fork_thread')).toBe(true),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    const forkArgs = (
      mock().invocations.filter((i) => i.cmd === 'fork_thread').pop()?.args ?? {}
    ) as { newThreadId: string };
    mock().emit('backend://result', {
      requestId: 'f-dock',
      threadId: forkArgs.newThreadId,
      content: 'Thread cloned.',
    });
    await done;

    // The copy carries no dock at all; the source snapshot keeps its own.
    expect(snapshots.get(forkArgs.newThreadId)?.dock ?? null).toBeNull();
    expect(snapshots.get(sourceId)?.dock).toEqual(sourceDock);
    // The opened copy shows an empty dock, not the source's rows.
    expect(state.threadId).toBe(forkArgs.newThreadId);
    expect(state.dock.tools).toEqual([]);
    expect(state.dock.subs).toEqual([]);
  });

  it('forks a background row without leaving the open thread', async () => {
    const { state, snapshots } = forkableState();
    snapshots.set('t-other', {
      id: 't-other',
      title: 'Other chat',
      createdAt: 2,
      messages: [{ id: 'm2', role: 'user', content: 'other', createdAt: 2 }],
    });
    mock().respond('fork_thread', { requestId: 'f-2', threadId: 'unused' });

    const done = state.fork('t-other');
    await vi.waitFor(() =>
      expect(mock().invocations.some((i) => i.cmd === 'fork_thread')).toBe(true),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    const forkArgs = (
      mock().invocations.filter((i) => i.cmd === 'fork_thread').pop()?.args ?? {}
    ) as { sourceThreadId: string; newThreadId: string; name?: string };
    expect(forkArgs.sourceThreadId).toBe('t-other');
    expect(forkArgs.name).toBe('Fork of Other chat');

    mock().emit('backend://result', {
      requestId: 'f-2',
      threadId: forkArgs.newThreadId,
      content: '✅ Thread cloned.',
    });
    await done;

    const saved = mock()
      .invocations.filter((i) => i.cmd === 'thread_save')
      .map((i) => (i.args as { thread: StoredThread }).thread);
    expect(saved.find((t) => t.id === forkArgs.newThreadId)?.title).toBe('Fork of Other chat');
    // The open thread stays open.
    expect(state.threadId).not.toBe(forkArgs.newThreadId);
  });

  it('surfaces a backend-side fork failure without a ghost entry', async () => {
    const { state } = forkableState();
    const sourceId = state.threadId;
    // The invocation log is a file-wide singleton: assert on deltas.
    const savesBefore = mock().invocations.filter((i) => i.cmd === 'thread_save').length;
    const forksBefore = mock().invocations.filter((i) => i.cmd === 'fork_thread').length;
    mock().respond('fork_thread', { requestId: 'f-3', threadId: 'unused' });

    const done = state.fork();
    await vi.waitFor(() =>
      expect(
        mock().invocations.filter((i) => i.cmd === 'fork_thread').length,
      ).toBe(forksBefore + 1),
    );
    const forkArgs = mock().invocations.filter((i) => i.cmd === 'fork_thread')[
      forksBefore
    ]?.args as { sourceThreadId: string; newThreadId: string };
    mock().emit('backend://error', {
      requestId: 'f-3',
      threadId: forkArgs.newThreadId,
      code: 'invalid_argument',
      message: 'Source thread 7 is busy. Wait for it to finish before cloning.',
    });
    await done;

    expect(errors.current?.code).toBe('fork_failed');
    expect(errors.current?.origin).toBe('fork_thread');
    expect(errors.current?.message).toContain('busy');
    // No snapshot was saved: the sidebar never sees a ghost fork.
    expect(mock().invocations.filter((i) => i.cmd === 'thread_save').length).toBe(savesBefore);
    expect(state.threadId).toBe(sourceId);
    expect(state.forking).toBe(false);
  });

  it('funnels a command failure into the standard error banner', async () => {
    const { state } = forkableState();
    const savesBefore = mock().invocations.filter((i) => i.cmd === 'thread_save').length;
    mock().respond(
      'fork_thread',
      Object.assign(new Error('not connected'), {
        code: 'not_connected',
        message: 'The backend is not connected.',
      }),
    );

    await state.fork();

    expect(errors.current?.code).toBe('not_connected');
    expect(errors.current?.origin).toBe('fork_thread');
    expect(mock().invocations.filter((i) => i.cmd === 'thread_save').length).toBe(savesBefore);
    expect(state.forking).toBe(false);
  });

  it('aborts the fork wait when the connection drops mid-fork', async () => {
    const { state } = forkableState();
    const savesBefore = mock().invocations.filter((i) => i.cmd === 'thread_save').length;
    mock().respond('fork_thread', { requestId: 'f-4', threadId: 'unused' });

    const done = state.fork();
    await vi.waitFor(() =>
      expect(mock().invocations.some((i) => i.cmd === 'fork_thread')).toBe(true),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    mock().emit('backend://connection', { state: 'disconnected', detail: 'pipe broken' });
    await done;

    expect(errors.current?.code).toBe('fork_failed');
    expect(mock().invocations.filter((i) => i.cmd === 'thread_save').length).toBe(savesBefore);
    expect(state.forking).toBe(false);
  });

  it('ignores a fork request on the blank new chat', async () => {
    const state = seededState();
    state.attach();
    state.newThread();
    // A brand-new chat has no snapshot to fork from: the source thread has
    // no local snapshot, so the load fails and the banner explains why.
    mock().respond(
      'thread_load',
      Object.assign(new Error('snapshot missing'), {
        code: 'not_found',
        message: 'snapshot missing',
      }),
    );
    const forksBefore = mock().invocations.filter((i) => i.cmd === 'fork_thread').length;
    await state.fork();
    expect(errors.current?.code).toBe('not_found');
    expect(mock().invocations.filter((i) => i.cmd === 'fork_thread').length).toBe(forksBefore);
  });

  it('releases forking and surfaces an error when the terminal frame never arrives', async () => {
    const { state } = forkableState();
    const sourceId = state.threadId;
    const savesBefore = mock().invocations.filter((i) => i.cmd === 'thread_save').length;
    // The backend accepts the request but never answers it.
    mock().respond('fork_thread', { requestId: 'f-timeout', threadId: 'unused' });

    vi.useFakeTimers();
    try {
      const done = state.fork();
      await vi.advanceTimersByTimeAsync(0); // flush the load + invoke round trip
      expect(mock().invocations.some((i) => i.cmd === 'fork_thread')).toBe(true);
      expect(state.forking).toBe(true);

      await vi.advanceTimersByTimeAsync(30_000); // hit the outcome bound
      await done;

      expect(errors.current?.code).toBe('fork_failed');
      expect(errors.current?.origin).toBe('fork_thread');
      expect(errors.current?.message).toContain('in time');
      // No snapshot was saved: the backend never confirmed the fork.
      expect(mock().invocations.filter((i) => i.cmd === 'thread_save').length).toBe(savesBefore);
      expect(state.threadId).toBe(sourceId);
      // Fork is usable again: the wait must not wedge the flag.
      expect(state.forking).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports a failure when the copy snapshot cannot be saved', async () => {
    const { state } = forkableState();
    const sourceId = state.threadId;
    mock()
      .respond('fork_thread', { requestId: 'f-save', threadId: 'unused' })
      .respond(
        'thread_save',
        Object.assign(new Error('disk full'), { code: 'io', message: 'disk full' }),
      );

    const forksBefore = mock().invocations.filter((i) => i.cmd === 'fork_thread').length;
    const done = state.fork();
    await vi.waitFor(() =>
      expect(
        mock().invocations.filter((i) => i.cmd === 'fork_thread').length,
      ).toBe(forksBefore + 1),
    );
    const forkArgs = mock().invocations.filter((i) => i.cmd === 'fork_thread')[
      forksBefore
    ]?.args as { sourceThreadId: string; newThreadId: string };
    mock().emit('backend://result', {
      requestId: 'f-save',
      threadId: forkArgs.newThreadId,
      content: '✅ Thread cloned.',
    });
    await done;

    // The rejection is caught and routed to the standard banner, not left
    // for the `void chat.fork(...)` call site in the sidebar.
    expect(errors.current?.code).toBe('io');
    expect(errors.current?.origin).toBe('fork_thread');
    expect(state.threadId).toBe(sourceId);
    expect(state.forking).toBe(false);
  });

  it('reports a failure when opening the copy fails after the save', async () => {
    const { state, snapshots } = forkableState();
    const sourceId = state.threadId;
    mock().respond('fork_thread', { requestId: 'f-open', threadId: 'unused' });

    const forksBefore = mock().invocations.filter((i) => i.cmd === 'fork_thread').length;
    const done = state.fork();
    await vi.waitFor(() =>
      expect(
        mock().invocations.filter((i) => i.cmd === 'fork_thread').length,
      ).toBe(forksBefore + 1),
    );
    const forkArgs = mock().invocations.filter((i) => i.cmd === 'fork_thread')[
      forksBefore
    ]?.args as { sourceThreadId: string; newThreadId: string };
    // The save succeeds but the copy's snapshot vanishes before the open.
    const forkedId = forkArgs.newThreadId;
    mock().respondWith('thread_load', (args) => {
      const id = (args as { threadId: string }).threadId;
      if (id === forkedId) throw new Error('snapshot vanished');
      const stored = snapshots.get(id);
      if (!stored) throw new Error(`no snapshot for ${id}`);
      return stored;
    });
    mock().emit('backend://result', {
      requestId: 'f-open',
      threadId: forkedId,
      content: '✅ Thread cloned.',
    });
    await done;

    expect(errors.current?.code).toBe('fork_failed');
    expect(errors.current?.message).toContain('vanished');
    expect(state.threadId).toBe(sourceId);
    expect(state.forking).toBe(false);
  });
});

describe('Thoughts plumbing (terminal-only)', () => {
  it('captures thoughts from the result frame and persists them', async () => {
    const state = seededState();
    state.attach();
    mock()
      .respond('send_request', { requestId: 'r-th' })
      .respond('thread_save', { id: 't', title: 'x', createdAt: 0, updatedAt: 0, messageCount: 2 });

    const send = state.sendUserMessage('think it through');
    await vi.waitFor(() => expect(state.pendingCount).toBe(1));
    mock().emit('backend://result', {
      requestId: 'r-th',
      threadId: state.threadId,
      content: 'answer',
      thoughts: 'weigh the options first',
    });
    await send;
    flushSync();

    const assistant = state.messages.find((m) => m.role === 'assistant');
    expect(assistant?.thoughts).toBe('weigh the options first');
    // The snapshot stops hardcoding `thoughts: null`; the real value persists.
    const save = mock().invocations.filter((i) => i.cmd === 'thread_save').pop();
    const stored = (save?.args as { thread: StoredThread }).thread;
    expect(stored.messages.find((m) => m.role === 'assistant')?.thoughts).toBe(
      'weigh the options first',
    );
  });

  it('restores stored thoughts when a thread is reopened', async () => {
    const state = seededState();
    mock()
      .respond('thread_load', {
        id: 'thread-th',
        title: 'Thoughts',
        createdAt: 1_000,
        messages: [{ id: 'm1', role: 'assistant', content: 'answer', thoughts: 'because' }],
        lastModel: null,
      })
      .respond('get_cwd', undefined);

    await state.openThread('thread-th');
    expect(state.messages[0].thoughts).toBe('because');
  });

  it('does not fake thoughts while the answer streams', async () => {
    const state = seededState();
    state.attach();
    mock()
      .respond('send_request', { requestId: 'r-th2' })
      .respond('thread_save', { id: 't', title: 'x', createdAt: 0, updatedAt: 0, messageCount: 2 });

    const send = state.sendUserMessage('hi');
    await vi.waitFor(() => expect(state.pendingCount).toBe(1));
    mock().emit('backend://delta', { requestId: 'r-th2', threadId: state.threadId, text: 'par' });
    flushSync();
    // No incremental thoughts frame exists, so the block stays empty until the
    // terminal frame lands whole.
    expect(state.messages.find((m) => m.role === 'assistant')?.thoughts).toBeUndefined();

    mock().emit('backend://result', { requestId: 'r-th2', threadId: state.threadId, content: 'hi there' });
    await send;
  });
});

describe('Tool-call visibility (tool_event)', () => {
  it('folds start/end frames into running then settled tool-call entries', async () => {
    const state = seededState({ toolEvents: true });
    state.attach();
    await vi.waitFor(() => expect(state.toolEventsEnabled).toBe(true));
    mock()
      .respond('send_request', { requestId: 'r-tool' })
      .respond('thread_save', { id: 't', title: 'x', createdAt: 0, updatedAt: 0, messageCount: 2 });
    const send = state.sendUserMessage('read the file');
    await vi.waitFor(() => expect(state.pendingCount).toBe(1));
    const threadId = state.threadId;
    const assistant = state.messages.find((m) => m.role === 'assistant');

    mock().emit('backend://tool_event', {
      requestId: 'r-tool',
      threadId,
      phase: 'start',
      name: 'read_file',
      args: { file_path: '/tmp/a.txt' },
    });
    flushSync();
    expect(assistant?.toolCalls).toHaveLength(1);
    expect(assistant?.toolCalls?.[0]).toMatchObject({
      name: 'read_file',
      args: { file_path: '/tmp/a.txt' },
      running: true,
    });
    // The activity line reads the newest open entry of the streaming turn.
    expect(state.activeTool).toEqual({ name: 'read_file', args: { file_path: '/tmp/a.txt' } });

    mock().emit('backend://tool_event', {
      requestId: 'r-tool',
      threadId,
      phase: 'end',
      name: 'read_file',
      ok: true,
      resultPreview: 'file contents',
    });
    flushSync();
    expect(assistant?.toolCalls?.[0]).toMatchObject({
      running: false,
      ok: true,
      resultPreview: 'file contents',
    });
    expect(state.activeTool).toBeNull();

    mock().emit('backend://result', { requestId: 'r-tool', threadId, content: 'done' });
    await send;
  });

  it('records a settled entry when the end phase outruns its start', async () => {
    const state = seededState({ toolEvents: true });
    state.attach();
    await vi.waitFor(() => expect(state.toolEventsEnabled).toBe(true));
    mock()
      .respond('send_request', { requestId: 'r-lost-start' })
      .respond('thread_save', { id: 't', title: 'x', createdAt: 0, updatedAt: 0, messageCount: 2 });
    const send = state.sendUserMessage('x');
    await vi.waitFor(() => expect(state.pendingCount).toBe(1));
    const threadId = state.threadId;

    mock().emit('backend://tool_event', {
      requestId: 'r-lost-start',
      threadId,
      phase: 'end',
      name: 'grep',
      ok: false,
      resultPreview: 'no matches',
    });
    flushSync();
    const assistant = state.messages.find((m) => m.role === 'assistant');
    expect(assistant?.toolCalls).toEqual([
      expect.objectContaining({ name: 'grep', running: false, ok: false, resultPreview: 'no matches' }),
    ]);

    mock().emit('backend://result', { requestId: 'r-lost-start', threadId, content: 'done' });
    await send;
  });

  it('stays inert when tool_events is not advertised', async () => {
    const state = seededState();
    state.attach();
    mock()
      .respond('send_request', { requestId: 'r-gated' })
      .respond('thread_save', { id: 't', title: 'x', createdAt: 0, updatedAt: 0, messageCount: 2 });
    await vi.waitFor(() => expect(state.modelsLoaded).toBe(true));
    expect(state.toolEventsEnabled).toBe(false);

    const send = state.sendUserMessage('x');
    await vi.waitFor(() => expect(state.pendingCount).toBe(1));
    const threadId = state.threadId;

    mock().emit('backend://tool_event', {
      requestId: 'r-gated',
      threadId,
      phase: 'start',
      name: 'read_file',
      args: {},
    });
    flushSync();
    expect(state.messages.find((m) => m.role === 'assistant')?.toolCalls).toBeUndefined();

    mock().emit('backend://result', { requestId: 'r-gated', threadId, content: 'done' });
    await send;
  });
});

/** The wire is JSON: normalize through it (a $state deep proxy survives
 * JSON.stringify but not structuredClone). */
function jsonClone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** A thread_load/thread_save pair backed by a mutable per-id store. */
function scriptThreadStore(): { store: Map<string, StoredThread> } {
  const store = new Map<string, StoredThread>();
  mock()
    .respondWith('thread_load', (args) => {
      const id = (args as { threadId: string }).threadId;
      const stored = store.get(id);
      if (!stored) throw Object.assign(new Error('not found'), { code: 'not_found' });
      return jsonClone(stored);
    })
    .respondWith('thread_save', (args) => {
      const thread = (args as { thread: StoredThread }).thread;
      store.set(thread.id, jsonClone(thread));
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

describe('In-flight turns across chat switches', () => {
  it('persists the incoming thread title on the switch-time save, not the outgoing one', async () => {
    const state = seededState();
    state.attach();
    const threadA = state.threadId;
    const { store } = scriptThreadStore();
    store.set(threadA, {
      id: threadA, title: 'Alpha', createdAt: 1, messages: [],
    });
    store.set('thread-b', {
      id: 'thread-b', title: 'Beta', createdAt: 2, messages: [],
    });
    mock()
      .respond('thread_list', [])
      .respond('get_cwd', undefined)
      .respond('send_request', { requestId: 'r-b' });

    // A carries a rename and a group: the exact overrides that used to bleed
    // into the incoming thread's switch-time snapshot save.
    mock().emit('backend://thread_renamed', { threadId: threadA, name: 'Alpha' });
    await state.moveToGroup('Group A');
    expect(state.title).toBe('Alpha');

    // Start a live turn in B, then switch away: the turn stays retained.
    await state.openThread('thread-b');
    const send = state.sendUserMessage('b prompt');
    await vi.waitFor(() => expect(state.pendingCount).toBe(1));
    mock().emit('backend://delta', { requestId: 'r-b', threadId: 'thread-b', text: 'ans' });
    flushSync();
    await state.openThread(threadA);

    // Back into the running thread: the switch-time snapshot save (a
    // restored background message needs persisting) must carry B's own
    // title and no group, never A's overrides.
    const savesBefore = mock().invocations.filter((i) => i.cmd === 'thread_save').length;
    await state.openThread('thread-b');
    const saves = mock().invocations.filter((i) => i.cmd === 'thread_save');
    const first = saves[savesBefore];
    expect(first).toBeDefined();
    const stored = (first?.args as { thread: StoredThread }).thread;
    expect(stored.id).toBe('thread-b');
    expect(stored.title).toBe('Beta');
    expect(stored.group).toBeNull();

    mock().emit('backend://result', { requestId: 'r-b', threadId: 'thread-b', content: 'answered' });
    await send;
  });

  it('delivers the response of a turn that streamed while its thread was in the background', async () => {
    const state = seededState();
    state.attach();
    const threadA = state.threadId;
    const { store } = scriptThreadStore();
    store.set(threadA, {
      id: threadA, title: 'A', createdAt: 1,
      messages: [{ id: 'ma-u', role: 'user', content: 'hello' }],
    });
    store.set('thread-b', {
      id: 'thread-b', title: 'B', createdAt: 2,
      messages: [{ id: 'mb-u', role: 'user', content: 'other' }],
    });
    mock().respond('send_request', { requestId: 'r-bg' }).respond('get_cwd', undefined);

    const send = state.sendUserMessage('hello');
    await vi.waitFor(() => expect(state.pendingCount).toBe(1));
    mock().emit('backend://delta', { requestId: 'r-bg', threadId: threadA, text: 'Hel' });
    flushSync();

    // Switch away mid-stream: chat B takes over the view, the turn keeps running.
    await state.openThread('thread-b');
    expect(state.threadId).toBe('thread-b');
    expect(state.inFlight).toBe(false);

    // The stream keeps flowing into the retained turn while B is open.
    mock().emit('backend://delta', { requestId: 'r-bg', threadId: threadA, text: 'lo' });
    mock().emit('backend://result', {
      requestId: 'r-bg',
      threadId: threadA,
      content: 'Hello, world.',
      model: 'glm-5.3-flash',
    });
    await send;
    await vi.waitFor(() => {
      const savedA = store.get(threadA);
      expect(savedA?.messages.map((m) => m.content)).toEqual(['hello', 'Hello, world.']);
    });

    // Back to A: the completed answer is there, no stuck streaming pill.
    await state.openThread(threadA);
    expect(state.messages.map((m) => [m.role, m.content, m.streaming])).toEqual([
      ['user', 'hello', false],
      ['assistant', 'Hello, world.', false],
    ]);
    expect(state.inFlight).toBe(false);
  });

  it('keeps a running turn alive across the switch and back, deltas and tool calls included', async () => {
    const state = seededState({ toolEvents: true });
    state.attach();
    await vi.waitFor(() => expect(state.toolEventsEnabled).toBe(true));
    const threadA = state.threadId;
    const { store } = scriptThreadStore();
    store.set(threadA, {
      id: threadA, title: 'A', createdAt: 1,
      messages: [{ id: 'ma-u', role: 'user', content: 'go' }],
    });
    store.set('thread-b', {
      id: 'thread-b', title: 'B', createdAt: 2, messages: [],
    });
    mock().respond('send_request', { requestId: 'r-live' }).respond('get_cwd', undefined);

    const send = state.sendUserMessage('go');
    await vi.waitFor(() => expect(state.pendingCount).toBe(1));

    mock().emit('backend://tool_event', {
      requestId: 'r-live', threadId: threadA, phase: 'start', name: 'read_file', args: {},
    });
    flushSync();
    await state.openThread('thread-b');

    // Turn events for the background thread still land on the retained turn.
    mock().emit('backend://tool_event', {
      requestId: 'r-live', threadId: threadA, phase: 'end', name: 'read_file', ok: true, resultPreview: 'ok',
    });
    mock().emit('backend://delta', { requestId: 'r-live', threadId: threadA, text: 'partial' });
    flushSync();

    await state.openThread(threadA);
    const assistant = state.messages.find((m) => m.role === 'assistant');
    expect(assistant?.content).toBe('partial');
    expect(assistant?.streaming).toBe(true);
    expect(assistant?.toolCalls).toEqual([
      expect.objectContaining({ name: 'read_file', running: false, ok: true, resultPreview: 'ok' }),
    ]);
    expect(state.inFlight).toBe(true);

    mock().emit('backend://result', { requestId: 'r-live', threadId: threadA, content: 'partial answer' });
    await send;
    expect(assistant?.streaming).toBe(false);
    expect(state.inFlight).toBe(false);
    await vi.waitFor(() => {
      expect(store.get(threadA)?.messages.at(-1)?.content).toBe('partial answer');
    });
  });

  it('marks a background turn lost on disconnect and persists the partial answer', async () => {
    const state = seededState();
    state.attach();
    const threadA = state.threadId;
    const { store } = scriptThreadStore();
    store.set(threadA, {
      id: threadA, title: 'A', createdAt: 1,
      messages: [{ id: 'ma-u', role: 'user', content: 'hello' }],
    });
    store.set('thread-b', { id: 'thread-b', title: 'B', createdAt: 2, messages: [] });
    mock().respond('send_request', { requestId: 'r-lost' }).respond('get_cwd', undefined);

    const send = state.sendUserMessage('hello');
    await vi.waitFor(() => expect(state.pendingCount).toBe(1));
    mock().emit('backend://delta', { requestId: 'r-lost', threadId: threadA, text: 'par' });
    flushSync();
    await state.openThread('thread-b');
    // The open thread's banner is not hijacked by another thread's loss.
    expect(state.lostCount).toBe(0);

    mock().emit('backend://connection', { state: 'disconnected', detail: 'pipe broken' });
    await send;
    await vi.waitFor(() => {
      const savedA = store.get(threadA);
      expect(savedA?.messages).toHaveLength(2);
      expect(savedA?.messages[1].content).toBe('par');
    });

    await state.openThread(threadA);
    const assistant = state.messages.find((m) => m.role === 'assistant');
    expect(assistant?.content).toBe('par');
    expect(assistant?.streaming).toBe(false);
    expect(state.inFlight).toBe(false);
  });
});

describe('Tool-call persistence in the snapshot', () => {
  it('persists tool calls with the thread snapshot and restores them on reopen', async () => {
    const state = seededState({ toolEvents: true });
    state.attach();
    await vi.waitFor(() => expect(state.toolEventsEnabled).toBe(true));
    const threadA = state.threadId;
    const { store } = scriptThreadStore();
    store.set(threadA, {
      id: threadA, title: 'A', createdAt: 1,
      messages: [{ id: 'ma-u', role: 'user', content: 'read it' }],
    });
    mock().respond('send_request', { requestId: 'r-persist' }).respond('get_cwd', undefined);

    const send = state.sendUserMessage('read it');
    await vi.waitFor(() => expect(state.pendingCount).toBe(1));
    mock().emit('backend://tool_event', {
      requestId: 'r-persist', threadId: threadA, phase: 'start', name: 'read_file', args: { file_path: '/tmp/a.txt' },
    });
    mock().emit('backend://tool_event', {
      requestId: 'r-persist', threadId: threadA, phase: 'end', name: 'read_file', ok: true, resultPreview: 'contents',
    });
    mock().emit('backend://result', { requestId: 'r-persist', threadId: threadA, content: 'done' });
    await send;

    // The snapshot carries the settled tool-call entries.
    const stored = store.get(threadA);
    expect(stored?.messages[1].toolCalls).toEqual([
      {
        id: expect.any(String),
        name: 'read_file',
        args: { file_path: '/tmp/a.txt' },
        ok: true,
        resultPreview: 'contents',
        running: false,
      },
    ]);

    // A reopen (or chat switch) rehydrates them onto the message.
    store.set('thread-b', { id: 'thread-b', title: 'B', createdAt: 2, messages: [] });
    await state.openThread('thread-b');
    await state.openThread(threadA);
    const assistant = state.messages.find((m) => m.role === 'assistant');
    expect(assistant?.toolCalls).toEqual([
      expect.objectContaining({ name: 'read_file', running: false, ok: true, resultPreview: 'contents' }),
    ]);
  });

  it('keeps messages without tool calls free of the field', async () => {
    const state = seededState();
    state.attach();
    const { store } = scriptThreadStore();
    mock().respond('send_request', { requestId: 'r-plain' });
    await state.sendUserMessage('plain');
    await vi.waitFor(() => expect(state.pendingCount).toBe(1));
    mock().emit('backend://result', { requestId: 'r-plain', threadId: state.threadId, content: 'done' });
    await state.save();
    expect(store.get(state.threadId)?.messages[1].toolCalls).toBeNull();
  });
});

describe('Message error persistence in the snapshot', () => {
  it('persists the terminal error of a failed turn and restores it on reopen', async () => {
    const state = seededState();
    state.attach();
    const threadA = state.threadId;
    const { store } = scriptThreadStore();
    store.set(threadA, { id: threadA, title: 'A', createdAt: 1, messages: [] });
    mock().respond('send_request', { requestId: 'r-err' }).respond('get_cwd', undefined);

    const send = state.sendUserMessage('boom');
    await vi.waitFor(() => expect(state.pendingCount).toBe(1));
    mock().emit('backend://error', {
      requestId: 'r-err', threadId: threadA, code: 'cancelled', message: 'interrupted by user',
    });
    await send;

    // The snapshot carries the marker verbatim.
    await vi.waitFor(() => {
      const stored = store.get(threadA)?.messages.find((m) => m.role === 'assistant');
      expect(stored?.error).toEqual({ code: 'cancelled', message: 'interrupted by user' });
    });

    // A reopen rehydrates it onto the message.
    store.set('thread-b', { id: 'thread-b', title: 'B', createdAt: 2, messages: [] });
    await state.openThread('thread-b');
    await state.openThread(threadA);
    const assistant = state.messages.find((m) => m.role === 'assistant');
    expect(assistant?.error).toEqual({ code: 'cancelled', message: 'interrupted by user' });

    // The reopen save writes the marker back instead of erasing it.
    await state.save();
    expect(
      store.get(threadA)?.messages.find((m) => m.role === 'assistant')?.error,
    ).toEqual({ code: 'cancelled', message: 'interrupted by user' });
  });

  it('persists the superseded marker so a reopened interrupted turn still reads as interrupted', async () => {
    const state = seededState();
    state.attach();
    const threadA = state.threadId;
    const { store } = scriptThreadStore();
    store.set(threadA, { id: threadA, title: 'A', createdAt: 1, messages: [] });
    let sendSeq = 0;
    mock()
      .respondWith('send_request', () => ({ requestId: `r-${++sendSeq}` }))
      .respond('cancel_request', undefined)
      .respond('get_cwd', undefined);

    const send1 = state.sendUserMessage('p1');
    await vi.waitFor(() => expect(state.pendingCount).toBe(1));
    await send1;
    mock().emit('backend://delta', { requestId: 'r-1', threadId: threadA, text: 'Hel' });
    flushSync();

    // The second prompt supersedes r-1: its placeholder settles with the
    // superseded marker and the snapshot right after the drop carries it.
    const send2 = state.sendUserMessage('p2');
    await vi.waitFor(() => expect(state.pendingCount).toBe(1));
    await send2;

    await vi.waitFor(() => {
      const stored = store.get(threadA)?.messages[1];
      expect(stored?.error).toEqual({
        code: 'superseded',
        message: 'Superseded by a newer prompt',
      });
      expect(stored?.content).toBe('Hel');
    });

    // The interrupted turn reads as interrupted again after a chat switch.
    store.set('thread-b', { id: 'thread-b', title: 'B', createdAt: 2, messages: [] });
    await state.openThread('thread-b');
    await state.openThread(threadA);
    expect(state.messages[1].error?.code).toBe('superseded');
    expect(state.messages[1].content).toBe('Hel');
  });

  it('a message without an error writes error: null', async () => {
    const state = seededState();
    state.attach();
    const { store } = scriptThreadStore();
    mock().respond('send_request', { requestId: 'r-plain' });
    await state.sendUserMessage('plain');
    await vi.waitFor(() => expect(state.pendingCount).toBe(1));
    mock().emit('backend://result', { requestId: 'r-plain', threadId: state.threadId, content: 'done' });
    await state.save();
    expect(store.get(state.threadId)?.messages[1].error).toBeNull();
  });

  it('a late result clears the persisted marker', async () => {
    const state = seededState();
    state.attach();
    const threadA = state.threadId;
    const { store } = scriptThreadStore();
    store.set(threadA, { id: threadA, title: 'A', createdAt: 1, messages: [] });
    let sendSeq = 0;
    mock()
      .respondWith('send_request', () => ({ requestId: `r-${++sendSeq}` }))
      .respond('cancel_request', undefined)
      .respond('get_cwd', undefined);

    const send1 = state.sendUserMessage('p1');
    await vi.waitFor(() => expect(state.pendingCount).toBe(1));
    await send1;
    mock().emit('backend://delta', { requestId: 'r-1', threadId: threadA, text: 'Hel' });
    flushSync();

    const send2 = state.sendUserMessage('p2');
    await vi.waitFor(() => expect(state.pendingCount).toBe(1));
    await send2;
    await vi.waitFor(() => {
      expect(store.get(threadA)?.messages[1].error?.code).toBe('superseded');
    });

    // The authoritative answer for the superseded request lands: the marker
    // goes and the recovered content replaces the partial on disk too.
    mock().emit('backend://result', {
      requestId: 'r-1', threadId: threadA, content: 'Hello, world.',
    });
    flushSync();

    await vi.waitFor(() => {
      const stored = store.get(threadA)?.messages[1];
      expect(stored?.error).toBeNull();
      expect(stored?.content).toBe('Hello, world.');
    });
    expect(state.messages[1].error).toBeUndefined();
  });

  it('a reopened thread whose stored message has no error key rehydrates without one', async () => {
    const state = seededState();
    state.attach();
    const { store } = scriptThreadStore();
    store.set('thread-old', {
      id: 'thread-old',
      title: 'Old',
      createdAt: 1,
      messages: [{ id: 'm-old', role: 'assistant', content: 'plain answer' }],
    });

    await state.openThread('thread-old');
    expect(state.messages).toHaveLength(1);
    expect(state.messages[0].content).toBe('plain answer');
    expect(state.messages[0].error).toBeUndefined();
  });
});

describe('Dock persistence in the snapshot', () => {
  it('persists the dock snapshot with the thread and restores it after a restart', async () => {
    const state = seededState({ toolEvents: true, subagents: true });
    state.attach();
    await vi.waitFor(() => expect(state.toolEventsEnabled && state.subagentsEnabled).toBe(true));
    const threadA = state.threadId;
    const { store } = scriptThreadStore();
    store.set(threadA, {
      id: threadA, title: 'A', createdAt: 1,
      messages: [{ id: 'ma-u', role: 'user', content: 'read it' }],
    });
    mock().respond('send_request', { requestId: 'r-dock' }).respond('get_cwd', undefined);

    const send = state.sendUserMessage('read it');
    await vi.waitFor(() => expect(state.pendingCount).toBe(1));
    mock().emit('backend://tool_event', {
      requestId: 'r-dock', threadId: threadA, phase: 'start', name: 'read_file',
      toolCallId: 'call-main', args: { file_path: '/tmp/a.txt' },
    });
    mock().emit('backend://tool_event', {
      requestId: 'r-dock', threadId: threadA, phase: 'end', name: 'read_file',
      toolCallId: 'call-main', ok: true, resultPreview: 'contents',
    });
    mock().emit('backend://agent_event', {
      requestId: 'r-dock', threadId: threadA, event: 'started', active: 1,
      id: 'sa-1', name: 'glm-5.3-flash',
    });
    mock().emit('backend://tool_event', {
      requestId: 'r-dock', threadId: threadA, phase: 'start', name: 'grep',
      toolCallId: 'call-sub', subagentId: 'sa-1',
    });
    mock().emit('backend://tool_event', {
      requestId: 'r-dock', threadId: threadA, phase: 'end', name: 'grep',
      toolCallId: 'call-sub', subagentId: 'sa-1', ok: true, resultPreview: 'match',
    });
    mock().emit('backend://agent_event', {
      requestId: 'r-dock', threadId: threadA, event: 'finished', active: 0,
      id: 'sa-1', name: 'glm-5.3-flash',
    });
    mock().emit('backend://result', { requestId: 'r-dock', threadId: threadA, content: 'done' });
    await send;

    // The snapshot carries the main tool row and the subagent row with its
    // nested call, times included.
    const stored = store.get(threadA);
    const tools = stored?.dock?.tools ?? [];
    expect(tools).toHaveLength(1);
    expect(tools[0]).toMatchObject({
      id: 'call-main', requestId: 'r-dock', name: 'read_file',
      state: 'done', ok: true, resultPreview: 'contents',
    });
    expect(tools[0].endedAt).toEqual(expect.any(Number));
    expect(tools[0].expiresAt).toBe((tools[0].endedAt ?? 0) + DOCK_TTL_MS);
    const subs = stored?.dock?.subs ?? [];
    expect(subs).toHaveLength(1);
    expect(subs[0].id).toBe('sa-1');
    expect(subs[0].tag.startsWith('sa-')).toBe(true);
    expect(subs[0].calls.map((row) => row.id)).toEqual(['call-sub']);

    // A fresh state over the same store (an app restart) reopens the thread:
    // the rows come back with their tags and their own countdown.
    const reopened = new ChatState();
    await reopened.openThread(threadA);
    flushSync();
    expect(reopened.dock.tools).toHaveLength(1);
    expect(reopened.dock.tools[0]).toMatchObject({
      id: 'call-main', state: 'done', ok: true,
      endedAt: tools[0].endedAt, expiresAt: tools[0].expiresAt,
    });
    expect(reopened.dock.subs).toHaveLength(1);
    expect(reopened.dock.subs[0]).toMatchObject({
      id: 'sa-1', tag: subs[0].tag, state: 'done',
      endedAt: subs[0].endedAt, expiresAt: subs[0].expiresAt,
    });
    expect(reopened.dock.subs[0].calls.map((row) => row.id)).toEqual(['call-sub']);
  });

  it('reopening a thread whose dock row was left running shows it stale in its countdown', async () => {
    const state = seededState();
    state.attach();
    const { store } = scriptThreadStore();
    const T = Date.now();
    store.set('thread-stale', {
      id: 'thread-stale', title: 'Stale', createdAt: 1, updatedAt: T, messages: [],
      dock: {
        tools: [
          { id: 'c-dead', requestId: 'r-dead', name: 'bash', state: 'running', startedAt: T - 500 },
        ],
        subs: [
          {
            id: 'sa-1', tag: 'sa-sa-1', requestId: 'r-dead', name: 'researcher',
            model: 'glm-5.3-flash', state: 'running', startedAt: T - 500, calls: [],
          },
        ],
      },
    });
    mock().respond('get_cwd', undefined);

    await state.openThread('thread-stale');
    flushSync();
    expect(state.dock.tools).toHaveLength(1);
    expect(state.dock.tools[0]).toMatchObject({
      id: 'c-dead', state: 'stale', startedAt: T - 500,
      endedAt: T, expiresAt: T + DOCK_TTL_MS,
    });
    expect(state.dock.subs).toHaveLength(1);
    expect(state.dock.subs[0]).toMatchObject({
      id: 'sa-1', state: 'stale', endedAt: T, expiresAt: T + DOCK_TTL_MS,
    });
    // A stale row claims no live work and is not counted by the legacy panel.
    expect(state.activeTool).toBeNull();
    expect(state.workingStatus('thread-stale')).toBeNull();
    expect(state.subagentSummary).toEqual({ running: 0, done: 0, error: 0 });
    expect(state.subagentRows).toEqual([]);

    state.expireDockRows(T + DOCK_TTL_MS);
    expect(state.dock.tools).toEqual([]);
    expect(state.dock.subs).toEqual([]);
  });

  it('switching back to a thread with live rows keeps them live', async () => {
    const state = seededState({ toolEvents: true });
    state.attach();
    await vi.waitFor(() => expect(state.toolEventsEnabled).toBe(true));
    const threadA = state.threadId;
    const { store } = scriptThreadStore();
    store.set(threadA, { id: threadA, title: 'A', createdAt: 1, messages: [] });
    store.set('thread-b', { id: 'thread-b', title: 'B', createdAt: 2, messages: [] });
    mock().respond('send_request', { requestId: 'r-live' }).respond('get_cwd', undefined);

    const send = state.sendUserMessage('go');
    await vi.waitFor(() => expect(state.pendingCount).toBe(1));
    mock().emit('backend://tool_event', {
      requestId: 'r-live', threadId: threadA, phase: 'start', name: 'bash', toolCallId: 'c-live',
    });
    flushSync();
    expect(state.dock.tools.map((row) => [row.id, row.state])).toEqual([['c-live', 'running']]);

    // A mid-turn save of the thread carries the still-running row.
    store.set(threadA, {
      ...(store.get(threadA) as StoredThread),
      updatedAt: Date.now(),
      dock: {
        tools: [
          {
            id: 'c-live', requestId: 'r-live', name: 'bash',
            state: 'running', startedAt: Date.now() - 100,
          },
        ],
        subs: [],
      },
    });

    await state.openThread('thread-b');
    await state.openThread(threadA);
    flushSync();

    // The in-memory record is the fresher copy: the row stays running, shows
    // up once, and the snapshot's copy is not added as a second row.
    expect(state.dock.tools.map((row) => [row.id, row.state])).toEqual([['c-live', 'running']]);
    expect(state.dock.tools[0].endedAt).toBeUndefined();
    expect(state.dock.tools[0].expiresAt).toBeUndefined();
    expect(state.dock.subs).toEqual([]);

    mock().emit('backend://result', { requestId: 'r-live', threadId: threadA, content: 'done' });
    await send;
  });

  it('writes a background turn dock into its own thread snapshot', async () => {
    const state = seededState({ toolEvents: true });
    state.attach();
    await vi.waitFor(() => expect(state.toolEventsEnabled).toBe(true));
    const threadA = state.threadId;
    const { store } = scriptThreadStore();
    store.set(threadA, { id: threadA, title: 'Alpha', createdAt: 1, messages: [] });
    store.set('thread-b', { id: 'thread-b', title: 'Beta', createdAt: 2, messages: [] });
    mock().respond('send_request', { requestId: 'r-bg-dock' }).respond('get_cwd', undefined);

    const send = state.sendUserMessage('run it');
    await vi.waitFor(() => expect(state.pendingCount).toBe(1));
    mock().emit('backend://tool_event', {
      requestId: 'r-bg-dock', threadId: threadA, phase: 'start', name: 'bash', toolCallId: 'c-bg',
    });
    mock().emit('backend://tool_event', {
      requestId: 'r-bg-dock', threadId: threadA, phase: 'end', name: 'bash',
      toolCallId: 'c-bg', ok: true, resultPreview: 'ok',
    });
    // The view moves to another chat before the turn finishes: the terminal
    // frame goes through the background persist round trip.
    await state.openThread('thread-b');
    mock().emit('backend://result', { requestId: 'r-bg-dock', threadId: threadA, content: 'done' });
    await send;

    await vi.waitFor(() => expect(store.get(threadA)?.dock?.tools ?? []).toHaveLength(1));
    expect(store.get(threadA)?.dock?.tools[0]).toMatchObject({
      id: 'c-bg', name: 'bash', state: 'done', ok: true, resultPreview: 'ok',
    });
    // The open thread's snapshot is untouched by the other thread's rows.
    expect(store.get('thread-b')?.dock ?? null).toBeNull();
  });
});

describe('Late tool events after the request left pending', () => {
  it('reattaches an end event that arrived after the terminal frame', async () => {
    const state = seededState({ toolEvents: true });
    state.attach();
    await vi.waitFor(() => expect(state.toolEventsEnabled).toBe(true));
    const threadA = state.threadId;
    const { store } = scriptThreadStore();
    mock().respond('send_request', { requestId: 'r-late-end' }).respond('get_cwd', undefined);

    await state.sendUserMessage('run it');
    await vi.waitFor(() => expect(state.pendingCount).toBe(1));
    mock().emit('backend://tool_event', {
      requestId: 'r-late-end', threadId: threadA, phase: 'start', name: 'sleep', args: { s: 7 },
    });
    // The terminal frame is processed first (the bridge pumps tool_event and
    // result through separate tasks, so the end frame can land behind it).
    mock().emit('backend://result', { requestId: 'r-late-end', threadId: threadA, content: 'done' });
    await vi.waitFor(() => expect(state.pendingCount).toBe(0));
    mock().emit('backend://tool_event', {
      requestId: 'r-late-end', threadId: threadA, phase: 'end', name: 'sleep', ok: true, resultPreview: 'zzz',
    });

    const assistant = state.messages.find((m) => m.role === 'assistant');
    expect(assistant?.toolCalls?.[0]).toMatchObject({ running: false, ok: true, resultPreview: 'zzz' });
    // The dock row is correct on its own terms, message or not.
    expect(state.dockFor(threadA).tools).toHaveLength(1);
    expect(state.dockFor(threadA).tools[0]).toMatchObject({
      name: 'sleep',
      state: 'done',
      ok: true,
      resultPreview: 'zzz',
    });
    // The late outcome reaches the snapshot instead of persisting a phantom
    // running call (which a chat switch would then rehydrate).
    await state.save();
    expect(store.get(threadA)?.messages[1].toolCalls?.[0]).toMatchObject({
      running: false,
      ok: true,
      resultPreview: 'zzz',
    });
  });

  it('reattaches a whole tool call reordered behind the terminal frame', async () => {
    const state = seededState({ toolEvents: true });
    state.attach();
    await vi.waitFor(() => expect(state.toolEventsEnabled).toBe(true));
    const threadA = state.threadId;
    const { store } = scriptThreadStore();
    mock().respond('send_request', { requestId: 'r-late-call' }).respond('get_cwd', undefined);

    await state.sendUserMessage('two calls');
    await vi.waitFor(() => expect(state.pendingCount).toBe(1));
    mock().emit('backend://tool_event', {
      requestId: 'r-late-call', threadId: threadA, phase: 'start', name: 'read_file', args: { p: 1 },
    });
    mock().emit('backend://tool_event', {
      requestId: 'r-late-call', threadId: threadA, phase: 'end', name: 'read_file', ok: true,
    });
    mock().emit('backend://result', { requestId: 'r-late-call', threadId: threadA, content: 'done' });
    await vi.waitFor(() => expect(state.pendingCount).toBe(0));
    // The second call's frames both arrive behind the result frame: the call
    // must still render (and persist), not vanish with the next chat switch.
    mock().emit('backend://tool_event', {
      requestId: 'r-late-call', threadId: threadA, phase: 'start', name: 'grep', args: { q: 'x' },
    });
    mock().emit('backend://tool_event', {
      requestId: 'r-late-call', threadId: threadA, phase: 'end', name: 'grep', ok: false, resultPreview: 'boom',
    });

    const assistant = state.messages.find((m) => m.role === 'assistant');
    expect(assistant?.toolCalls).toHaveLength(2);
    expect(assistant?.toolCalls?.[1]).toMatchObject({ name: 'grep', running: false, ok: false });
    // The dock rows carry the same two calls in arrival order, the reordered
    // one dead-reckoned then corrected by its end frame.
    expect(state.dockFor(threadA).tools.map((row) => [row.name, row.state])).toEqual([
      ['read_file', 'done'],
      ['grep', 'error'],
    ]);
    await state.save();
    expect(store.get(threadA)?.messages[1].toolCalls).toHaveLength(2);
    // And the round trip through a chat switch keeps both.
    store.set('thread-b', { id: 'thread-b', title: 'B', createdAt: 2, messages: [] });
    await state.openThread('thread-b');
    await state.openThread(threadA);
    expect(state.messages.find((m) => m.role === 'assistant')?.toolCalls).toHaveLength(2);
    expect(state.dockFor(threadA).tools).toHaveLength(2);
  });

  it('reattaches events of a request superseded by a newer send', async () => {
    const state = seededState({ toolEvents: true });
    state.attach();
    await vi.waitFor(() => expect(state.toolEventsEnabled).toBe(true));
    const threadA = state.threadId;
    scriptThreadStore();
    let sendSeq = 0;
    mock()
      .respondWith('send_request', () => ({ requestId: `r-seq-${sendSeq++}` }))
      .respond('get_cwd', undefined);

    await state.sendUserMessage('first');
    await vi.waitFor(() => expect(state.pendingCount).toBe(1));
    mock().emit('backend://tool_event', {
      requestId: 'r-seq-0', threadId: threadA, phase: 'start', name: 'sleep', args: { s: 7 },
    });
    // A new send supersedes the first request (its pending entry is dropped).
    await state.sendUserMessage('second');
    await vi.waitFor(() => expect(state.pendingCount).toBe(1));
    // The superseded turn's closing event arrives after the supersede: the
    // outcome must reach its message instead of parking forever. (Persisting
    // the superseded turn itself needs its terminal frame, which the pending
    // drop also swallows today; that gap is out of scope here.)
    mock().emit('backend://tool_event', {
      requestId: 'r-seq-0', threadId: threadA, phase: 'end', name: 'sleep', ok: true, resultPreview: 'zzz',
    });

    const first = state.messages.find((m) => m.role === 'assistant');
    expect(first?.toolCalls?.[0]).toMatchObject({ running: false, ok: true, resultPreview: 'zzz' });
    // The dock row of the superseded turn was dead-reckoned as failed and the
    // late end corrected it in place: one row, terminal, no duplicate.
    expect(state.dockFor(threadA).tools).toHaveLength(1);
    expect(state.dockFor(threadA).tools[0]).toMatchObject({
      requestId: 'r-seq-0',
      state: 'done',
      ok: true,
      resultPreview: 'zzz',
    });
    // The second (superseding) turn is untouched.
    const second = state.messages.filter((m) => m.role === 'assistant')[1];
    expect(second?.toolCalls ?? []).toHaveLength(0);
  });

  it('persists a late outcome of a background turn that already saved', async () => {
    const state = seededState({ toolEvents: true });
    state.attach();
    await vi.waitFor(() => expect(state.toolEventsEnabled).toBe(true));
    const threadA = state.threadId;
    const { store } = scriptThreadStore();
    mock().respond('send_request', { requestId: 'r-bg' }).respond('get_cwd', undefined);

    await state.sendUserMessage('long turn');
    await vi.waitFor(() => expect(state.pendingCount).toBe(1));
    mock().emit('backend://tool_event', {
      requestId: 'r-bg', threadId: threadA, phase: 'start', name: 'sleep', args: { s: 7 },
    });
    // Switch away; the turn settles in the background and is persisted.
    store.set('thread-b', { id: 'thread-b', title: 'B', createdAt: 2, messages: [] });
    await state.openThread('thread-b');
    mock().emit('backend://result', { requestId: 'r-bg', threadId: threadA, content: 'woke' });
    await vi.waitFor(() => {
      const stored = store.get(threadA);
      expect(stored?.messages.some((m) => m.role === 'assistant' && m.content === 'woke')).toBe(true);
    });
    // The lagged end frame lands after that save: the stored entry must be
    // overlaid with the settled outcome.
    mock().emit('backend://tool_event', {
      requestId: 'r-bg', threadId: threadA, phase: 'end', name: 'sleep', ok: true, resultPreview: 'zzz',
    });
    // The background thread's own dock record carries the settled row, even
    // though its message is no longer in memory.
    expect(state.dockFor(threadA).tools[0]).toMatchObject({
      name: 'sleep',
      state: 'done',
      ok: true,
      resultPreview: 'zzz',
    });
    await vi.waitFor(() => {
      const storedCall = store.get(threadA)?.messages.find((m) => m.role === 'assistant')?.toolCalls?.[0];
      expect(storedCall).toMatchObject({ running: false, ok: true, resultPreview: 'zzz' });
    });
    // Reopening the thread shows the settled call, not a phantom running one.
    await state.openThread(threadA);
    expect(state.messages.find((m) => m.role === 'assistant')?.toolCalls?.[0]).toMatchObject({
      running: false,
      ok: true,
    });
  });

  it('a late tool event does not erase the stored error of a background turn', async () => {
    const state = seededState({ toolEvents: true });
    state.attach();
    await vi.waitFor(() => expect(state.toolEventsEnabled).toBe(true));
    const threadA = state.threadId;
    const { store } = scriptThreadStore();
    mock().respond('send_request', { requestId: 'r-bg-err' }).respond('get_cwd', undefined);

    await state.sendUserMessage('long turn');
    await vi.waitFor(() => expect(state.pendingCount).toBe(1));
    mock().emit('backend://tool_event', {
      requestId: 'r-bg-err', threadId: threadA, phase: 'start', name: 'sleep', args: { s: 7 },
    });
    // Switch away: the failure settles the background turn and persists it.
    store.set('thread-b', { id: 'thread-b', title: 'B', createdAt: 2, messages: [] });
    await state.openThread('thread-b');
    mock().emit('backend://error', {
      requestId: 'r-bg-err', threadId: threadA, code: 'cancelled', message: 'Request cancelled.',
    });
    await vi.waitFor(() => {
      const stored = store
        .get(threadA)
        ?.messages.find((m) => m.role === 'assistant' && m.error?.code === 'cancelled');
      expect(stored).toBeDefined();
    });

    // The lagged end frame lands after that save: the load-modify-save over
    // the stored message must keep the marker it does not manage.
    mock().emit('backend://tool_event', {
      requestId: 'r-bg-err', threadId: threadA, phase: 'end', name: 'sleep', ok: true, resultPreview: 'zzz',
    });
    await vi.waitFor(() => {
      const storedCall = store.get(threadA)?.messages.find((m) => m.role === 'assistant')?.toolCalls?.[0];
      expect(storedCall).toMatchObject({ running: false, ok: true, resultPreview: 'zzz' });
    });
    const stored = store.get(threadA)?.messages.find((m) => m.role === 'assistant');
    expect(stored?.error).toEqual({ code: 'cancelled', message: 'Request cancelled.' });
  });

  it('keeps events of unknown requests parked instead of misattributing them', async () => {
    const state = seededState({ toolEvents: true });
    state.attach();
    await vi.waitFor(() => expect(state.toolEventsEnabled).toBe(true));
    const threadA = state.threadId;
    scriptThreadStore();
    mock().respond('send_request', { requestId: 'r-mine' }).respond('get_cwd', undefined);

    await state.sendUserMessage('mine');
    await vi.waitFor(() => expect(state.pendingCount).toBe(1));
    // A subagent-internal request id this shell never submitted: no
    // correlation exists, so the event must not land on an arbitrary message.
    mock().emit('backend://tool_event', {
      requestId: 'sub-internal-1', threadId: threadA, phase: 'start', name: 'sleep', args: {},
    });
    const mine = state.messages.find((m) => m.role === 'assistant');
    expect(mine?.toolCalls ?? []).toHaveLength(0);
    // The dock still keeps the row: a call with no subagent id is a real
    // parent-level call and never gets dropped on the floor.
    expect(state.dockFor(threadA).tools).toHaveLength(1);
    expect(state.dockFor(threadA).tools[0]).toMatchObject({
      requestId: 'sub-internal-1',
      name: 'sleep',
      state: 'running',
    });
  });
});

describe('Subagent-only activity and background continuation answers', () => {
  /** Wire-faithful `agent_event` frame. */
  function agentEvent(
    threadId: string,
    event: 'started' | 'finished',
    active: number,
    extra: { total?: number; name?: string; id?: string } = {},
  ): AgentEventEvent {
    return { requestId: 'r-9', threadId, event, active, ...extra };
  }

  it('keeps the working status while only subagents run in the open thread', async () => {
    const state = seededState({ subagents: true });
    state.attach();
    await vi.waitFor(() => expect(state.subagentsEnabled).toBe(true));
    const threadId = state.threadId;

    // A subagent starts without a request in flight (the main turn already
    // settled): the thread is not idle while the row runs.
    mock().emit('backend://agent_event', agentEvent(threadId, 'started', 1, { total: 1, name: 'explore', id: 'a1' }));
    flushSync();
    expect(state.workingStatus(threadId)).toBe('working');

    // The authoritative zero-active retire ends the activity.
    mock().emit('backend://agent_event', agentEvent(threadId, 'finished', 0, { name: 'explore', id: 'a1' }));
    flushSync();
    expect(state.workingStatus(threadId)).toBeNull();
  });

  it('keeps the working status on a background thread whose stashed subagents run', async () => {
    const state = seededState({ subagents: true });
    state.attach();
    await vi.waitFor(() => expect(state.subagentsEnabled).toBe(true));
    const threadA = state.threadId;
    mock().emit('backend://agent_event', agentEvent(threadA, 'started', 1, { total: 1, name: 'explore', id: 'a1' }));
    flushSync();

    mock()
      .respond('thread_load', {
        id: 'thread-b',
        title: 'Other',
        createdAt: 1,
        messages: [],
        lastModel: null,
      })
      .respond('get_cwd', undefined);
    await state.openThread('thread-b');
    // The stashed panel keeps the row alive in the background, so thread A
    // still reads as working.
    expect(state.workingStatus(threadA)).toBe('working');

    // The zero-active retire drops the stash: nothing is live anymore.
    mock().emit('backend://agent_event', agentEvent(threadA, 'finished', 0, { name: 'explore', id: 'a1' }));
    expect(state.workingStatus(threadA)).toBeNull();
  });

  it('persists and renders a background continuation answer for a thread that is not open', async () => {
    const state = seededState();
    state.attach();
    const threadA = state.threadId;
    const { store } = scriptThreadStore();
    store.set(threadA, {
      id: threadA,
      title: 'A',
      createdAt: 1,
      messages: [{ id: 'ma-u', role: 'user', content: 'hello' }],
    });
    store.set('thread-b', {
      id: 'thread-b',
      title: 'B',
      createdAt: 2,
      messages: [{ id: 'mb-u', role: 'user', content: 'other' }],
    });
    mock().respondWith('thread_list', () => [
      {
        id: threadA,
        title: 'A',
        createdAt: 1,
        updatedAt: 2,
        messageCount: store.get(threadA)?.messages.length ?? 0,
      },
    ]);

    await state.openThread(threadA);
    await state.openThread('thread-b');

    // The continuation answer lands while thread A is in the background.
    mock().emit('backend://message', { threadId: threadA, content: 'continuation answer', model: 'glm-5.3-flash' });
    await vi.waitFor(() => {
      const storedA = store.get(threadA);
      expect(storedA?.messages.map((m) => m.content)).toEqual(['hello', 'continuation answer']);
    });

    // The sidebar list refresh rode the same save: the row's message count
    // grew past its last-seen baseline, which is the unread marker.
    await vi.waitFor(() => {
      expect(threads.list.find((t) => t.id === threadA)?.messageCount).toBe(2);
    });

    // Back to A: the answer is rendered like any stored message.
    await state.openThread(threadA);
    expect(state.messages.map((m) => [m.role, m.content])).toEqual([
      ['user', 'hello'],
      ['assistant', 'continuation answer'],
    ]);
    expect(state.messages[1].streaming).toBe(false);
  });
});

describe('Prompt dispatch pinned across a mid-save switch', () => {
  it('dispatches the prompt to the thread it was typed into, not the newly open one', async () => {
    const state = seededState();
    state.attach();
    const threadA = state.threadId;
    const { store } = scriptThreadStore();
    store.set(threadA, {
      id: threadA, title: 'Alpha', createdAt: 1, messages: [],
    });
    store.set('thread-b', {
      id: 'thread-b', title: 'Beta', createdAt: 2, messages: [],
    });

    // Hold the snapshot save reply: the switch must land while it is in
    // flight (the exact window where `this.threadId` used to be read again).
    let releaseSave: (value: ThreadMeta) => void = () => {};
    const saveGate = new Promise<ThreadMeta>((resolve) => {
      releaseSave = resolve;
    });
    mock()
      .respondWith('thread_save', (args) => {
        const thread = (args as { thread: StoredThread }).thread;
        store.set(thread.id, jsonClone(thread));
        return saveGate;
      })
      .respondWith('thread_load', (args) => {
        const id = (args as { threadId: string }).threadId;
        const stored = store.get(id);
        if (!stored) throw Object.assign(new Error('not found'), { code: 'not_found' });
        return jsonClone(stored);
      })
      .respond('send_request', { requestId: 'r-mid' })
      .respond('get_cwd', undefined);

    // The user picked a model for A before sending: the dispatch must carry
    // it, never the incoming thread's (restored, different) selection.
    state.model = 'model-a';

    const send = state.sendUserMessage('go');
    // The save is in flight: switch to B before releasing it.
    await state.openThread('thread-b');
    expect(state.threadId).toBe('thread-b');
    releaseSave({ id: threadA, title: 'Alpha', createdAt: 1, updatedAt: 2, messageCount: 2 });

    const accepted = await send;
    expect(accepted).toBe(true);

    // The dispatch went to A: the captured id and model, never B's state.
    const invoke = mock()
      .invocations.filter((i) => i.cmd === 'send_request')
      .pop();
    expect(invoke?.args).toMatchObject({ prompt: 'go', threadId: threadA, model: 'model-a' });
    // One correlation stays live (on A, proven by the background persistence
    // below: `persistBackgroundTurn` only runs for a non-open thread's
    // entry), and B's view is not flagged in flight.
    expect(state.pendingCount).toBe(1);
    expect(state.inFlight).toBe(false);

    // The turn finished while A stayed in the background: the answer is
    // persisted on A (the background flow), not lost with the rehydrated view.
    mock().emit('backend://result', {
      requestId: 'r-mid',
      threadId: threadA,
      content: 'answered on A',
    });
    await vi.waitFor(() => {
      const storedA = store.get(threadA);
      expect(storedA?.messages.map((m) => m.content)).toEqual(['go', 'answered on A']);
    });

    // Back to A: the turn renders like any other completed one.
    await state.openThread(threadA);
    expect(state.messages.map((m) => [m.role, m.content, m.streaming])).toEqual([
      ['user', 'go', false],
      ['assistant', 'answered on A', false],
    ]);
    expect(state.inFlight).toBe(false);
  });
});

describe('Prompt dispatch pinned across a mid-send switch', () => {
  it('lands the turn on the thread it was started on when the user switches during send_request', async () => {
    const state = seededState();
    state.attach();
    const threadA = state.threadId;
    const { store } = scriptThreadStore();
    store.set(threadA, {
      id: threadA, title: 'Alpha', createdAt: 1, messages: [],
    });
    store.set('thread-b', {
      id: 'thread-b', title: 'Beta', createdAt: 2,
      messages: [{ id: 'mb-1', role: 'user', content: 'beta question' }],
    });

    // Hold the send_request acknowledgement: the thread switch lands while
    // the dispatch round trip is in flight.
    let releaseAck: (value: { requestId: string }) => void = () => {};
    const ackGate = new Promise<{ requestId: string }>((resolve) => {
      releaseAck = resolve;
    });
    mock()
      .respondWith('send_request', () => ackGate)
      .respond('get_cwd', undefined);

    const send = state.sendUserMessage('from alpha');
    await vi.waitFor(() =>
      expect(mock().invocations.some((i) => i.cmd === 'send_request')).toBe(true),
    );
    await state.openThread('thread-b');
    expect(state.threadId).toBe('thread-b');
    expect(state.messages.map((m) => m.content)).toEqual(['beta question']);
    releaseAck({ requestId: 'r-send-switch' });
    await expect(send).resolves.toBe(true);

    // The dispatch targeted A and the open view (B) was not retargeted.
    const invoke = mock().invocations.filter((i) => i.cmd === 'send_request').pop();
    expect(invoke?.args).toMatchObject({ prompt: 'from alpha', threadId: threadA });
    expect(state.threadId).toBe('thread-b');
    expect(state.messages.map((m) => m.content)).toEqual(['beta question']);

    // The turn's answer lands on A, never in the open B snapshot.
    mock().emit('backend://result', {
      requestId: 'r-send-switch',
      threadId: threadA,
      content: 'answer for alpha',
    });
    await vi.waitFor(() => {
      const storedA = store.get(threadA);
      expect(storedA?.messages.map((m) => m.content)).toEqual(['from alpha', 'answer for alpha']);
    });
    expect(store.get('thread-b')?.messages.map((m) => m.content)).toEqual(['beta question']);

    await state.openThread(threadA);
    expect(state.messages.map((m) => [m.role, m.content])).toEqual([
      ['user', 'from alpha'],
      ['assistant', 'answer for alpha'],
    ]);
  });
});

describe('Background message without a thread id', () => {
  it('does not write an untagged background answer into the open thread', async () => {
    const state = seededState();
    state.attach();
    const threadA = state.threadId;
    const { store } = scriptThreadStore();
    store.set(threadA, {
      id: threadA, title: 'Alpha', createdAt: 1, messages: [],
    });
    store.set('thread-b', {
      id: 'thread-b', title: 'Beta', createdAt: 2, messages: [],
    });
    mock().respond('send_request', { requestId: 'r-bg' }).respond('get_cwd', undefined);

    // A live turn runs on A: send, then move the view to B while it runs.
    const send = state.sendUserMessage('hello');
    await vi.waitFor(() => expect(state.pendingCount).toBe(1));
    mock().emit('backend://delta', { requestId: 'r-bg', threadId: threadA, text: 'Hel' });
    flushSync();
    await state.openThread('thread-b');
    expect(state.threadId).toBe('thread-b');
    expect(state.messages).toHaveLength(0);

    // An untagged background frame arrives (no thread id): the origin cannot
    // be identified, so it must not land in whatever thread is open.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      mock().emit('backend://message', { content: 'stray answer' });
      flushSync();

      expect(state.messages).toHaveLength(0);
      const savedB = store.get('thread-b');
      expect(savedB?.messages ?? []).toHaveLength(0);
      // The drop is diagnosable, not silent.
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }

    // The tagged path is unchanged: A's real answer still lands on A.
    mock().emit('backend://result', {
      requestId: 'r-bg',
      threadId: threadA,
      content: 'Hello, world.',
    });
    await send;
    await vi.waitFor(() => {
      const savedA = store.get(threadA);
      expect(savedA?.messages.map((m) => m.content)).toEqual(['hello', 'Hello, world.']);
    });
    await state.openThread(threadA);
    expect(state.messages.map((m) => [m.role, m.content, m.streaming])).toEqual([
      ['user', 'hello', false],
      ['assistant', 'Hello, world.', false],
    ]);
    expect(state.inFlight).toBe(false);
  });
});

describe('openThread staleness guard (rapid clicks)', () => {
  it('keeps the second fast click and the row appended while its load was in flight', async () => {
    const state = seededState();
    state.attach();
    const { store } = scriptThreadStore();
    store.set('thread-b', {
      id: 'thread-b', title: 'Beta', createdAt: 2,
      messages: [{ id: 'mb-1', role: 'user', content: 'beta question' }],
    });
    store.set('thread-c', {
      id: 'thread-c', title: 'Gamma', createdAt: 3,
      messages: [{ id: 'mc-1', role: 'user', content: 'gamma question' }],
    });

    // Hold the first load (B): the second click (C) resolves first.
    let releaseB: (value: StoredThread) => void = () => {};
    const loadB = new Promise<StoredThread>((resolve) => {
      releaseB = resolve;
    });
    let heldB = true;
    mock()
      .respondWith('thread_load', (args) => {
        const id = (args as { threadId: string }).threadId;
        // Only the first load of B (the one started by the first click) is
        // held back; later loads read the store.
        if (id === 'thread-b' && heldB) {
          heldB = false;
          return loadB;
        }
        const stored = store.get(id);
        if (!stored) throw Object.assign(new Error('not found'), { code: 'not_found' });
        return jsonClone(stored);
      })
      .respondWith('thread_save', (args) => {
        const thread = (args as { thread: StoredThread }).thread;
        store.set(thread.id, jsonClone(thread));
        return {
          id: thread.id,
          title: thread.title,
          createdAt: thread.createdAt ?? 0,
          updatedAt: thread.updatedAt ?? 0,
          messageCount: thread.messages.length,
        };
      })
      .respond('get_cwd', undefined);

    const first = state.openThread('thread-b');
    // A background message is appended to B's stash while the slower load of
    // B is still in flight (a row the discarded run must not consume).
    mock().emit('backend://message', { threadId: 'thread-b', content: 'appended row' });
    const second = state.openThread('thread-c');
    await second;
    expect(state.threadId).toBe('thread-c');
    releaseB(jsonClone(store.get('thread-b') as StoredThread));
    await first;
    // The stale load (B) resolves last but must not flip the view back.
    expect(state.threadId).toBe('thread-c');
    expect(state.messages.map((m) => m.content)).toEqual(['gamma question']);
    // The appended row survived in the stash: reopening B shows it.
    await state.openThread('thread-b');
    expect(state.threadId).toBe('thread-b');
    expect(state.messages.map((m) => m.content)).toEqual(['beta question', 'appended row']);
  });
});

describe('Background turn persistence serialization', () => {
  it('never loses a background message when two frames arrive in one tick', async () => {
    const state = seededState();
    state.attach();
    const threadA = state.threadId;
    const { store } = scriptThreadStore();
    store.set(threadA, {
      id: threadA,
      title: 'Alpha',
      createdAt: 1,
      messages: [{ id: 'ma-u', role: 'user', content: 'hello' }],
    });
    store.set('thread-b', { id: 'thread-b', title: 'Beta', createdAt: 2, messages: [] });
    mock().respond('get_cwd', undefined);
    await state.openThread('thread-b');

    // Hold the first background save so the second frame arrives while it is
    // still in flight: an unserialized pair of runs would both read the same
    // base and the slower (older) run would write its array last.
    let releaseSave: () => void = () => {};
    const saveGate = new Promise<void>((resolve) => {
      releaseSave = resolve;
    });
    let saveCount = 0;
    mock().respondWith('thread_save', async (args) => {
      const thread = (args as { thread: StoredThread }).thread;
      saveCount++;
      const write = {
        id: thread.id,
        title: thread.title,
        createdAt: thread.createdAt ?? 0,
        updatedAt: thread.updatedAt ?? 0,
        messageCount: thread.messages.length,
      };
      if (saveCount === 1) await saveGate;
      store.set(thread.id, jsonClone(thread));
      return write;
    });

    mock().emit('backend://message', { threadId: threadA, content: 'first bg' });
    await vi.waitFor(() => expect(saveCount).toBe(1));
    mock().emit('backend://message', { threadId: threadA, content: 'second bg' });
    // Let the second frame's persistence reach the transport: with the lock
    // it stays queued behind the held save, without it the second save runs
    // now and the released first save would overwrite it with the stale array.
    await new Promise((resolve) => setTimeout(resolve, 0));

    releaseSave();
    await vi.waitFor(() => {
      expect(store.get(threadA)?.messages.map((m) => m.content)).toEqual([
        'hello',
        'first bg',
        'second bg',
      ]);
    });
    // Let any queued save settle: the final snapshot still carries both.
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(store.get(threadA)?.messages.map((m) => m.content)).toEqual([
      'hello',
      'first bg',
      'second bg',
    ]);
  });
});

describe('Superseded turns settle instead of orphaning', () => {
  /** Common wiring: two scripted request ids and a second thread to switch to. */
  function scriptSupersede(): {
    state: ChatState;
    threadA: string;
    store: Map<string, StoredThread>;
  } {
    const state = seededState();
    state.attach();
    const threadA = state.threadId;
    const { store } = scriptThreadStore();
    store.set('thread-b', { id: 'thread-b', title: 'B', createdAt: 2, messages: [] });
    let sendSeq = 0;
    mock().respondWith('send_request', () => ({ requestId: `r-${++sendSeq}` }));
    return { state, threadA, store };
  }

  it('keeps the final message order when the second prompt supersedes a streaming answer', async () => {
    const { state, threadA } = scriptSupersede();

    const send1 = state.sendUserMessage('p1');
    await vi.waitFor(() => expect(state.pendingCount).toBe(1));
    await send1;
    // Second prompt while the first answer still streams: supersedes r-1.
    const send2 = state.sendUserMessage('p2');
    await vi.waitFor(() => expect(state.pendingCount).toBe(1));
    await send2;

    // Switch away and back while the second answer still streams.
    await state.openThread('thread-b');
    await state.openThread(threadA);

    // The late answers land in their own placeholders.
    mock().emit('backend://result', { requestId: 'r-1', threadId: threadA, content: 'first answer' });
    mock().emit('backend://result', { requestId: 'r-2', threadId: threadA, content: 'second answer' });
    flushSync();
    expect(state.messages.map((m) => [m.role, m.content])).toEqual([
      ['user', 'p1'],
      ['assistant', 'first answer'],
      ['user', 'p2'],
      ['assistant', 'second answer'],
    ]);
    expect(state.messages.every((m) => !m.streaming)).toBe(true);
    // The supersede marker retires once the authoritative answer lands.
    expect(state.messages[1].error).toBeUndefined();
    expect(state.messages[3].error).toBeUndefined();
  });

  it('recovers the superseded answer through the retained correlation, deltas and result included', async () => {
    const { state, threadA } = scriptSupersede();

    const send1 = state.sendUserMessage('p1');
    await vi.waitFor(() => expect(state.pendingCount).toBe(1));
    await send1;
    mock().emit('backend://delta', { requestId: 'r-1', threadId: threadA, text: 'Hel' });
    flushSync();
    expect(state.messages[1].content).toBe('Hel');

    const send2 = state.sendUserMessage('p2');
    await vi.waitFor(() => expect(state.pendingCount).toBe(1));
    await send2;
    flushSync();
    // Settled at supersede: the streamed partial stays in the bubble, the
    // spinner stops and the marker names the reason.
    expect(state.messages[1].streaming).toBe(false);
    expect(state.messages[1].content).toBe('Hel');
    expect(state.messages[1].error?.code).toBe('superseded');

    // r-1 keeps streaming backend-side: the deltas follow the correlation.
    mock().emit('backend://delta', { requestId: 'r-1', threadId: threadA, text: 'lo' });
    flushSync();
    expect(state.messages[1].content).toBe('Hello');
    expect(state.orphanDeltaCount).toBe(0);

    // The terminal frame replaces the partial with the authoritative answer.
    mock().emit('backend://result', { requestId: 'r-1', threadId: threadA, content: 'Hello, world.' });
    flushSync();
    expect(state.messages[1].content).toBe('Hello, world.');
    expect(state.messages[1].streaming).toBe(false);
    expect(state.messages[1].error).toBeUndefined();
    expect(state.orphanDeltaCount).toBe(0);

    // The recovered answer survives a switch away and back.
    await state.openThread('thread-b');
    await state.openThread(threadA);
    mock().emit('backend://result', { requestId: 'r-2', threadId: threadA, content: 'second answer' });
    flushSync();
    expect(state.messages.map((m) => [m.role, m.content])).toEqual([
      ['user', 'p1'],
      ['assistant', 'Hello, world.'],
      ['user', 'p2'],
      ['assistant', 'second answer'],
    ]);
  });

  it('persists the superseded turn with the second prompt and parks no orphan deltas', async () => {
    const { state, threadA, store } = scriptSupersede();

    const send1 = state.sendUserMessage('p1');
    await vi.waitFor(() => expect(state.pendingCount).toBe(1));
    await send1;
    mock().emit('backend://delta', { requestId: 'r-1', threadId: threadA, text: 'Hel' });
    flushSync();

    const send2 = state.sendUserMessage('p2');
    await vi.waitFor(() => expect(state.pendingCount).toBe(1));
    await send2;
    // More r-1 deltas arrive after the supersede: they must not park.
    mock().emit('backend://delta', { requestId: 'r-1', threadId: threadA, text: 'lo' });
    flushSync();

    expect(state.messages[1].streaming).toBe(false);
    // The late delta recovers into the placeholder instead of parking.
    expect(state.messages[1].content).toBe('Hello');
    expect(state.orphanDeltaCount).toBe(0);
    // The snapshot after the second send carries the settled turn: the
    // superseded answer is no longer filtered out as a stuck placeholder.
    await vi.waitFor(() => {
      const stored = store.get(threadA);
      expect(stored?.messages.map((m) => m.content)).toEqual(['p1', 'Hel', 'p2']);
    });
  });

  it('cancels the superseded request so the backend stops computing it', async () => {
    const { state, threadA } = scriptSupersede();
    mock().respond('cancel_request', undefined);

    const send1 = state.sendUserMessage('p1');
    await vi.waitFor(() => expect(state.pendingCount).toBe(1));
    await send1;
    mock().emit('backend://delta', { requestId: 'r-1', threadId: threadA, text: 'Hel' });
    flushSync();

    const send2 = state.sendUserMessage('p2');
    await vi.waitFor(() => expect(state.pendingCount).toBe(1));
    await send2;
    flushSync();

    // The pre-send drop reached the bridge for the dropped request only.
    const cancels = mock().invocations.filter((i) => i.cmd === 'cancel_request');
    expect(cancels.map((i) => (i.args as { requestId: string }).requestId)).toEqual(['r-1']);
    // The placeholder settles as superseded until the cancel terminal frame.
    expect(state.messages[1].error?.code).toBe('superseded');
  });

  it('settles the superseded placeholder with the clean cancelled marker', async () => {
    const { state, threadA } = scriptSupersede();
    mock().respond('cancel_request', undefined);

    const send1 = state.sendUserMessage('p1');
    await vi.waitFor(() => expect(state.pendingCount).toBe(1));
    await send1;
    const send2 = state.sendUserMessage('p2');
    await vi.waitFor(() => expect(state.pendingCount).toBe(1));
    await send2;
    flushSync();

    // The backend accepted the cancel: the error{cancelled} terminal frame
    // arrives without a pending entry and settles the placeholder. The late
    // terminal retires the superseded marker (the red strip goes with it),
    // so the placeholder ends clean and non-red.
    mock().emit('backend://error', {
      requestId: 'r-1',
      threadId: threadA,
      code: 'cancelled',
      message: 'Request cancelled.',
    });
    flushSync();
    expect(state.messages[1].streaming).toBe(false);
    expect(state.messages[1].error).toBeUndefined();
    // The authoritative second answer is untouched.
    expect(state.messages[3].content).toBe('');
    expect(state.messages[3].streaming).toBe(true);
  });

  it('swallows the unknown_request reply so it never paints a red strip', async () => {
    const { state, threadA } = scriptSupersede();
    mock().respond('cancel_request', undefined);

    const send1 = state.sendUserMessage('p1');
    await vi.waitFor(() => expect(state.pendingCount).toBe(1));
    await send1;
    const send2 = state.sendUserMessage('p2');
    await vi.waitFor(() => expect(state.pendingCount).toBe(1));
    await send2;
    flushSync();

    // The request already finished backend-side: the cancel reply is
    // unknown_request. It must neither overwrite the placeholder's marker
    // nor surface anywhere.
    mock().emit('backend://error', {
      requestId: 'r-1',
      threadId: threadA,
      code: 'unknown_request',
      message: 'Unknown request id.',
    });
    flushSync();
    expect(state.messages[1].error?.code).toBe('superseded');
    expect(state.messages[1].streaming).toBe(false);

    // The real terminal frame (still in flight behind the reply) settles the
    // placeholder with the authoritative answer as before.
    mock().emit('backend://result', { requestId: 'r-1', threadId: threadA, content: 'Hello, world.' });
    flushSync();
    expect(state.messages[1].content).toBe('Hello, world.');
    expect(state.messages[1].error).toBeUndefined();
  });

  it('drops an unknown_request reply for a request that already settled', async () => {
    const { state, threadA } = scriptSupersede();
    mock().respond('cancel_request', undefined);

    const send1 = state.sendUserMessage('p1');
    await vi.waitFor(() => expect(state.pendingCount).toBe(1));
    await send1;
    // The answer finished and settled before the cancel went out: the
    // supersede record retired with the terminal frame.
    mock().emit('backend://result', { requestId: 'r-1', threadId: threadA, content: 'first answer' });
    flushSync();
    expect(state.messages[1].error).toBeUndefined();

    const send2 = state.sendUserMessage('p2');
    await vi.waitFor(() => expect(state.pendingCount).toBe(1));
    await send2;
    flushSync();
    // The late unknown_request reply arrives behind everything: unhandled,
    // and the settled first answer stays untouched.
    mock().emit('backend://error', {
      requestId: 'r-1',
      threadId: threadA,
      code: 'unknown_request',
      message: 'Unknown request id.',
    });
    flushSync();
    expect(state.messages[1].content).toBe('first answer');
    expect(state.messages[1].error).toBeUndefined();
  });
});


describe('Order-preserving stash merge', () => {
  it('merges unknown rows that straddle a known row in live stash order', () => {
    // The reviewer-cited shape, as a direct unit test (the harness cannot
    // produce it end to end: every background frame saves itself, so a second
    // unsaved background row never reaches the disk snapshot). The stored
    // snapshot holds [p1, bg1] while the streaming placeholder A1 and the
    // not-yet-persisted bg2 are missing from it, so the live stash is
    // [p1, A1, bg1, bg2]. The splice shifts the stored rows after the
    // insertion point: without the re-index, bg1's stale index (1) pulls the
    // cursor backwards and bg2 lands before bg1, yielding [p1, A1, bg2, bg1].
    expect(
      mergeStash(
        [
          { id: 'p1', role: 'user', content: 'p1' },
          { id: 'bg1', role: 'assistant', content: 'bg1' },
        ],
        [
          { id: 'p1', role: 'user', content: 'p1' },
          { id: 'A1', role: 'assistant', content: 'A1' },
          { id: 'bg1', role: 'assistant', content: 'bg1' },
          { id: 'bg2', role: 'assistant', content: 'bg2' },
        ],
      ).map((m) => m.id),
    ).toEqual(['p1', 'A1', 'bg1', 'bg2']);

    // Same failure shape without a streaming row: two unknown rows
    // straddling a known one must keep their relative stash order.
    expect(
      mergeStash(
        [
          { id: 'u1', role: 'user', content: 'u1' },
          { id: 'u2', role: 'user', content: 'u2' },
        ],
        [
          { id: 'u1', role: 'user', content: 'u1' },
          { id: 'a1', role: 'assistant', content: 'a1' },
          { id: 'u2', role: 'user', content: 'u2' },
          { id: 'a2', role: 'assistant', content: 'a2' },
        ],
      ).map((m) => m.id),
    ).toEqual(['u1', 'a1', 'u2', 'a2']);
  });

  /** Common wiring: one scripted request id, a second thread to switch to. */
  function scriptSwitch(): {
    state: ChatState;
    threadA: string;
    threadB: string;
    store: Map<string, StoredThread>;
  } {
    const state = seededState();
    state.attach();
    const threadA = state.threadId;
    const { store } = scriptThreadStore();
    const threadB = 'switch-b';
    store.set(threadB, { id: threadB, title: 'B', createdAt: 2, messages: [] });
    mock().respond('send_request', { requestId: 'r-1' }).respond('get_cwd', undefined);
    return { state, threadA, threadB, store };
  }

  it('appends a whole-new-turn stash at the tail, never before the first stored row', async () => {
    const state = seededState();
    state.attach();
    const { store } = scriptThreadStore();
    const threadB = 'tail-b';
    store.set(threadB, {
      id: threadB,
      title: 'B',
      createdAt: 2,
      messages: [
        { id: 'old-u', role: 'user', content: 'old q' },
        { id: 'old-a', role: 'assistant', content: 'old a' },
      ],
    });

    // A background continuation lands for the closed thread: the whole stash
    // is new, nothing in it is known to the stored snapshot.
    mock().emit('backend://message', { threadId: threadB, content: 'bg answer' });
    await vi.waitFor(() => {
      const rows = store.get(threadB)?.messages.map((m) => m.content) ?? [];
      expect(rows[0]).toBe('old q');
      expect(rows[1]).toBe('old a');
      expect(rows.indexOf('bg answer')).toBeGreaterThan(1);
    });

    // Reopening keeps the same tail order in memory.
    await state.openThread(threadB);
    const rows = state.messages.map((m) => m.content);
    expect(rows[0]).toBe('old q');
    expect(rows[1]).toBe('old a');
    expect(rows.indexOf('bg answer')).toBeGreaterThan(1);
  });

  it('keeps the streaming placeholder above later rows when a background turn persists', async () => {
    const { state, threadA, threadB, store } = scriptSwitch();

    const send1 = state.sendUserMessage('p1');
    await vi.waitFor(() => expect(state.pendingCount).toBe(1));
    mock().emit('backend://delta', { requestId: 'r-1', threadId: threadA, text: 'Hel' });
    flushSync();

    // Switch away mid-stream: the switch-time save filters the streaming
    // placeholder out, so the disk snapshot is [p1] while the stash holds
    // [U1, A1].
    await state.openThread(threadB);

    // An unrelated settled row of the same thread completes in the
    // background and persists: the snapshot grows past [p1] with the
    // placeholder still missing.
    mock().emit('backend://message', { threadId: threadA, content: 'bg answer' });
    await vi.waitFor(() => {
      const rows = store.get(threadA)?.messages.map((m) => m.content) ?? [];
      expect(rows[0]).toBe('p1');
      expect(rows).toContain('bg answer');
    });

    // Now the placeholder settles: its disk row must splice back between its
    // user message and the later background row, not tail-append below it.
    mock().emit('backend://result', { requestId: 'r-1', threadId: threadA, content: 'Hello, world.' });
    await send1;
    await vi.waitFor(() => {
      const rows = store.get(threadA)?.messages.map((m) => m.content) ?? [];
      expect(rows[0]).toBe('p1');
      expect(rows[1]).toBe('Hello, world.');
      expect(rows.indexOf('bg answer')).toBeGreaterThan(1);
    });
  });

  it('keeps the order when a background frame lands in the open thread mid-stream and the chat switches', async () => {
    const { state, threadA, threadB, store } = scriptSwitch();

    const send1 = state.sendUserMessage('p1');
    await vi.waitFor(() => expect(state.pendingCount).toBe(1));
    mock().emit('backend://delta', { requestId: 'r-1', threadId: threadA, text: 'Hel' });
    flushSync();

    // A tagged background (scheduler) frame lands in the open thread while
    // the answer streams: it renders below the placeholder and saves that
    // order (the placeholder itself is filtered out of the snapshot).
    mock().emit('backend://message', { threadId: threadA, content: 'bg answer' });
    flushSync();
    expect(state.messages.map((m) => [m.role, m.content, m.streaming])).toEqual([
      ['user', 'p1', false],
      ['assistant', 'Hel', true],
      ['assistant', 'bg answer', false],
    ]);

    // Switch away and back while the answer still streams: the reopen merge
    // must splice the placeholder back between its user message and the
    // background row instead of tail-appending it below.
    await state.openThread(threadB);
    await state.openThread(threadA);
    expect(state.messages.map((m) => [m.role, m.content])[0]).toEqual(['user', 'p1']);
    expect(state.messages[1]).toMatchObject({ role: 'assistant', content: 'Hel', streaming: true });
    expect(
      state.messages.map((m) => m.content).indexOf('bg answer'),
    ).toBeGreaterThan(1);

    mock().emit('backend://result', { requestId: 'r-1', threadId: threadA, content: 'Hello, world.' });
    await send1;
    flushSync();
    expect(state.messages.map((m) => m.content)[1]).toBe('Hello, world.');
    // The settled order persists to disk the same way.
    await vi.waitFor(() => {
      const rows = store.get(threadA)?.messages.map((m) => m.content) ?? [];
      expect(rows[0]).toBe('p1');
      expect(rows[1]).toBe('Hello, world.');
      expect(rows.indexOf('bg answer')).toBeGreaterThan(1);
    });
  });
});

describe('UI-only message hide (hiddenMessageIds)', () => {
  it('hides the message from visibleMessages only; the snapshot keeps it verbatim', async () => {
    localStorage.clear();
    const state = seededState();
    state.attach();
    mock()
      .respond('send_request', { requestId: 'r-hide' })
      .respond('thread_save', {
        id: state.threadId,
        title: 'x',
        createdAt: 0,
        updatedAt: 0,
        messageCount: 2,
      });

    const send = state.sendUserMessage('remember this');
    await vi.waitFor(() => expect(state.pendingCount).toBe(1));
    mock().emit('backend://result', { requestId: 'r-hide', threadId: state.threadId, content: 'I will.' });
    await send;
    flushSync();

    const user = state.messages.find((m) => m.role === 'user');
    expect(user).toBeDefined();
    expect(state.visibleMessages.map((m) => m.id)).toEqual(state.messages.map((m) => m.id));
    const savesBefore = mock().invocations.filter((i) => i.cmd === 'thread_save').length;

    state.hideMessage(user!.id);
    flushSync();

    // Transcript projection only: the message stays in `messages`, and the
    // hide itself never writes a snapshot.
    expect(state.messages.map((m) => m.id)).toContain(user!.id);
    expect(state.visibleMessages.map((m) => m.id)).not.toContain(user!.id);
    expect(mock().invocations.filter((i) => i.cmd === 'thread_save').length).toBe(savesBefore);

    // An explicit save still serializes the hidden message verbatim: the
    // hide never leaks into the persistence path.
    await state.save();
    const stored = (mock().invocations.filter((i) => i.cmd === 'thread_save').pop()?.args as {
      thread: StoredThread;
    }).thread;
    expect(stored.messages.map((m) => m.id)).toContain(user!.id);
    expect(stored.messages).toHaveLength(2);
  });

  it('persists hidden ids per thread and restores them on openThread', async () => {
    localStorage.clear();
    const state = seededState();
    state.attach();
    mock()
      .respond('send_request', { requestId: 'r-hide-2' })
      .respond('thread_save', {
        id: state.threadId,
        title: 'x',
        createdAt: 0,
        updatedAt: 0,
        messageCount: 2,
      });

    const send = state.sendUserMessage('remember this');
    await vi.waitFor(() => expect(state.pendingCount).toBe(1));
    const assistantId = state.messages.find((m) => m.role === 'assistant')!.id;
    mock().emit('backend://result', { requestId: 'r-hide-2', threadId: state.threadId, content: 'I will.' });
    await send;
    flushSync();

    const user = state.messages.find((m) => m.role === 'user')!;
    state.hideMessage(user.id);
    expect(state.visibleMessages.map((m) => m.id)).toEqual([assistantId]);

    // A fresh state reopens the same thread: the hide survives the restart.
    mock()
      .respond('thread_load', {
        id: state.threadId,
        title: 't',
        createdAt: 0,
        updatedAt: 0,
        messages: [
          { id: user.id, role: 'user', content: 'remember this', createdAt: 1 },
          { id: assistantId, role: 'assistant', content: 'I will.', createdAt: 2 },
        ],
      })
      .respond('get_cwd', undefined);
    const reopened = new ChatState();
    await reopened.openThread(state.threadId);
    flushSync();

    expect(reopened.messages.map((m) => m.id)).toEqual([user.id, assistantId]);
    expect(reopened.visibleMessages.map((m) => m.id)).toEqual([assistantId]);

    // Restore everything: the transcript comes back, the markers are gone.
    reopened.unhideAll();
    expect(reopened.visibleMessages).toHaveLength(2);
    expect(loadHiddenMessageIds(state.threadId)).toEqual([]);
  });
});
