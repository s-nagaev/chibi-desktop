import { describe, expect, it } from 'vitest';

import type { StoredDock } from '../../transport/types';
import { fromStoredDock, toStoredDock } from './state.dockPersist';
import { DOCK_TTL_MS } from './state.docks';
import type { ChatDockState, DockSubRow, DockToolRow } from './state.types';

/** A terminal main-level tool row. */
function doneTool(extra: Partial<DockToolRow> = {}): DockToolRow {
  return {
    id: 'call-1',
    requestId: 'req-1',
    name: 'read_file',
    args: { file_path: '/tmp/a.txt' },
    state: 'done',
    ok: true,
    resultPreview: 'contents',
    startedAt: 1000,
    endedAt: 1200,
    expiresAt: 1200 + DOCK_TTL_MS,
    ...extra,
  };
}

/** A terminal subagent row with one nested call. */
function doneSub(extra: Partial<DockSubRow> = {}): DockSubRow {
  return {
    id: 'abcd-0001',
    tag: 'sa-abcd',
    requestId: 'req-1',
    name: 'researcher',
    model: 'glm-5.3-flash',
    task: 'look it up',
    state: 'done',
    startedAt: 1000,
    endedAt: 1500,
    expiresAt: 1500 + DOCK_TTL_MS,
    calls: [
      {
        id: 'call-2',
        requestId: 'req-1',
        name: 'grep',
        state: 'done',
        ok: true,
        startedAt: 1100,
        endedAt: 1300,
        expiresAt: 1300 + DOCK_TTL_MS,
      },
    ],
    ...extra,
  };
}

const noLive: ReadonlySet<string> = new Set();

describe('toStoredDock', () => {
  it('returns null for a record with no rows', () => {
    expect(toStoredDock({ tools: [], subs: [] })).toBeNull();
  });

  it('copies both row kinds and their nested calls into plain objects', () => {
    const dock: ChatDockState = { tools: [doneTool()], subs: [doneSub()] };
    const stored = toStoredDock(dock);
    expect(stored).toEqual({
      tools: [
        {
          id: 'call-1',
          requestId: 'req-1',
          name: 'read_file',
          args: { file_path: '/tmp/a.txt' },
          state: 'done',
          ok: true,
          resultPreview: 'contents',
          startedAt: 1000,
          endedAt: 1200,
          expiresAt: 1200 + DOCK_TTL_MS,
        },
      ],
      subs: [
        {
          id: 'abcd-0001',
          tag: 'sa-abcd',
          requestId: 'req-1',
          name: 'researcher',
          model: 'glm-5.3-flash',
          task: 'look it up',
          state: 'done',
          startedAt: 1000,
          endedAt: 1500,
          expiresAt: 1500 + DOCK_TTL_MS,
          calls: [
            {
              id: 'call-2',
              requestId: 'req-1',
              name: 'grep',
              state: 'done',
              ok: true,
              startedAt: 1100,
              endedAt: 1300,
              expiresAt: 1300 + DOCK_TTL_MS,
            },
          ],
        },
      ],
    });
  });

  it('shares no row or args object with the live record', () => {
    const dock: ChatDockState = { tools: [doneTool()], subs: [doneSub()] };
    const stored = toStoredDock(dock);
    expect(stored).not.toBeNull();
    if (stored === null) return;
    expect(stored.tools[0]).not.toBe(dock.tools[0]);
    expect(stored.tools[0].args).not.toBe(dock.tools[0].args);
    expect(stored.subs[0]).not.toBe(dock.subs[0]);
    expect(stored.subs[0].calls[0]).not.toBe(dock.subs[0].calls[0]);
    // A later change to the live row leaves the snapshot alone.
    dock.tools[0].state = 'error';
    dock.tools[0].name = 'changed';
    expect(stored.tools[0].state).toBe('done');
    expect(stored.tools[0].name).toBe('read_file');
  });

  it('omits an undefined field and keeps a null model', () => {
    const dock: ChatDockState = {
      tools: [
        {
          id: 'c1',
          requestId: 'r1',
          name: 'bash',
          state: 'running',
          startedAt: 5,
        },
      ],
      subs: [
        {
          id: 'abcd-0002',
          tag: 'sa-abcd',
          requestId: 'r1',
          name: 'subagent',
          model: null,
          state: 'running',
          startedAt: 5,
          calls: [],
        },
      ],
    };
    const stored = toStoredDock(dock);
    expect(stored).not.toBeNull();
    if (stored === null) return;
    expect('args' in stored.tools[0]).toBe(false);
    expect('ok' in stored.tools[0]).toBe(false);
    expect('endedAt' in stored.tools[0]).toBe(false);
    expect('deadReckoned' in stored.tools[0]).toBe(false);
    expect(stored.subs[0].model).toBeNull();
    expect('task' in stored.subs[0]).toBe(false);
    expect('delegateCallId' in stored.subs[0]).toBe(false);
  });
});

describe('fromStoredDock', () => {
  it('round-trips a terminal tool row lost in the snapshot', () => {
    const live: ChatDockState = { tools: [doneTool()], subs: [] };
    const stored = toStoredDock(live) as StoredDock;
    const back = fromStoredDock(stored, {
      now: 2000,
      snapshotAt: 2000,
      liveRequestIds: noLive,
    });
    expect(back).toEqual(live);
  });

  it('round-trips a subagent row and its nested calls, tag included', () => {
    const live: ChatDockState = { tools: [], subs: [doneSub()] };
    const stored = toStoredDock(live) as StoredDock;
    const back = fromStoredDock(stored, {
      now: 2000,
      snapshotAt: 2000,
      liveRequestIds: noLive,
    });
    expect(back).toEqual(live);
  });

  it('round-trips a running row whose request is still live', () => {
    const running: ChatDockState = {
      tools: [
        {
          id: 'c1',
          requestId: 'r-live',
          name: 'bash',
          state: 'running',
          startedAt: 1000,
        },
      ],
      subs: [],
    };
    const stored = toStoredDock(running) as StoredDock;
    const back = fromStoredDock(stored, {
      now: 2000,
      snapshotAt: 2000,
      liveRequestIds: new Set(['r-live']),
    });
    expect(back).toEqual(running);
  });

  it('returns null for a missing, empty or unusable snapshot', () => {
    const options = { now: 2000, snapshotAt: 2000, liveRequestIds: noLive };
    expect(fromStoredDock(null, options)).toBeNull();
    expect(fromStoredDock(undefined, options)).toBeNull();
    expect(fromStoredDock({ tools: [], subs: [] }, options)).toBeNull();
    expect(fromStoredDock(3 as unknown as StoredDock, options)).toBeNull();
  });

  it('turns a running tool row of a dead request stale on the snapshot clock', () => {
    const stored: StoredDock = {
      tools: [
        {
          id: 'c1',
          requestId: 'req-dead',
          name: 'bash',
          args: { cmd: 'ls' },
          state: 'running',
          startedAt: 100,
        },
      ],
      subs: [],
    };
    const back = fromStoredDock(stored, {
      now: 1000,
      snapshotAt: 400,
      liveRequestIds: noLive,
    });
    expect(back?.tools).toEqual([
      {
        id: 'c1',
        requestId: 'req-dead',
        name: 'bash',
        args: { cmd: 'ls' },
        state: 'stale',
        startedAt: 100,
        endedAt: 400,
        expiresAt: 400 + DOCK_TTL_MS,
      },
    ]);
  });

  it('turns a running subagent row and its nested call stale too', () => {
    const stored: StoredDock = {
      tools: [],
      subs: [
        {
          id: 'abcd-0003',
          tag: 'whatever',
          requestId: 'req-dead',
          name: 'researcher',
          model: 'glm-5.3-flash',
          state: 'running',
          startedAt: 100,
          calls: [
            {
              id: 'k1',
              requestId: 'req-dead',
              name: 'grep',
              state: 'running',
              startedAt: 150,
            },
          ],
        },
      ],
    };
    const back = fromStoredDock(stored, {
      now: 1000,
      snapshotAt: 400,
      liveRequestIds: noLive,
    });
    expect(back?.subs[0]).toMatchObject({
      id: 'abcd-0003',
      tag: 'sa-abcd',
      state: 'stale',
      startedAt: 100,
      endedAt: 400,
      expiresAt: 400 + DOCK_TTL_MS,
    });
    expect(back?.subs[0].calls[0]).toMatchObject({
      id: 'k1',
      state: 'stale',
      startedAt: 150,
      endedAt: 400,
      expiresAt: 400 + DOCK_TTL_MS,
    });
  });

  it('keeps a running row live when its request is pending', () => {
    const stored: StoredDock = {
      tools: [
        {
          id: 'c1',
          requestId: 'req-live',
          name: 'bash',
          state: 'running',
          startedAt: 100,
        },
      ],
      subs: [
        {
          id: 'abcd-0004',
          tag: 'sa-abcd',
          requestId: 'req-live',
          name: 'researcher',
          model: 'glm-5.3-flash',
          state: 'running',
          startedAt: 100,
          calls: [],
        },
      ],
    };
    const back = fromStoredDock(stored, {
      now: 1000,
      snapshotAt: 400,
      liveRequestIds: new Set(['req-live']),
    });
    expect(back?.tools[0].state).toBe('running');
    expect(back?.tools[0].endedAt).toBeUndefined();
    expect(back?.tools[0].expiresAt).toBeUndefined();
    expect(back?.subs[0].state).toBe('running');
    expect(back?.subs[0].expiresAt).toBeUndefined();
  });

  it('falls back to now for the stale timing when the snapshot time is unknown', () => {
    const stored: StoredDock = {
      tools: [
        { id: 'c1', requestId: 'req-dead', name: 'bash', state: 'running', startedAt: 100 },
      ],
      subs: [],
    };
    const back = fromStoredDock(stored, {
      now: 1000,
      snapshotAt: null,
      liveRequestIds: noLive,
    });
    expect(back?.tools[0]).toMatchObject({
      state: 'stale',
      endedAt: 1000,
      expiresAt: 1000 + DOCK_TTL_MS,
    });
  });

  it('clamps the stale timing to the row start and to now', () => {
    // A snapshot time older than the row start (clock skew) clamps to the
    // start; a snapshot time in the future clamps to now.
    const before: StoredDock = {
      tools: [
        { id: 'c1', requestId: 'r-dead', name: 'bash', state: 'running', startedAt: 900 },
      ],
      subs: [],
    };
    expect(
      fromStoredDock(before, { now: 1000, snapshotAt: 400, liveRequestIds: noLive })?.tools[0],
    ).toMatchObject({ endedAt: 900, expiresAt: 900 + DOCK_TTL_MS });

    const ahead: StoredDock = {
      tools: [
        { id: 'c2', requestId: 'r-dead', name: 'bash', state: 'running', startedAt: 100 },
      ],
      subs: [],
    };
    expect(
      fromStoredDock(ahead, { now: 1000, snapshotAt: 5000, liveRequestIds: noLive })?.tools[0],
    ).toMatchObject({ endedAt: 1000, expiresAt: 1000 + DOCK_TTL_MS });
  });

  it('drops a terminal row whose countdown ran out', () => {
    const stored: StoredDock = {
      tools: [doneTool({ expiresAt: 500 + DOCK_TTL_MS, endedAt: 500 })],
      subs: [doneSub({ expiresAt: 500 + DOCK_TTL_MS, endedAt: 500 })],
    };
    const back = fromStoredDock(stored, {
      now: 500 + DOCK_TTL_MS,
      snapshotAt: 500,
      liveRequestIds: noLive,
    });
    expect(back).toBeNull();
  });

  it('drops a nested call whose countdown ran out while keeping its subagent row', () => {
    const stored: StoredDock = {
      tools: [],
      subs: [
        doneSub({
          expiresAt: 9000 + DOCK_TTL_MS,
          calls: [
            {
              id: 'k1',
              requestId: 'req-1',
              name: 'grep',
              state: 'done',
              startedAt: 1100,
              endedAt: 1200,
              expiresAt: 500 + DOCK_TTL_MS,
            },
            {
              id: 'k2',
              requestId: 'req-1',
              name: 'read_file',
              state: 'done',
              startedAt: 1100,
              endedAt: 8000,
              expiresAt: 8000 + DOCK_TTL_MS,
            },
          ],
        }),
      ],
    };
    const back = fromStoredDock(stored, {
      now: 500 + DOCK_TTL_MS + 1,
      snapshotAt: 500 + DOCK_TTL_MS,
      liveRequestIds: noLive,
    });
    expect(back?.subs[0].calls.map((row) => row.id)).toEqual(['k2']);
  });

  it('drops a computed stale row whose countdown already ran out', () => {
    const stored: StoredDock = {
      tools: [
        { id: 'c1', requestId: 'r-dead', name: 'bash', state: 'running', startedAt: 100 },
      ],
      subs: [],
    };
    const back = fromStoredDock(stored, {
      now: 500 + DOCK_TTL_MS + 1,
      snapshotAt: 500,
      liveRequestIds: noLive,
    });
    expect(back).toBeNull();
  });

  it('keeps the countdown of a row already persisted as stale', () => {
    const stored: StoredDock = {
      tools: [
        {
          id: 'c1',
          requestId: 'r-dead',
          name: 'bash',
          state: 'stale',
          startedAt: 100,
          endedAt: 400,
          expiresAt: 400 + DOCK_TTL_MS,
        },
      ],
      subs: [],
    };
    // Earlier than the stored deadline: the row comes back with its own times,
    // not a fresh countdown from `now`.
    const back = fromStoredDock(stored, {
      now: 1000,
      snapshotAt: 1000,
      liveRequestIds: noLive,
    });
    expect(back?.tools[0]).toMatchObject({
      state: 'stale',
      startedAt: 100,
      endedAt: 400,
      expiresAt: 400 + DOCK_TTL_MS,
    });
  });

  it('drops malformed rows and keeps the rest of the record', () => {
    const raw = {
      tools: [
        { id: '', requestId: 'r', name: 'bash', state: 'done', startedAt: 1 },
        { id: 'no-name', requestId: 'r', state: 'done', startedAt: 1 },
        { id: 'bad-start', requestId: 'r', name: 'bash', state: 'done', startedAt: 'soon' },
        { id: 'bad-state', requestId: 'r', name: 'bash', state: 'weird', startedAt: 1 },
        'not a row',
        doneTool(),
      ],
      subs: [
        { id: 'x', name: 'subagent', model: 'm', state: 'done', startedAt: 1, calls: 'nope' },
        { id: 'y', name: 'subagent', model: 'm', state: 'done', calls: [] },
      ],
    } as unknown as StoredDock;
    const back = fromStoredDock(raw, {
      now: 2000,
      snapshotAt: 2000,
      liveRequestIds: noLive,
    });
    expect(back?.tools.map((row) => row.id)).toEqual(['call-1']);
    expect(back?.subs).toHaveLength(1);
    expect(back?.subs[0]).toMatchObject({ id: 'x', requestId: '', tag: 'sa-x', calls: [] });
  });

  it('ignores a field of the wrong type instead of dropping the row', () => {
    const raw = {
      tools: [
        {
          id: 'c1',
          requestId: 7,
          name: 'bash',
          args: 'not-an-object-is-fine',
          ok: 'yes',
          resultPreview: 42,
          state: 'done',
          startedAt: 100,
          endedAt: 'later',
          expiresAt: 'never',
          deadReckoned: 'sure',
        },
      ],
      subs: [],
    } as unknown as StoredDock;
    const back = fromStoredDock(raw, {
      now: 2000,
      snapshotAt: 2000,
      liveRequestIds: noLive,
    });
    expect(back?.tools).toEqual([
      {
        id: 'c1',
        requestId: '',
        name: 'bash',
        args: 'not-an-object-is-fine',
        state: 'done',
        startedAt: 100,
      },
    ]);
  });

  it('re-derives unique tags for duplicated or missing stored tags', () => {
    const stored: StoredDock = {
      tools: [],
      subs: [
        {
          id: 'abcd-0001',
          tag: 'sa-abcd',
          requestId: 'r',
          name: 'first',
          model: null,
          state: 'done',
          startedAt: 100,
          endedAt: 100,
          expiresAt: 100 + DOCK_TTL_MS,
          calls: [],
        },
        {
          id: 'abcd-0002',
          tag: 'sa-abcd',
          requestId: 'r',
          name: 'second',
          model: null,
          state: 'done',
          startedAt: 100,
          endedAt: 100,
          expiresAt: 100 + DOCK_TTL_MS,
          calls: [],
        },
        {
          id: 'abcd-0003',
          tag: '',
          requestId: 'r',
          name: 'third',
          model: null,
          state: 'done',
          startedAt: 100,
          endedAt: 100,
          expiresAt: 100 + DOCK_TTL_MS,
          calls: [],
        },
      ],
    };
    const back = fromStoredDock(stored, {
      now: 2000,
      snapshotAt: 2000,
      liveRequestIds: noLive,
    });
    const tags = back?.subs.map((row) => row.tag) ?? [];
    expect(tags).toEqual(['sa-abcd', 'sa-abcd-', 'sa-abcd-0']);
    expect(new Set(tags).size).toBe(tags.length);
  });
});
