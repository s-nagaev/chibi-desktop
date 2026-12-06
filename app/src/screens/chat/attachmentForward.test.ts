import { describe, expect, it } from 'vitest';

import { transport } from '../../transport';
import type { MockTransport } from '../../transport/mock';
import type { StoredAttachment, StoredThread } from '../../transport/types';
import { threads } from '../../stores/threads.svelte';
import { entryFromPayload, isFileForwardEntry, payloadFromAttachment } from './forward';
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
    expect(payload.model).toBe('glm-5.3');
    expect(payload.thoughts).toBe('thinking out loud');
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
