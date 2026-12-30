import { flushSync } from 'svelte';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { transport } from '../../transport';
import type { MockTransport } from '../../transport/mock';
import type { StoredThread } from '../../transport/types';
import { ChatState } from './state.svelte';
import {
  claimThread,
  isOwnedByOther,
  ownerOf,
  releaseOwner,
  releaseThread,
  resetPaneOwnership,
} from './paneOwnership';

const mock = () => transport as MockTransport;

const READY_SEED = {
  protocolVersion: 1,
  commands: [],
  models: false,
  subagents: false,
  toolEvents: false,
};

function storedThread(id: string, title: string): StoredThread {
  return {
    id,
    title,
    createdAt: 1_000,
    messages: [{ id: `${id}-m1`, role: 'user', content: 'question' }],
    lastModel: null,
  };
}

function seedThreads(threadsById: Record<string, StoredThread>): void {
  mock()
    .respond('get_ready_info', READY_SEED)
    .respond('get_cwd', undefined)
    .respond('thread_list', [])
    .respondWith('thread_load', (raw) => {
      const args = raw as { threadId: string };
      const stored = threadsById[args.threadId];
      if (!stored) throw new Error(`no snapshot for ${args.threadId}`);
      return stored;
    })
    .respondWith('thread_save', (raw) => {
      const args = raw as { thread: StoredThread };
      return {
        id: args.thread.id,
        title: args.thread.title,
        createdAt: args.thread.createdAt ?? 0,
        updatedAt: Date.now(),
        messageCount: args.thread.messages.length,
      };
    });
}

function loadsOf(mockedThread: string): { cmd: string; args: unknown }[] {
  return mock().invocations.filter(
    (i) => i.cmd === 'thread_load' && (i.args as { threadId?: string }).threadId === mockedThread,
  );
}

function detachAll(states: ChatState[]): void {
  for (const state of states) state.dispose();
}

beforeEach(() => {
  mock().reset();
  resetPaneOwnership();
  localStorage.clear();
});

describe('pane ownership registry', () => {
  it('claims, releases and answers the owned-by-another question', () => {
    expect(isOwnedByOther('pane-1', 't1')).toBe(false);
    claimThread('pane-1', 't1');
    expect(ownerOf('t1')).toBe('pane-1');
    expect(isOwnedByOther('pane-1', 't1')).toBe(false);
    expect(isOwnedByOther('pane-2', 't1')).toBe(true);

    // The registry keeps per-thread claims: releasing the old thread is what
    // moves a pane's single claim (ChatState does exactly this on a switch).
    claimThread('pane-1', 't2');
    expect(isOwnedByOther('pane-2', 't1')).toBe(true);
    releaseThread('pane-1', 't1');
    expect(isOwnedByOther('pane-2', 't1')).toBe(false);
    expect(isOwnedByOther('pane-2', 't2')).toBe(true);

    releaseOwner('pane-1');
    expect(ownerOf('t1')).toBeNull();
    expect(ownerOf('t2')).toBeNull();

    claimThread('p', '');
    expect(ownerOf('')).toBeNull();
  });
});

describe('ChatState cross-pane frame isolation', () => {
  it('delivers a background message to the owning pane only and persists exactly one copy', async () => {
    const map: Record<string, StoredThread> = {
      'thread-a': storedThread('thread-a', 'Chat A'),
      'thread-b': storedThread('thread-b', 'Chat B'),
    };
    seedThreads(map);
    const paneA = new ChatState(transport, 'pane-a');
    const paneB = new ChatState(transport, 'pane-b');
    paneA.attach();
    paneB.attach();
    await paneA.openThread('thread-a');
    await paneB.openThread('thread-b');
    mock().invocations.length = 0;

    mock().emit('backend://message', { threadId: 'thread-b', content: 'background answer for B' });
    flushSync();
    await vi.waitFor(() => {
      expect(mock().invocations.some((i) => i.cmd === 'thread_save')).toBe(true);
    });

    // The owner pane renders the background answer.
    expect(paneB.messages.some((m) => m.content === 'background answer for B')).toBe(true);
    // The non-owner neither renders it nor parks it.
    expect(paneA.messages).toHaveLength(1);
    expect(paneA.orphanDeltaCount).toBe(0);

    // The non-owner's park-and-persist path never fired: no thread_load of
    // thread-b (persistBackgroundTurn's round trip) and every snapshot write
    // carries exactly one assistant answer (a duplicate persist would add a
    // second, differently-id'd copy).
    expect(loadsOf('thread-b')).toHaveLength(0);
    for (const invocation of mock().invocations.filter((i) => i.cmd === 'thread_save')) {
      const stored = (invocation.args as { thread: StoredThread }).thread;
      if (stored.id !== 'thread-b') continue;
      expect(stored.messages.filter((m) => m.role === 'assistant')).toHaveLength(1);
    }
    detachAll([paneA, paneB]);
  });

  it('drops delta, result and error frames of a foreign-owned thread without stash growth', async () => {
    const map: Record<string, StoredThread> = {
      'thread-a': storedThread('thread-a', 'Chat A'),
      'thread-b': storedThread('thread-b', 'Chat B'),
    };
    seedThreads(map);
    const paneA = new ChatState(transport, 'pane-a');
    const paneB = new ChatState(transport, 'pane-b');
    paneA.attach();
    paneB.attach();
    await paneA.openThread('thread-a');
    await paneB.openThread('thread-b');
    mock().invocations.length = 0;

    mock().emit('backend://delta', { requestId: 'r-x', threadId: 'thread-b', text: 'zzz' });
    mock().emit('backend://result', { requestId: 'r-x', threadId: 'thread-b', content: 'nope' });
    mock().emit('backend://error', {
      requestId: 'r-x',
      threadId: 'thread-b',
      code: 'boom',
      message: 'nope',
    });
    mock().emit('backend://agent_event', {
      requestId: 'r-x',
      threadId: 'thread-b',
      event: 'started',
      active: 1,
      name: 'sub',
    });
    mock().emit('backend://thread_renamed', { threadId: 'thread-b', name: 'sneaky rename' });
    flushSync();

    // The foreign frames left no orphan stash and no state change on the
    // non-owner pane.
    expect(paneA.orphanDeltaCount).toBe(0);
    expect(paneA.messages).toHaveLength(1);
    expect(paneA.subagentRows).toHaveLength(0);
    // The rename of a pane-owned thread is not double-persisted by the
    // non-owner (no background renameStored round trip for thread-b).
    expect(loadsOf('thread-b')).toHaveLength(0);
    detachAll([paneA, paneB]);
  });

  it('keeps the single-instance (ownerId null) background park-and-persist behavior', async () => {
    seedThreads({ 'other-thread': storedThread('other-thread', 'Other') });
    const state = new ChatState();
    state.attach();
    state.newThread();
    mock().invocations.length = 0;

    mock().emit('backend://message', { threadId: 'other-thread', content: 'kept as before' });
    flushSync();
    // The classic path parks the foreign thread's answer into its live-turn
    // stash and persists it there (the pre-split Bug C fix).
    await vi.waitFor(() => {
      expect(loadsOf('other-thread')).toHaveLength(1);
    });
    expect(state.messages).toHaveLength(0);
    state.dispose();
  });

  it('moves the ownership claim along thread switches and releases it on dispose', async () => {
    const map: Record<string, StoredThread> = {
      'thread-a': storedThread('thread-a', 'Chat A'),
      'thread-b': storedThread('thread-b', 'Chat B'),
    };
    seedThreads(map);
    const pane = new ChatState(transport, 'pane-x');
    pane.attach();

    await pane.openThread('thread-a');
    expect(isOwnedByOther('pane-other', 'thread-a')).toBe(true);
    await pane.openThread('thread-b');
    expect(isOwnedByOther('pane-other', 'thread-a')).toBe(false);
    expect(isOwnedByOther('pane-other', 'thread-b')).toBe(true);

    pane.dispose();
    expect(ownerOf('thread-b')).toBeNull();
  });

  it('lets the store observe pane thread changes through onThreadChange', async () => {
    seedThreads({ 'thread-a': storedThread('thread-a', 'Chat A') });
    const pane = new ChatState(transport, 'pane-x');
    pane.attach();
    const seen: string[] = [];
    pane.onThreadChange = (threadId) => seen.push(threadId);
    await pane.openThread('thread-a');
    pane.newThread();
    // The switch lands on a freshly minted (blank) thread id.
    expect(seen).toEqual(['thread-a', pane.threadId]);
    expect(pane.threadId).not.toBe('thread-a');
    pane.dispose();
  });

  it('keeps thread list persistence of pane saves intact (threads store round trip)', async () => {
    const map: Record<string, StoredThread> = {
      'thread-a': storedThread('thread-a', 'Chat A'),
    };
    seedThreads(map);
    const paneA = new ChatState(transport, 'pane-a');
    paneA.attach();
    await paneA.openThread('thread-a');

    mock().emit('backend://message', { threadId: 'thread-a', content: 'own pane answer' });
    flushSync();
    // The owner's regular save snapshots the answer through threads.save.
    await vi.waitFor(() => {
      const saved = mock().invocations.filter(
        (i) =>
          i.cmd === 'thread_save' &&
          (i.args as { thread: StoredThread }).thread.id === 'thread-a',
      );
      expect(saved.length).toBeGreaterThan(0);
      const messages = (saved[saved.length - 1].args as { thread: StoredThread }).thread.messages;
      expect(messages.some((m) => m.role === 'assistant' && m.content === 'own pane answer')).toBe(
        true,
      );
    });
    paneA.dispose();
  });
});
