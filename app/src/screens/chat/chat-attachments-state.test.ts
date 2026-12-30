import { flushSync } from 'svelte';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { transport } from '../../transport';
import type { MockTransport } from '../../transport/mock';
import type { AttachmentWire, StoredThread } from '../../transport/types';
import { ChatState } from './state.svelte';
import type { AttachmentView } from './media';

// Chat state wiring of the media feature: live/background attachment frame
// routing and the get_attachments history recovery (plan decisions 3/11).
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

function seededState(media: boolean): ChatState {
  mock()
    .respond('get_connection_state', { state: 'connected', mock: true })
    .respond('get_ready_info', {
      protocolVersion: 1,
      commands: [],
      models: false,
      media,
    })
    .respond('get_app_settings', SEED_SETTINGS)
    .respond('thread_list', []);
  const state = new ChatState();
  state.newThread();
  state.attach();
  return state;
}

/** The media listener attaches once the seeded `get_ready_info` resolves. */
async function readyState(media: boolean): Promise<ChatState> {
  const state = seededState(media);
  await settle();
  return state;
}

function saveThread(): void {
  mock().respond('thread_save', {
    id: 't',
    title: 'x',
    createdAt: 0,
    updatedAt: 0,
    messageCount: 2,
  });
}

function wireFrame(overrides: Partial<AttachmentWire>): AttachmentWire {
  return {
    threadId: 'thread',
    kind: 'image',
    mimeType: 'image/png',
    filename: 'descent-trace.png',
    size: 340 * 1024,
    source: 'file',
    payload: '/data/media/descent-trace.png',
    caption: null,
    ...overrides,
  };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
    flushSync();
  }
}

describe('live attachment frames', () => {
  it('attaches a request-scoped frame to the turn\'s assistant message', async () => {
    const state = await readyState(true);
    saveThread();
    mock().respond('send_request', { requestId: 'r-1' });
    const send = state.sendUserMessage('make me a picture');
    await vi.waitFor(() => expect(state.pendingCount).toBe(1));
    mock().emit('backend://attachment', wireFrame({ requestId: 'r-1', threadId: state.threadId }));
    flushSync();
    await send;

    const assistant = state.messages.find((m) => m.role === 'assistant');
    expect(assistant?.attachments).toHaveLength(1);
    expect(assistant?.attachments?.[0]?.filename).toBe('descent-trace.png');
    // The user message stays clean: user uploads come from the send specs.
    expect(state.messages[0]?.attachments).toHaveLength(0);
  });

  it('parks a frame that raced the ack and drains it when the send resolves', async () => {
    const state = await readyState(true);
    saveThread();
    mock().respond('send_request', { requestId: 'r-late' });
    // The frame lands before sendUserMessage even registered the request.
    mock().emit('backend://attachment', wireFrame({ requestId: 'r-late', threadId: state.threadId }));
    flushSync();

    await state.sendUserMessage('look');

    const assistant = state.messages.find((m) => m.role === 'assistant');
    expect(assistant?.attachments).toHaveLength(1);
  });

  it('reattaches a frame that landed after the terminal frame and persists it', async () => {
    const state = await readyState(true);
    saveThread();
    mock().respond('send_request', { requestId: 'r-2' });
    await state.sendUserMessage('go');
    mock().emit('backend://result', {
      requestId: 'r-2',
      threadId: state.threadId,
      content: 'done',
    });
    flushSync();
    mock().invocations.length = 0;

    // The lagged frame: the pending entry is gone, the retained correlation
    // reattaches it and a snapshot save carries the media.
    mock().emit('backend://attachment', wireFrame({ requestId: 'r-2', threadId: state.threadId }));
    await settle();

    const assistant = state.messages.find((m) => m.role === 'assistant');
    expect(assistant?.attachments).toHaveLength(1);
    const save = mock().invocations.filter((i) => i.cmd === 'thread_save').pop();
    const stored = (save?.args as { thread: StoredThread }).thread;
    expect(
      stored.messages.find((m) => m.role === 'assistant')?.attachments?.[0]?.filename,
    ).toBe('descent-trace.png');
  });

  it('never duplicates a frame re-delivered for media the message already has', async () => {
    const state = await readyState(true);
    saveThread();
    mock().respond('send_request', { requestId: 'r-3' });
    const send = state.sendUserMessage('go');
    await vi.waitFor(() => expect(state.pendingCount).toBe(1));
    const frame = wireFrame({ requestId: 'r-3', threadId: state.threadId });
    mock().emit('backend://attachment', frame);
    mock().emit('backend://attachment', { ...frame, payload: '/data/media/descent-trace.png' });
    flushSync();
    await send;

    expect(state.messages.find((m) => m.role === 'assistant')?.attachments).toHaveLength(1);
  });
});

describe('background attachment frames', () => {
  it('parks a scheduled turn\'s media and drains it onto the background answer', async () => {
    const state = await readyState(true);
    saveThread();
    const backgroundId = 'bg-thread-1';

    mock().respond('thread_load', { id: backgroundId, title: 'bg', createdAt: 0, updatedAt: 0, messages: [] });
    mock().emit('backend://attachment', wireFrame({ threadId: backgroundId }));
    flushSync();
    // No open-thread leak before the answer lands.
    expect(state.messages.every((m) => !m.attachments?.length)).toBe(true);

    mock().emit('backend://message', { threadId: backgroundId, content: 'scheduled answer' });
    await settle();

    const stored = mock()
      .invocations.filter((i) => i.cmd === 'thread_save')
      .map((i) => (i.args as { thread: StoredThread }).thread)
      .find((t) => t.id === backgroundId);
    expect(stored?.messages.find((m) => m.content === 'scheduled answer')?.attachments).toHaveLength(1);
  });

  it('drains parked media onto an open thread\'s background answer too', async () => {
    const state = await readyState(true);
    saveThread();
    const backgroundId = state.threadId;

    mock().emit('backend://attachment', wireFrame({ threadId: backgroundId }));
    flushSync();
    mock().emit('backend://message', { threadId: backgroundId, content: 'open answer' });
    flushSync();

    const message = state.messages.find((m) => m.content === 'open answer');
    expect(message?.attachments).toHaveLength(1);
  });

  it('drops a background frame without a resolvable thread id', async () => {
    const state = await readyState(true);
    saveThread();
    mock().emit('backend://attachment', wireFrame({ threadId: null }));
    mock().emit('backend://message', { threadId: state.threadId, content: 'answer' });
    flushSync();
    expect(state.messages.find((m) => m.content === 'answer')?.attachments ?? []).toHaveLength(0);
  });
});

describe('user send specs', () => {
  it('stamps the user message with the staged uploads (describe copies excluded)', async () => {
    const state = await readyState(true);
    saveThread();
    mock().respond('send_request', { requestId: 'r-4' });
    await state.sendUserMessage('here you go', [
      { path: '/uploads/photo-1.png', filename: 'photo.png', mimeType: 'image/png', size: 340 * 1024 },
      {
        path: '/uploads/copy.jpeg',
        filename: 'photo.png',
        mimeType: 'image/jpeg',
        size: 1024,
        describeCopy: true,
      },
    ]);
    flushSync();

    const user = state.messages[0];
    expect(user.role).toBe('user');
    expect(user.attachments?.map((v: AttachmentView) => v.payload)).toEqual(['/uploads/photo-1.png']);
    expect(user.attachments?.[0]?.kind).toBe('image');
  });
});

describe('history recovery (get_attachments)', () => {
  function storedThread(messages: StoredThread['messages']): StoredThread {
    return {
      id: 't-1',
      title: 'history',
      createdAt: 0,
      updatedAt: 0,
      messages,
    };
  }

  it('merges persisted media into the open thread\'s messages on load', async () => {
    const state = await readyState(true);
    mock()
      .respond('thread_load', storedThread([
        { id: 'm1', role: 'user', content: 'ride data' },
        { id: 'm2', role: 'assistant', content: 'previews below' },
      ]))
      .respond('get_cwd', undefined)
      .respond('thread_save', { id: 't-1', title: 'history', createdAt: 0, updatedAt: 0, messageCount: 2 })
      .respond('get_attachments', [
        wireFrame({ messageId: 1, role: 'user', payload: '/data/uploads/orig.png' }),
        // The describe-copy twin the backend persisted next to the original.
        wireFrame({
          messageId: 1,
          role: 'user',
          filename: 'descent-trace.png',
          mimeType: 'image/jpeg',
          size: 1024,
          payload: '/data/uploads/copy.jpeg',
        }),
        wireFrame({ messageId: 2, role: 'assistant', kind: 'video', mimeType: 'video/mp4', filename: 'clip.mp4' }),
      ] as AttachmentWire[]);

    await state.openThread('t-1');
    await settle();

    const user = state.messages.find((m) => m.id === 'm1');
    const assistant = state.messages.find((m) => m.id === 'm2');
    // One item per logical attachment: the twin dropped, the original kept.
    expect(user?.attachments).toHaveLength(1);
    expect(user?.attachments?.[0]?.payload).toBe('/data/uploads/orig.png');
    expect(assistant?.attachments?.[0]?.filename).toBe('clip.mp4');
    // The merge is snapshot-persisted so the media survives the next launch.
    const save = mock()
      .invocations.filter((i) => i.cmd === 'thread_save')
      .map((i) => (i.args as { thread: StoredThread }).thread)
      .pop();
    expect(save?.messages.find((m) => m.id === 'm2')?.attachments?.[0]?.filename).toBe('clip.mp4');
  });

  it('recovery is idempotent across re-runs (reconnect re-merge)', async () => {
    const state = await readyState(true);
    mock()
      .respond('thread_load', storedThread([
        { id: 'm1', role: 'user', content: 'ride data' },
        { id: 'm2', role: 'assistant', content: 'previews below' },
      ]))
      .respond('get_cwd', undefined)
      .respond('thread_save', { id: 't-1', title: 'history', createdAt: 0, updatedAt: 0, messageCount: 2 })
      .respond('get_attachments', [
        wireFrame({ messageId: 2, role: 'assistant', kind: 'video', mimeType: 'video/mp4', filename: 'clip.mp4' }),
      ] as AttachmentWire[]);

    await state.openThread('t-1');
    await settle();
    expect(state.messages.find((m) => m.id === 'm2')?.attachments).toHaveLength(1);

    await state.recoverAttachments();
    await settle();
    expect(state.messages.find((m) => m.id === 'm2')?.attachments).toHaveLength(1);
  });

  it('discards recovered media when the thread switched during the history round trip', async () => {
    // Regression: the staleness check ran before the await, so thread A's
    // history landing after a switch paired into the newly open thread's
    // messages and snapshot.
    const state = await readyState(true);
    const storedA: StoredThread = {
      id: 't-A',
      title: 'with media',
      createdAt: 0,
      updatedAt: 0,
      messages: [
        { id: 'm1', role: 'user', content: 'ride data' },
        { id: 'm2', role: 'assistant', content: 'previews below' },
      ],
    };
    const storedB: StoredThread = {
      id: 't-B',
      title: 'other',
      createdAt: 0,
      updatedAt: 0,
      messages: [
        { id: 'n1', role: 'user', content: 'plain text' },
        { id: 'n2', role: 'assistant', content: 'other answer' },
      ],
    };
    let releaseA: (wires: AttachmentWire[]) => void = () => {};
    const threadOf = (args: unknown): string => (args as { threadId: string }).threadId;
    mock()
      .respond('get_cwd', undefined)
      .respond('thread_save', { id: 'x', title: 'x', createdAt: 0, updatedAt: 0, messageCount: 1 })
      .respondWith('thread_load', (args) => (threadOf(args) === 't-A' ? storedA : storedB))
      .respondWith('get_attachments', (args) =>
        threadOf(args) === 't-A'
          ? new Promise<AttachmentWire[]>((resolve) => {
              releaseA = resolve;
            })
          : [],
      );

    await state.openThread('t-A');
    // The history round trip for thread A is still in flight: switch away.
    await state.openThread('t-B');
    await settle();
    releaseA([
      wireFrame({
        threadId: 't-A',
        messageId: 2,
        role: 'assistant',
        kind: 'video',
        mimeType: 'video/mp4',
        filename: 'clip.mp4',
      }),
    ]);
    await settle();

    // The late history belongs to thread A: nothing lands in the open
    // thread's view, and its snapshot stays clean.
    expect(state.messages.every((m) => !m.attachments?.length)).toBe(true);
    const saves = mock()
      .invocations.filter((i) => i.cmd === 'thread_save')
      .map((i) => (i.args as { thread: StoredThread }).thread)
      .filter((t) => t.id === 't-B');
    expect(saves.every((t) => t.messages.every((m) => !m.attachments?.length))).toBe(true);
  });

  it('is capability-gated and tolerates a failed fetch', async () => {
    const state = await readyState(false);
    saveThread();
    await state.sendUserMessage('hello');
    mock().invocations.length = 0;

    await state.recoverAttachments();
    expect(mock().invocations.some((i) => i.cmd === 'get_attachments')).toBe(false);

    const gated = await readyState(true);
    saveThread();
    mock().respond('send_request', { requestId: 'r-5' });
    await gated.sendUserMessage('hello');
    mock()
      .respond('get_attachments', new Error('failed'))
      .respond('get_cwd', undefined);
    mock().invocations.length = 0;
    await gated.recoverAttachments();
    await settle();
    // Best effort: the turn survives with no media and no thrown error.
    expect(gated.messages.some((m) => m.content === 'hello')).toBe(true);
    expect(mock().invocations.some((i) => i.cmd === 'thread_save')).toBe(false);
  });

  it('renders a reopened upload as ONE item: the staged path adopts the backend uuid path', async () => {
    // Regression (review blocker 2): the send-time chip points at the staged
    // path, the backend moves the file at request validation, and the plain
    // merge used to append the recovered uuid-path view as a second item.
    const state = await readyState(true);
    mock()
      .respond('thread_load', storedThread([
        {
          id: 'm1',
          role: 'user',
          content: 'here you go',
          attachments: [
            {
              kind: 'image',
              mimeType: 'image/png',
              filename: 'photo.png',
              size: 340 * 1024,
              source: 'file',
              payload: '/uploads/photo-1.png',
              caption: null,
            },
          ],
        },
        { id: 'm2', role: 'assistant', content: 'got it' },
      ]))
      .respond('get_cwd', undefined)
      .respond('thread_save', { id: 't-1', title: 'history', createdAt: 0, updatedAt: 0, messageCount: 2 })
      .respond('get_attachments', [
        wireFrame({ messageId: 1, role: 'user', filename: 'photo.png', payload: '/data/uploads/9f8e7d.png' }),
        // The describe-copy twin the backend persisted next to the original.
        wireFrame({
          messageId: 1,
          role: 'user',
          filename: 'photo.png',
          mimeType: 'image/jpeg',
          size: 1024,
          payload: '/data/uploads/copy.jpeg',
        }),
      ] as AttachmentWire[]);

    await state.openThread('t-1');
    await settle();

    const user = state.messages.find((m) => m.id === 'm1');
    // One item, and it renders from the backend's live path, not the
    // consumed staged one.
    expect(user?.attachments).toHaveLength(1);
    expect(user?.attachments?.[0]?.payload).toBe('/data/uploads/9f8e7d.png');
    // A reconnect re-merge does not resurrect the staged path or add items.
    await state.recoverAttachments();
    await settle();
    expect(state.messages.find((m) => m.id === 'm1')?.attachments).toHaveLength(1);
    expect(state.messages.find((m) => m.id === 'm1')?.attachments?.[0]?.payload).toBe('/data/uploads/9f8e7d.png');
  });

  it('refreshes the sent chips from history when the turn settles', async () => {
    const state = await readyState(true);
    saveThread();
    mock()
      .respond('send_request', { requestId: 'r-6' })
      .respond('get_attachments', [
        wireFrame({ messageId: 1, role: 'user', filename: 'photo.png', payload: '/data/uploads/settled.png' }),
      ] as AttachmentWire[]);
    await state.sendUserMessage('here you go', [
      { path: '/uploads/photo-1.png', filename: 'photo.png', mimeType: 'image/png', size: 340 * 1024 },
    ]);

    mock().emit('backend://result', {
      requestId: 'r-6',
      threadId: state.threadId,
      content: 'done',
    });
    await settle();

    const user = state.messages.find((m) => m.role === 'user');
    expect(user?.attachments).toHaveLength(1);
    // The chip adopted the backend's uuid path: no dead staged file, and the
    // next recovery merge finds its match instead of appending.
    expect(user?.attachments?.[0]?.payload).toBe('/data/uploads/settled.png');
    expect(mock().invocations.some((i) => i.cmd === 'get_attachments')).toBe(true);
  });
});
