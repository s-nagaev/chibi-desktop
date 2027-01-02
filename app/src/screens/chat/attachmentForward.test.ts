import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import ForwardDialog from './ForwardDialog.svelte';
import { transport } from '../../transport';
import type { MockTransport } from '../../transport/mock';
import type { StoredAttachment, StoredThread } from '../../transport/types';
import { threads } from '../../stores/threads.svelte';
import { entryFromPayload, isFileForwardEntry, payloadFromAttachment, type ForwardPayload } from './forward';
import { ChatState } from './state.svelte';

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

function seededState(): ChatState {
  mock()
    .respond('get_connection_state', { state: 'connected', mock: true })
    .respond('get_ready_info', { protocolVersion: 1, commands: [], models: false })
    .respond('get_app_settings', SEED_SETTINGS)
    .respond('thread_list', []);
  const state = new ChatState();
  state.newThread();
  return state;
}

const storedAttachment: StoredAttachment = {
  kind: 'audio',
  mimeType: 'audio/mpeg',
  filename: 'voice-memo.mp3',
  size: 123_456,
  source: 'file',
  payload: '/storage/threads/t1/uploads/voice-memo.mp3',
  caption: null,
};

const SOURCE = {
  id: 'msg-1',
  role: 'assistant' as const,
  createdAt: 1_000,
  model: 'glm-5.3',
  thoughts: 'thinking out loud',
};

describe('payloadFromAttachment (single-file forward payload)', () => {
  it('snapshots the file, not the message: content is the file name', () => {
    const payload = payloadFromAttachment(
      SOURCE,
      storedAttachment,
      'thread-src',
      'Source chat',
    );
    expect(payload.content).toBe('voice-memo.mp3');
    expect(payload.attachments).toEqual([storedAttachment]);
    expect(payload.fileForward).toBe(true);
    expect(payload.messageId).toBe('msg-1');
    expect(payload.role).toBe('assistant');
    expect(payload.sourceThreadId).toBe('thread-src');
    expect(payload.sourceThreadTitle).toBe('Source chat');
    // Only the file moves: the model and its thoughts stay on the message.
    expect(payload.model).toBeUndefined();
    expect(payload.thoughts).toBeUndefined();
  });

  it('carries no thoughts or model even when the source message has them', () => {
    const payload = payloadFromAttachment(SOURCE, storedAttachment, 'thread-src', 'Source chat');
    expect(SOURCE.model).toBe('glm-5.3');
    expect(SOURCE.thoughts).toBe('thinking out loud');
    expect(payload.thoughts).toBeUndefined();
    expect(payload.model).toBeUndefined();
  });

  it('carries no tool calls: only the file moves', () => {
    const payload = payloadFromAttachment(SOURCE, storedAttachment, 't', 'Title');
    expect(payload.toolCalls).toBeUndefined();
  });

  it('maps the source role onto the collection provenance', () => {
    const payload = payloadFromAttachment(
      { ...SOURCE, role: 'user' },
      storedAttachment,
      't',
      'Title',
    );
    expect(entryFromPayload(payload).provenance).toBe('user');
  });
});

describe('file-forward collection entries', () => {
  it('stores the marker and the attachment on the entry', () => {
    const payload = payloadFromAttachment(SOURCE, storedAttachment, 't', 'Title');
    const entry = entryFromPayload(payload);
    expect(entry.forwardKind).toBe('file');
    expect(entry.message.attachments).toEqual([storedAttachment]);
    expect(entry.message.content).toBe('voice-memo.mp3');
    // The model's thoughts never cling to the file entry.
    expect(entry.message.thoughts).toBeNull();
    expect(entry.message.model).toBeNull();
  });

  it('keeps thoughts on a normal message forward', () => {
    const entry = entryFromPayload({
      messageId: 'm',
      role: 'assistant',
      content: 'an answer',
      createdAt: 1,
      model: 'glm-5.3',
      thoughts: 'reasoning about the answer',
      sourceThreadId: 't',
      sourceThreadTitle: 'Title',
    });
    expect(isFileForwardEntry(entry)).toBe(false);
    expect(entry.message.thoughts).toBe('reasoning about the answer');
    expect(entry.message.model).toBe('glm-5.3');
  });

  it('message forwards carry no file marker', () => {
    const entry = entryFromPayload({
      messageId: 'm',
      role: 'user',
      content: 'plain text',
      createdAt: 1,
      sourceThreadId: 't',
      sourceThreadTitle: 'Title',
    });
    expect(entry.forwardKind).toBeNull();
    expect(isFileForwardEntry(entry)).toBe(false);
  });

  it('recognizes flagged entries and the pre-marker shape', () => {
    const flagged = entryFromPayload(
      payloadFromAttachment(SOURCE, storedAttachment, 't', 'Title'),
    );
    expect(isFileForwardEntry(flagged)).toBe(true);

    // Entries written before forwardKind existed: one attachment whose
    // snapshot content is exactly the file name.
    const legacy = {
      ...flagged,
      forwardKind: undefined,
    };
    expect(isFileForwardEntry(legacy)).toBe(true);

    // A message forward whose text happens to differ from the file name.
    const messageEntry = {
      ...flagged,
      forwardKind: undefined,
      message: { ...flagged.message, content: 'check this recording' },
    };
    expect(isFileForwardEntry(messageEntry)).toBe(false);
  });
});

describe('message error never travels with a forward', () => {
  it('entryFromPayload writes no error key when the payload carries none', () => {
    const entry = entryFromPayload({
      messageId: 'm',
      role: 'assistant',
      content: 'an answer',
      createdAt: 1,
      sourceThreadId: 't',
      sourceThreadTitle: 'Title',
    });
    expect(entry.message.error).toBeUndefined();
  });

  it('a payload carrying a marker still writes an entry without one', () => {
    // The marker describes a turn outcome of the origin thread: a collection
    // entry showing "Interrupted by a newer prompt" would report a result the
    // collection has nothing to do with.
    const payload = {
      messageId: 'm',
      role: 'assistant' as const,
      content: 'a failed answer',
      createdAt: 1,
      sourceThreadId: 't',
      sourceThreadTitle: 'Title',
      error: { code: 'upstream_timeout', message: 'upstream 500' },
    } as ForwardPayload;
    const entry = entryFromPayload(payload);
    expect(entry.message.error).toBeUndefined();
  });

  it('payloadFromAttachment carries no error property', () => {
    const payload = payloadFromAttachment(SOURCE, storedAttachment, 't', 'Title');
    expect('error' in payload).toBe(false);
    expect(entryFromPayload(payload).message.error).toBeUndefined();
  });
});

describe('appendLocalUserMessage with attachments (forward into the open thread)', () => {
  it('pushes renderable views and persists the stored attachment', async () => {
    const state = seededState();
    mock()
      .respond('thread_save', {
        id: state.threadId,
        title: 'x',
        createdAt: 0,
        updatedAt: 0,
        messageCount: 1,
      });

    await state.appendLocalUserMessage('forwarded note', [storedAttachment]);

    expect(state.messages).toHaveLength(1);
    const view = state.messages[0].attachments?.[0];
    expect(view).toBeDefined();
    expect(view?.filename).toBe('voice-memo.mp3');
    expect(view?.payload).toBe('/storage/threads/t1/uploads/voice-memo.mp3');

    const save = mock().invocations.filter((i) => i.cmd === 'thread_save').pop();
    const thread = (save?.args as { thread: StoredThread }).thread;
    const stored = thread.messages[thread.messages.length - 1];
    expect(stored.attachments).toEqual([storedAttachment]);
    expect(stored.content).toBe('forwarded note');
  });

  it('keeps the text-only path byte-identical: no attachments field', async () => {
    const state = seededState();
    mock().respond('thread_save', {
      id: state.threadId,
      title: 'x',
      createdAt: 0,
      updatedAt: 0,
      messageCount: 1,
    });

    await state.appendLocalUserMessage('just text');

    const save = mock().invocations.filter((i) => i.cmd === 'thread_save').pop();
    const thread = (save?.args as { thread: StoredThread }).thread;
    expect(thread.messages[thread.messages.length - 1].attachments).toBeNull();
    expect(state.messages[0].attachments).toBeUndefined();
  });
});

describe('threads.appendUserMessage with attachments (forward into a background thread)', () => {
  it('persists the staged attachments on the stored message', async () => {
    mock()
      .respond('thread_list', [])
      .respond('thread_load', {
        id: 't-bg',
        title: 'Background',
        createdAt: 0,
        messages: [{ id: 'm0', role: 'user', content: 'earlier' }],
      })
      .respond('thread_save', {
        id: 't-bg',
        title: 'Background',
        createdAt: 0,
        updatedAt: 0,
        messageCount: 2,
      });

    await threads.appendUserMessage('t-bg', 'forwarded note', [storedAttachment]);

    const save = mock().invocations.filter((i) => i.cmd === 'thread_save').pop();
    const thread = (save?.args as { thread: StoredThread }).thread;
    expect(thread.messages).toHaveLength(2);
    const appended = thread.messages[thread.messages.length - 1];
    expect(appended.role).toBe('user');
    expect(appended.content).toBe('forwarded note');
    expect(appended.attachments).toEqual([storedAttachment]);
  });

  it('keeps the text-only path: attachments null', async () => {
    mock()
      .respond('thread_list', [])
      .respond('thread_load', {
        id: 't-bg2',
        title: 'Background 2',
        createdAt: 0,
        messages: [],
      })
      .respond('thread_save', {
        id: 't-bg2',
        title: 'Background 2',
        createdAt: 0,
        updatedAt: 0,
        messageCount: 1,
      });

    await threads.appendUserMessage('t-bg2', 'just text');

    const save = mock().invocations.filter((i) => i.cmd === 'thread_save').pop();
    const thread = (save?.args as { thread: StoredThread }).thread;
    expect(thread.messages[thread.messages.length - 1].attachments).toBeNull();
  });
});


describe('ForwardDialog to-thread with attachments (the staging path)', () => {
  const TARGET: ForwardPayload = {
    messageId: 'm-1',
    role: 'assistant',
    content: 'voice-memo.mp3',
    createdAt: 1_000,
    attachments: [storedAttachment],
    sourceThreadId: 't-src',
    sourceThreadTitle: 'Source chat',
  };

  /** Invocations after a point in time (within the current test). */
  function invocationsSince(before: number): { cmd: string; args: unknown }[] {
    return mock().invocations.slice(before) as { cmd: string; args: unknown }[];
  }

  function dialogTarget(): HTMLElement {
    document.body.innerHTML = '';
    const div = document.createElement('div');
    document.body.appendChild(div);
    return div;
  }

  function mountDialog(payload: ForwardPayload): { instance: ReturnType<typeof mount>; closed: () => boolean } {
    let closed = false;
    const instance = mount(ForwardDialog, {
      target: dialogTarget(),
      props: { payload, mode: 'to-thread', chat: null, onclose: () => (closed = true) },
    });
    flushSync();
    return { instance, closed: () => closed };
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('stages the file into the target thread and appends the staged path', async () => {
    mock()
      .respond('thread_list', [
        { id: 't-dst', title: 'Destination', createdAt: 0, updatedAt: 0, messageCount: 0 },
      ])
      .respond('thread_load', {
        id: 't-dst',
        title: 'Destination',
        createdAt: 0,
        messages: [],
      })
      .respond('thread_save', {
        id: 't-dst',
        title: 'Destination',
        createdAt: 0,
        updatedAt: 0,
        messageCount: 1,
      })
      .respond('stage_upload', {
        path: '/storage/threads/t-dst/uploads/staged-copy.mp3',
        size: 654_321,
      });

    // The dialog preselects the first thread from the store's sidebar list,
    // which only a refresh populates (no ChatScreen mounts here).
    await threads.refresh();
    const before = mock().invocations.length;
    const { instance, closed } = mountDialog(TARGET);
    (document.body.querySelector('[data-testid="forward-confirm"]') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(closed()).toBe(true));

    const calls = invocationsSince(before);
    const stage = calls.find((i) => i.cmd === 'stage_upload');
    expect(stage?.args).toEqual({
      sourcePath: '/storage/threads/t1/uploads/voice-memo.mp3',
      threadId: 't-dst',
    });

    const save = calls.filter((i) => i.cmd === 'thread_save').pop();
    const thread = (save?.args as { thread: StoredThread }).thread;
    const appended = thread.messages[thread.messages.length - 1];
    expect(appended.role).toBe('user');
    expect(appended.content).toContain('voice-memo.mp3');
    expect(appended.attachments).toEqual([
      {
        ...storedAttachment,
        payload: '/storage/threads/t-dst/uploads/staged-copy.mp3',
        size: 654_321,
      },
    ]);

    unmount(instance);
  });

  it('aborts with a clear error when the source file is gone, appending nothing', async () => {
    mock()
      .respond('thread_list', [
        { id: 't-dst', title: 'Destination', createdAt: 0, updatedAt: 0, messageCount: 0 },
      ])
      .respond(
        'stage_upload',
        Object.assign(new Error('No such file or directory'), {
          code: 'io',
          message: 'source file is missing',
        }),
      );

    await threads.refresh();
    const before = mock().invocations.length;
    const { instance } = mountDialog(TARGET);
    (document.body.querySelector('[data-testid="forward-confirm"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      const error = document.body.querySelector('[data-testid="forward-error"]');
      expect(error?.textContent).toContain('voice-memo.mp3');
      expect(error?.textContent).toContain('Nothing was forwarded');
    });

    // Nothing was appended and nothing was saved (only the refresh ran).
    const calls = invocationsSince(before);
    expect(calls.some((i) => i.cmd === 'thread_save')).toBe(false);
    expect(calls.some((i) => i.cmd === 'thread_load')).toBe(false);

    unmount(instance);
  });

  it('keeps the text-only path on the wire: no staging round trip', async () => {
    mock()
      .respond('thread_list', [
        { id: 't-dst', title: 'Destination', createdAt: 0, updatedAt: 0, messageCount: 0 },
      ])
      .respond('thread_load', {
        id: 't-dst',
        title: 'Destination',
        createdAt: 0,
        messages: [],
      })
      .respond('thread_save', {
        id: 't-dst',
        title: 'Destination',
        createdAt: 0,
        updatedAt: 0,
        messageCount: 1,
      });

    await threads.refresh();
    const before = mock().invocations.length;
    const { instance, closed } = mountDialog({ ...TARGET, attachments: undefined, content: 'plain note' });
    (document.body.querySelector('[data-testid="forward-confirm"]') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(closed()).toBe(true));

    const calls = invocationsSince(before);
    expect(calls.some((i) => i.cmd === 'stage_upload')).toBe(false);
    const save = calls.filter((i) => i.cmd === 'thread_save').pop();
    const thread = (save?.args as { thread: StoredThread }).thread;
    expect(thread.messages[thread.messages.length - 1].attachments).toBeNull();

    unmount(instance);
  });
});
