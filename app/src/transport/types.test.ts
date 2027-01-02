import { describe, expect, it } from 'vitest';

import {
  EVENT_ATTACHMENT,
  EVENT_INSTALL_PROGRESS,
  EVENT_MODELS,
  EVENT_SHOW_FILE,
  EVENT_TOOL_EVENT,
  type AgentEventEvent,
  type AttachmentEvent,
  type CommandMap,
  type EventPayloadMap,
  type InstallProgressEvent,
  type ReadyInfo,
  type ShowFileEvent,
  type ToolEventEvent,
} from './types';

/** The `finished` variant exactly as the emitter in install.rs builds it. */
type FinishedProgress = Extract<InstallProgressEvent, { phase: 'finished' }>;

// Representative `backend://install_progress` finished payloads, mirroring
// src-tauri/src/install.rs (phase::FINISHED branch): `tail` is always present
// and the outcome extras are nested under `detail`, which `no_nulls` strips
// when null (cancelled).
const FINISHED_PAYLOADS: FinishedProgress[] = [
  {
    phase: 'finished',
    rung: 'backend',
    status: 'installed',
    tail: ['downloading', 'verifying'],
    detail: { binary: '/usr/local/bin/chibi-backend', binDir: '/usr/local/bin' },
  },
  {
    phase: 'finished',
    rung: 'backend',
    status: 'failed',
    tail: ['download interrupted'],
    detail: { reason: 'checksum mismatch', code: 'E_CHECKSUM' },
  },
  {
    phase: 'finished',
    rung: 'backend',
    status: 'cancelled',
    tail: [],
  },
];

describe('InstallProgressEvent shape', () => {
  it('accepts the wire payloads emitted by install.rs (finished variants)', () => {
    for (const payload of FINISHED_PAYLOADS) {
      // Type-level check: the fixture must satisfy the event-map entry for
      // backend://install_progress (compile-time), plus runtime identity.
      const entry: EventPayloadMap[typeof EVENT_INSTALL_PROGRESS] = payload;
      expect(entry).toBe(payload);
    }
  });

  it('exposes tail always and detail per status', () => {
    for (const payload of FINISHED_PAYLOADS) {
      expect(payload.phase).toBe('finished');
      expect(Array.isArray(payload.tail)).toBe(true);
      switch (payload.status) {
        case 'installed':
          expect(payload.detail?.binary).toBeTruthy();
          expect(payload.detail?.binDir).toBeTruthy();
          break;
        case 'failed':
          expect(payload.detail?.reason).toBeTruthy();
          break;
        case 'cancelled':
          expect(payload.detail).toBeUndefined();
          break;
      }
    }
  });
});

describe('model catalog payload', () => {
  it('accepts the list_models answer and the backend://models payload', () => {
    // Compile-time check: the fixture must satisfy the event-map entry for
    // backend://models, and the command's resolve type carries the same shape.
    const catalog: EventPayloadMap[typeof EVENT_MODELS] = {
      models: [
        {
          name: 'glm-5.3-flash',
          provider: 'Melious',
          displayName: 'GLM 5.3 Flash',
          active: true,
          imageGeneration: false,
        },
      ],
      default: { provider: 'Melious', model: 'glm-5.3-flash' },
    };
    const command: CommandMap['list_models'][0] = { threadId: null };

    expect(catalog.models[0].name).toBe(command.threadId ?? 'glm-5.3-flash');
    expect(catalog.default?.model).toBe('glm-5.3-flash');
  });

  it('omits nothing but default when no chat provider is configured', () => {
    // The event strips a null `default` (bridge `no_nulls`), the command
    // answers `null`: both shapes must be assignable.
    const fromEvent: EventPayloadMap[typeof EVENT_MODELS] = { models: [] };
    const fromCommand: CommandMap['list_models'][1] = { models: [], default: null };

    expect(fromEvent.default).toBeUndefined();
    expect(fromCommand.default).toBeNull();
  });
});

describe('tool_event payload', () => {
  it('accepts the start shape (name + args) and the end shape (ok + preview)', () => {
    // Compile-time check: each fixture must satisfy the event-map entry for
    // backend://tool_event.
    const start: EventPayloadMap[typeof EVENT_TOOL_EVENT] = {
      requestId: 'r1',
      threadId: 'thread-1',
      phase: 'start',
      name: 'read_file',
      args: { file_path: '/tmp/notes.md' },
    };
    const end: ToolEventEvent = {
      requestId: 'r1',
      threadId: 'thread-1',
      phase: 'end',
      name: 'read_file',
      ok: true,
      resultPreview: '# Notes',
    };

    expect(start.args).toEqual({ file_path: '/tmp/notes.md' });
    expect(start.ok).toBeUndefined();
    expect(end.args).toBeUndefined();
    expect(end.ok).toBe(true);
    expect(end.resultPreview).toBe('# Notes');
  });

  it('carries the stable toolCallId on both frames and the subagentId of a nested call', () => {
    // Compile-time check: the pairing ids ride the same event-map entry.
    const start: EventPayloadMap[typeof EVENT_TOOL_EVENT] = {
      requestId: 'r1',
      threadId: 'thread-1',
      phase: 'start',
      name: 'grep',
      args: { pattern: 'dock' },
      toolCallId: 'call-1',
      subagentId: 'sa-1',
    };
    const end: EventPayloadMap[typeof EVENT_TOOL_EVENT] = {
      requestId: 'r1',
      threadId: 'thread-1',
      phase: 'end',
      name: 'grep',
      ok: true,
      resultPreview: '2 matches',
      toolCallId: 'call-1',
      subagentId: 'sa-1',
    };

    // Both frames of one call name the same id, which is what pairs them.
    expect(start.toolCallId).toBe('call-1');
    expect(end.toolCallId).toBe(start.toolCallId);
    expect(start.subagentId).toBe('sa-1');
    expect(end.subagentId).toBe('sa-1');

    // A parent-level call omits the subagent id; the bridge may also send a
    // null, which the dock store reads as parent-level too.
    const parent: ToolEventEvent = {
      requestId: 'r2',
      threadId: 'thread-1',
      phase: 'start',
      name: 'read_file',
      toolCallId: 'call-2',
    };
    expect(parent.subagentId).toBeUndefined();
    const parentWithNull: EventPayloadMap[typeof EVENT_TOOL_EVENT] = { ...parent, subagentId: null };
    expect(parentWithNull.subagentId).toBeNull();
  });
});

describe('ready and agent_event opt-ins', () => {
  it('exposes the toolEvents gate and the per-instance subagent id', () => {
    // `toolEvents` is optional on the wire: absent means off (an older bridge).
    const legacyBridge: ReadyInfo = { protocolVersion: 1, commands: [], models: false };
    const currentBridge: ReadyInfo = {
      protocolVersion: 1,
      commands: [],
      models: true,
      subagents: true,
      toolEvents: true,
    };
    expect(legacyBridge.toolEvents).toBeUndefined();
    expect(currentBridge.toolEvents).toBe(true);

    const withId: AgentEventEvent = {
      requestId: 'r1',
      threadId: 'thread-1',
      event: 'started',
      active: 1,
      total: 2,
      name: 'gpt-example',
      id: 'abc-123',
    };
    const legacyEvent: AgentEventEvent = {
      requestId: 'r1',
      threadId: 'thread-1',
      event: 'finished',
      active: 0,
      total: 2,
      name: 'gpt-example',
    };
    expect(withId.id).toBe('abc-123');
    expect(legacyEvent.id).toBeUndefined();
  });
});

describe('media attachment surfaces', () => {
  it('accepts the live and background attachment payloads the bridge emits', () => {
    // Live push: request-scoped, thread-annotated, camelCase.
    const live: EventPayloadMap[typeof EVENT_ATTACHMENT] = {
      requestId: 'r1',
      threadId: 'thread-1',
      kind: 'image',
      mimeType: 'image/png',
      filename: 'cover.png',
      size: 123456,
      source: 'file',
      payload: '/Users/dev/chibi-bot/data/media/1/42/uuid.png',
    };
    const entry: EventPayloadMap[typeof EVENT_ATTACHMENT] = live;
    expect(entry).toBe(live);
    expect(live.kind).toBe('image');

    // Background push (scheduled turn): requestId absent, caption present.
    const background: AttachmentEvent = {
      threadId: 'thread-1',
      kind: 'audio',
      mimeType: 'audio/mpeg',
      filename: 'song.mp3',
      size: 654321,
      source: 'url',
      payload: 'https://example.com/song.mp3',
      caption: 'Made for you',
    };
    expect(background.requestId).toBeUndefined();
    expect(background.caption).toBe('Made for you');
  });

  it('exposes the media gate and the get_attachments history answer', () => {
    // `media` is a server-side advertisement: absent means off (older bridge).
    const legacyBridge: ReadyInfo = { protocolVersion: 1, commands: [], models: true };
    const mediaBridge: ReadyInfo = {
      protocolVersion: 1,
      commands: [],
      models: true,
      media: true,
    };
    expect(legacyBridge.media).toBeUndefined();
    expect(mediaBridge.media).toBe(true);

    // History entry: one flat AttachmentWire per persisted attachment, with
    // the owning message id and role (the get_attachments command answer).
    const history: CommandMap['get_attachments'][1] = [
      {
        threadId: 'thread-1',
        messageId: 1,
        role: 'assistant',
        kind: 'image',
        mimeType: 'image/png',
        filename: 'cover.png',
        size: 123456,
        source: 'file',
        payload: '/data/media/1/42/uuid.png',
      },
      {
        threadId: 'thread-1',
        messageId: 2,
        role: 'user',
        kind: 'file',
        mimeType: 'application/pdf',
        filename: 'report.pdf',
        size: 4096,
        source: 'file',
        payload: '/data/uploads/1/42/uuid',
        caption: 'the report',
      },
    ];
    expect(history[0].role).toBe('assistant');
    expect(history[1].caption).toBe('the report');
  });
});

describe('file pane view command types', () => {
  it('carries the view-file read commands and the tagged ViewFileRead answer', () => {
    const approveArgs: CommandMap['approve_view_file'][0] = { path: '/tmp/notes.md' };
    const readArgs: CommandMap['read_text_file'][0] = {
      path: '/tmp/notes.md',
      maxBytes: null,
    };
    expect(approveArgs.path).toBe('/tmp/notes.md');
    expect(readArgs.maxBytes).toBeNull();

    const text: CommandMap['read_text_file'][1] = {
      kind: 'text',
      content: '# Notes',
      truncated: false,
      size: 7,
      mtime: 1700000000,
    };
    const binary: CommandMap['read_text_file'][1] = { kind: 'binary' };
    // Discriminated union narrowing: the type tag selects the branch.
    expect(text.kind === 'text' ? text.content : '').toBe('# Notes');
    expect(binary.kind === 'binary' ? 'binary' : '').toBe('binary');
  });

  it('carries the file pane save commands', () => {
    const pickArgs: CommandMap['pick_save_view_file_path'][0] = { name: 'notes.md' };
    const saveArgs: CommandMap['save_view_file'][0] = {
      sourcePath: '/tmp/notes.md',
      destinationPath: '/Users/me/Downloads/notes.md',
    };
    expect(pickArgs.name).toBe('notes.md');
    expect(saveArgs.destinationPath).toContain('Downloads');

    const cancelled: CommandMap['pick_save_view_file_path'][1] = null;
    const picked: CommandMap['pick_save_view_file_path'][1] = '/Users/me/Downloads/notes.md';
    const saved: CommandMap['save_view_file'][1] = { savedPath: '/Users/me/Downloads/notes.md' };
    expect(cancelled).toBeNull();
    expect(picked).toContain('notes.md');
    expect(saved.savedPath).toContain('notes.md');
  });
});

describe('show_file event payload', () => {
  it('mirrors the bridge payload: threadId, path, optional requestId', () => {
    const withRequest: EventPayloadMap[typeof EVENT_SHOW_FILE] = {
      threadId: 'thread-1',
      path: '/tmp/notes.md',
      requestId: 'req-1',
    };
    const background: ShowFileEvent = { threadId: 'thread-1', path: '/tmp/notes.md' };
    expect(withRequest.path).toBe('/tmp/notes.md');
    expect(background.requestId).toBeUndefined();
  });
});
