import { flushSync } from 'svelte';
import { describe, expect, it, vi } from 'vitest';

import { transport } from '../../transport';
import type { MockTransport } from '../../transport/mock';
import type { StoredThread } from '../../transport/types';
import { ChatState } from './state.svelte';

const mock = () => transport as MockTransport;

const SEED_SETTINGS = {
  theme: 'claude',
  fontSize: 14,
  fontFamily: 'system',
  backendBin: null,
  window: { width: 1280, height: 800, maximized: false },
};

function seededState(): ChatState {
  mock()
    .respond('get_connection_state', { state: 'connected', mock: true })
    .respond('get_ready_info', { protocolVersion: 1, commands: [] })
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
      model: 'claude-opus-4-6',
      usage: { inputTokens: 23_000, outputTokens: 120, contextWindow: 200_000 },
    });
    await send;
    flushSync();

    expect(assistant?.content).toBe('Hello, world.');
    expect(assistant?.model).toBe('claude-opus-4-6');
    expect(assistant?.streaming).toBe(false);
    expect(state.inFlight).toBe(false);
    expect(state.lastUsage?.inputTokens).toBe(23_000);

    // Thread persisted after the terminal frame.
    const save = mock().invocations.filter((i) => i.cmd === 'thread_save').pop();
    const stored = (save?.args as { thread: StoredThread }).thread;
    expect(stored.messages.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(stored.messages[1].content).toBe('Hello, world.');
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
  it('tracks started/finished rows and the queued counter', () => {
    const state = seededState();
    state.attach();
    const threadId = state.threadId;

    mock().emit('backend://agent_event', {
      requestId: 'r-9', threadId, event: 'started', active: true, total: 3, name: 'explore',
    });
    mock().emit('backend://agent_event', {
      requestId: 'r-9', threadId, event: 'started', active: true, total: 3, name: 'run-tests',
    });
    flushSync();
    expect(state.subagentSummary).toEqual({ running: 2, done: 0, queued: 1 });

    mock().emit('backend://agent_event', {
      requestId: 'r-9', threadId, event: 'finished', active: true, name: 'explore',
    });
    expect(state.subagentSummary).toEqual({ running: 1, done: 1, queued: 1 });

    // The zero-active finished is the authoritative retire signal.
    mock().emit('backend://agent_event', {
      requestId: 'r-9', threadId, event: 'finished', active: false, name: 'run-tests',
    });
    expect(state.subagentSummary).toEqual({ running: 0, done: 2, queued: 1 });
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
    expect(state.title).toBe('question');
    expect(state.model).toBe('glm-5.3');
    expect(state.messages.map((m) => m.content)).toEqual(['question', 'answer']);
    expect(mock().invocations.some((i) => i.cmd === 'get_cwd')).toBe(true);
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
