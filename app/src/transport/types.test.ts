import { describe, expect, it } from 'vitest';

import {
  EVENT_INSTALL_PROGRESS,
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
