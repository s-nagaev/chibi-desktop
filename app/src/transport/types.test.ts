import { describe, expect, it } from 'vitest';

import {
  EVENT_INSTALL_PROGRESS,
  EVENT_MODELS,
  type CommandMap,
  type EventPayloadMap,
  type InstallProgressEvent,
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
