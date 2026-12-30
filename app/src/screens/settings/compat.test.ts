/**
 * Compatible-provider model/projection tests (compatible-providers/plan.md,
 * task 1): the derivation matrix from live dotenv keys, the projection matrix
 * back to scalar edits, and the SettingsModel one-unit draft semantics over a
 * scripted MockTransport. No UI, no backend.
 */
import { beforeEach, describe, expect, it } from 'vitest';

import { transport } from '../../transport';
import type { MockTransport } from '../../transport/mock';
import type { KeyValueWire, SettingsSnapshot } from '../../transport/types';
import {
  compatKeyFor,
  deriveCompatInstances,
  isCompatKey,
  projectCompatEdits,
  type CompatInstance,
  type CompatEdit,
} from './compat';
import { SettingsModel } from './model.svelte';

const mock = () => transport as MockTransport;

function kv(state: 'active' | 'commented' | 'absent', value: string | null, known = true): KeyValueWire {
  return { state, value, known };
}

function snapshot(values: [string, KeyValueWire][], path = '/Users/tester/chibi-bot/settings'): SettingsSnapshot {
  return {
    path,
    existed: true,
    meta: { mtimeMs: 1000, len: 42 },
    values,
    unknownKeys: [],
    missingKeys: [],
    appliedDefaults: [],
  };
}

function liveOf(...pairs: [string, string | null][]): Record<string, string> {
  const live: Record<string, string> = {};
  for (const [key, value] of pairs) {
    if (value !== null) live[key] = value;
  }
  return live;
}

function instance(name: string, type: 'openai' | 'anthropic', apiKey: string, url = ''): CompatInstance {
  return { name, type, apiKey, url };
}

function editsOf(live: Record<string, string>, draft: CompatInstance[]): Map<string, string | null> {
  return new Map(projectCompatEdits(live, draft).map((edit) => [edit.key, edit.value]));
}

beforeEach(() => {
  mock().reset();
  mock().respond('backend_settings_read', snapshot([]));
});

describe('deriveCompatInstances', () => {
  it('derives an instance from API_KEY alone, with an empty URL', () => {
    const live = liveOf(['OPENAICOMPATIBLE_LMSTUDIO_API_KEY', 'sk-local']);
    expect(deriveCompatInstances(live)).toEqual([instance('LMSTUDIO', 'openai', 'sk-local')]);
  });

  it('derives API_KEY plus URL for both prefixes', () => {
    const live = liveOf(
      ['ANTHROPICCOMPATIBLE_PROXY_API_KEY', 'sk-ant'],
      ['ANTHROPICCOMPATIBLE_PROXY_URL', 'https://api.anthropic.com'],
    );
    expect(deriveCompatInstances(live)).toEqual([
      instance('PROXY', 'anthropic', 'sk-ant', 'https://api.anthropic.com'),
    ]);
  });

  it('treats an absent or empty API_KEY as "not an instance" and leaves URL-only orphans alone', () => {
    const live = liveOf(
      ['OPENAICOMPATIBLE_ORPHAN_URL', 'http://localhost:1234/v1'],
      ['OPENAICOMPATIBLE_EMPTY_API_KEY', ''],
    );
    expect(deriveCompatInstances(live)).toEqual([]);
  });

  it('ignores commented-out and unrelated keys', () => {
    const values: [string, KeyValueWire][] = [
      ['OPENAICOMPATIBLE_OLD_API_KEY', kv('commented', 'sk-old')],
      ['OPENAICOMPATIBLE_BAD_KEY', kv('active', 'x')], // not _API_KEY / _URL
      ['OPENAI_COMPATIBLE_X_API_KEY', kv('active', 'x')], // separator mismatch
      ['CUSTOMOPENAI_API_KEY', kv('active', 'sk-built-in')],
    ];
    const live = liveOf(
      ...values.filter(([, kvw]) => kvw.state === 'active').map(([key, kvw]) => [key, kvw.value ?? ''] as [string, string]),
    );
    expect(deriveCompatInstances(live)).toEqual([]);
    expect(isCompatKey('OPENAICOMPATIBLE_OLD_API_KEY')).toBe(true);
    expect(isCompatKey('OPENAI_COMPATIBLE_X_API_KEY')).toBe(false);
  });

  it('picks the openai prefix as the deterministic winner on a both-prefix collision', () => {
    const live = liveOf(
      ['OPENAICOMPATIBLE_DUAL_API_KEY', 'sk-openai'],
      ['ANTHROPICCOMPATIBLE_DUAL_API_KEY', 'sk-anthropic'],
      ['ANTHROPICCOMPATIBLE_DUAL_URL', 'https://anthropic.example'],
    );
    expect(deriveCompatInstances(live)).toEqual([instance('DUAL', 'openai', 'sk-openai')]);
  });

  it('falls through to the anthropic prefix when the openai API key is empty', () => {
    const live = liveOf(
      ['OPENAICOMPATIBLE_HALF_API_KEY', ''],
      ['ANTHROPICCOMPATIBLE_HALF_API_KEY', 'sk-anthropic'],
    );
    expect(deriveCompatInstances(live)).toEqual([instance('HALF', 'anthropic', 'sk-anthropic')]);
  });

  it('uppercases derived names and resolves case-insensitive prefix collisions', () => {
    const live = liveOf(
      ['OPENAICOMPATIBLE_Foo_API_KEY', 'sk-openai'],
      ['ANTHROPICCOMPATIBLE_FOO_API_KEY', 'sk-anthropic'],
    );
    expect(deriveCompatInstances(live)).toEqual([instance('FOO', 'openai', 'sk-openai')]);
  });

  it('sorts derived instances by name', () => {
    const live = liveOf(
      ['ANTHROPICCOMPATIBLE_ZETA_API_KEY', 'k1'],
      ['OPENAICOMPATIBLE_ALPHA_API_KEY', 'k2'],
    );
    expect(deriveCompatInstances(live).map((i) => i.name)).toEqual(['ALPHA', 'ZETA']);
  });
});

describe('projectCompatEdits', () => {
  it('creates a new instance: API_KEY always, URL only when non-empty', () => {
    const edits = editsOf({}, [instance('LMSTUDIO', 'openai', 'sk-local', 'http://localhost:1234/v1')]);
    expect(edits.get('OPENAICOMPATIBLE_LMSTUDIO_API_KEY')).toBe('sk-local');
    expect(edits.get('OPENAICOMPATIBLE_LMSTUDIO_URL')).toBe('http://localhost:1234/v1');

    const noUrl = editsOf({}, [instance('LMSTUDIO', 'openai', 'sk-local')]);
    expect(noUrl.get('OPENAICOMPATIBLE_LMSTUDIO_API_KEY')).toBe('sk-local');
    expect(noUrl.has('OPENAICOMPATIBLE_LMSTUDIO_URL')).toBe(false);
    expect(noUrl.size).toBe(1);
  });

  it('emits no edits when the draft matches the live keys', () => {
    const live = liveOf(
      ['OPENAICOMPATIBLE_LMSTUDIO_API_KEY', 'sk-local'],
      ['OPENAICOMPATIBLE_LMSTUDIO_URL', 'http://localhost:1234/v1'],
    );
    expect(projectCompatEdits(live, [instance('LMSTUDIO', 'openai', 'sk-local', 'http://localhost:1234/v1')])).toEqual([]);
  });

  it('edits a value in place and omits no-op URL writes', () => {
    const live = liveOf(['OPENAICOMPATIBLE_LMSTUDIO_API_KEY', 'sk-old']);
    const edits = projectCompatEdits(live, [instance('LMSTUDIO', 'openai', 'sk-new')]);
    expect(edits).toEqual<CompatEdit[]>([{ key: 'OPENAICOMPATIBLE_LMSTUDIO_API_KEY', value: 'sk-new' }]);
  });

  it('comments out both keys on delete', () => {
    const live = liveOf(
      ['ANTHROPICCOMPATIBLE_GONE_API_KEY', 'sk-ant'],
      ['ANTHROPICCOMPATIBLE_GONE_URL', 'https://x.example'],
    );
    const edits = editsOf(live, []);
    expect(edits.get('ANTHROPICCOMPATIBLE_GONE_API_KEY')).toBeNull();
    expect(edits.get('ANTHROPICCOMPATIBLE_GONE_URL')).toBeNull();
  });

  it('nulls stale keys and writes new ones on rename (mixed case names uppercased)', () => {
    const live = liveOf(['OPENAICOMPATIBLE_OLD_API_KEY', 'sk-x']);
    const edits = editsOf(live, [instance('New_Name', 'openai', 'sk-x')]);
    expect(edits.get('OPENAICOMPATIBLE_OLD_API_KEY')).toBeNull();
    expect(edits.get('OPENAICOMPATIBLE_NEW_NAME_API_KEY')).toBe('sk-x');
  });

  it('moves values to the other prefix and nulls the old keys on type-switch', () => {
    const live = liveOf(
      ['OPENAICOMPATIBLE_DUAL_API_KEY', 'sk-moved'],
      ['OPENAICOMPATIBLE_DUAL_URL', 'http://localhost:1234/v1'],
    );
    const edits = editsOf(live, [instance('DUAL', 'anthropic', 'sk-moved', 'http://localhost:1234/v1')]);
    expect(edits.get('OPENAICOMPATIBLE_DUAL_API_KEY')).toBeNull();
    expect(edits.get('OPENAICOMPATIBLE_DUAL_URL')).toBeNull();
    expect(edits.get('ANTHROPICCOMPATIBLE_DUAL_API_KEY')).toBe('sk-moved');
    expect(edits.get('ANTHROPICCOMPATIBLE_DUAL_URL')).toBe('http://localhost:1234/v1');
  });

  it('comments a URL out when the edit empties it', () => {
    const live = liveOf(
      ['OPENAICOMPATIBLE_LMSTUDIO_API_KEY', 'sk-local'],
      ['OPENAICOMPATIBLE_LMSTUDIO_URL', 'http://localhost:1234/v1'],
    );
    const edits = editsOf(live, [instance('LMSTUDIO', 'openai', 'sk-local')]);
    expect(edits.get('OPENAICOMPATIBLE_LMSTUDIO_URL')).toBeNull();
    expect(edits.has('OPENAICOMPATIBLE_LMSTUDIO_API_KEY')).toBe(false);
  });

  it('nulls the losing prefix keys of a collision even with an untouched draft', () => {
    const live = liveOf(
      ['OPENAICOMPATIBLE_DUAL_API_KEY', 'sk-openai'],
      ['ANTHROPICCOMPATIBLE_DUAL_API_KEY', 'sk-anthropic'],
      ['ANTHROPICCOMPATIBLE_DUAL_URL', 'https://anthropic.example'],
    );
    const edits = editsOf(live, [instance('DUAL', 'openai', 'sk-openai')]);
    expect(edits.get('ANTHROPICCOMPATIBLE_DUAL_API_KEY')).toBeNull();
    expect(edits.get('ANTHROPICCOMPATIBLE_DUAL_URL')).toBeNull();
    expect(edits.has('OPENAICOMPATIBLE_DUAL_API_KEY')).toBe(false);
  });

  it('leaves URL-only orphan keys untouched when no card claims them', () => {
    const live = liveOf(
      ['OPENAICOMPATIBLE_ORPHAN_URL', 'http://localhost:1234/v1'],
      ['ANTHROPICCOMPATIBLE_OTHER_API_KEY', 'sk-ant'],
    );
    const edits = editsOf(live, [instance('OTHER', 'anthropic', 'sk-ant')]);
    expect(edits.size).toBe(0);
  });

  it('writes the API key over an orphan URL key and comments the URL out while the card has none', () => {
    const live = liveOf(['OPENAICOMPATIBLE_CLAIMED_URL', 'http://localhost:1234/v1']);
    const edits = editsOf(live, [instance('CLAIMED', 'openai', 'sk-new')]);
    expect(edits.get('OPENAICOMPATIBLE_CLAIMED_URL')).toBeNull();
    expect(edits.get('OPENAICOMPATIBLE_CLAIMED_API_KEY')).toBe('sk-new');

    const kept = editsOf(live, [instance('CLAIMED', 'openai', 'sk-new', 'http://localhost:1234/v1')]);
    // Matching URL stays untouched (no-op), the API key is still written.
    expect(kept.has('OPENAICOMPATIBLE_CLAIMED_URL')).toBe(false);
    expect(kept.get('OPENAICOMPATIBLE_CLAIMED_API_KEY')).toBe('sk-new');
  });

  it('ignores cards with an empty API key and lets the first card win a duplicate name', () => {
    const edits = editsOf({}, [
      instance('EMPTY', 'openai', ''),
      instance('DUP', 'openai', 'sk-first'),
      instance('DUP', 'anthropic', 'sk-second'),
    ]);
    expect(edits.size).toBe(1);
    expect(edits.get('OPENAICOMPATIBLE_DUP_API_KEY')).toBe('sk-first');
    expect(edits.has('ANTHROPICCOMPATIBLE_DUP_API_KEY')).toBe(false);
  });

  it('builds keys through compatKeyFor with an uppercased name', () => {
    expect(compatKeyFor({ name: 'lmStudio', type: 'openai' }, 'API_KEY')).toBe('OPENAICOMPATIBLE_LMSTUDIO_API_KEY');
    expect(compatKeyFor({ name: 'proxy', type: 'anthropic' }, 'URL')).toBe('ANTHROPICCOMPATIBLE_PROXY_URL');
  });
});

describe('SettingsModel compatible-instance integration', () => {
  const LM_KEYS: [string, KeyValueWire][] = [
    ['OPENAICOMPATIBLE_LMSTUDIO_API_KEY', kv('active', 'sk-local')],
    ['OPENAICOMPATIBLE_LMSTUDIO_URL', kv('active', 'http://localhost:1234/v1')],
    ['SOME_LEGACY_KEY', kv('active', 'legacy')],
  ];

  it('derives instances at load and keeps compat keys out of the other-keys card', async () => {
    mock().respond('backend_settings_read', snapshot(LM_KEYS));
    const model = new SettingsModel();
    await model.load();

    expect(model.compatSaved).toEqual([instance('LMSTUDIO', 'openai', 'sk-local', 'http://localhost:1234/v1')]);
    expect(model.compatDraft).toEqual(model.compatSaved);
    expect(model.unknownValues).toEqual([['SOME_LEGACY_KEY', 'legacy']]);
  });

  it('surfaces orphan and commented compat keys in other-keys while consumed keys stay hidden', async () => {
    mock().respond(
      'backend_settings_read',
      snapshot([
        ['OPENAICOMPATIBLE_LMSTUDIO_API_KEY', kv('active', 'sk-local')],
        ['OPENAICOMPATIBLE_LMSTUDIO_URL', kv('active', 'http://localhost:1234/v1')],
        // URL-only orphan: no live API key for ORPHAN, so no card claims it.
        ['OPENAICOMPATIBLE_ORPHAN_URL', kv('active', 'http://localhost:9999/v1')],
        // Commented-out compat key of an unmanaged name: unclaimed too.
        ['ANTHROPICCOMPATIBLE_OLD_API_KEY', kv('commented', 'sk-old')],
        // Commented compat key of a managed name: the name is consumed, the
        // key stays hidden along with the rest of the instance's keys.
        ['ANTHROPICCOMPATIBLE_LMSTUDIO_API_KEY', kv('commented', 'sk-x')],
        ['SOME_LEGACY_KEY', kv('active', 'legacy')],
      ]),
    );
    const model = new SettingsModel();
    await model.load();

    expect(model.compatSaved).toEqual([instance('LMSTUDIO', 'openai', 'sk-local', 'http://localhost:1234/v1')]);
    expect(model.unknownValues).toEqual([
      ['OPENAICOMPATIBLE_ORPHAN_URL', 'http://localhost:9999/v1'],
      // Commented keys keep their name on the card but never their stored value.
      ['ANTHROPICCOMPATIBLE_OLD_API_KEY', null],
      ['SOME_LEGACY_KEY', 'legacy'],
    ]);
  });

  it('treats a pure card reorder as unchanged (order-insensitive diff)', async () => {
    mock().respond(
      'backend_settings_read',
      snapshot([
        ['OPENAICOMPATIBLE_ALPHA_API_KEY', kv('active', 'k2')],
        ['ANTHROPICCOMPATIBLE_ZETA_API_KEY', kv('active', 'k1')],
      ]),
    );
    const model = new SettingsModel();
    await model.load();

    expect(model.compatSaved.map((i) => i.name)).toEqual(['ALPHA', 'ZETA']);
    model.setCompatInstances([model.compatSaved[1], model.compatSaved[0]]);
    expect(model.isCompatChanged()).toBe(false);
    expect(model.changedCount).toBe(0);
  });

  it('counts the instance list as one dirty unit and restores it on discard', async () => {
    mock().respond('backend_settings_read', snapshot(LM_KEYS));
    const model = new SettingsModel();
    await model.load();

    model.setCompatInstances([
      instance('LMSTUDIO', 'openai', 'sk-changed'),
      instance('PROXY', 'anthropic', 'sk-ant'),
    ]);
    expect(model.isCompatChanged()).toBe(true);
    expect(model.changedCount).toBe(1);

    model.discard();
    expect(model.isCompatChanged()).toBe(false);
    expect(model.compatDraft).toEqual(model.compatSaved);
  });

  it('projects instance edits onto scalar edits on save and re-derives the saved side', async () => {
    mock().respond('backend_settings_read', snapshot(LM_KEYS));
    const model = new SettingsModel();
    await model.load();

    model.setCompatInstances([instance('LMStudio', 'openai', 'sk-local-2', 'http://localhost:1234/v1')]);
    mock().respond(
      'backend_settings_save',
      snapshot([
        ['OPENAICOMPATIBLE_LMSTUDIO_API_KEY', kv('active', 'sk-local-2')],
        ['OPENAICOMPATIBLE_LMSTUDIO_URL', kv('active', 'http://localhost:1234/v1')],
      ]),
    );
    const outcome = await model.save();

    expect(outcome.ok).toBe(true);
    const saves = mock().invocations.filter((c) => c.cmd === 'backend_settings_save');
    expect(saves[saves.length - 1].args).toEqual({
      request: {
        edits: [
          { key: 'OPENAICOMPATIBLE_LMSTUDIO_API_KEY', value: 'sk-local-2' },
        ],
        force: false,
      },
    });
    // Round-trip: the saved side re-derived from the snapshot carries the
    // uppercased name, so the bar is clean again.
    expect(model.isCompatChanged()).toBe(false);
    expect(model.compatSaved[0]?.name).toBe('LMSTUDIO');
  });

  it('nulls stale keys on rename through the save path', async () => {
    mock().respond('backend_settings_read', snapshot(LM_KEYS));
    const model = new SettingsModel();
    await model.load();

    model.setCompatInstances([instance('RENAMED', 'openai', 'sk-local', 'http://localhost:1234/v1')]);
    mock().respond('backend_settings_save', snapshot([]));
    await model.save();

    const saves = mock().invocations.filter((c) => c.cmd === 'backend_settings_save');
    const edits = (saves[saves.length - 1].args as { request: { edits: CompatEdit[] } }).request.edits;
    expect(edits).toContainEqual({ key: 'OPENAICOMPATIBLE_LMSTUDIO_API_KEY', value: null });
    expect(edits).toContainEqual({ key: 'OPENAICOMPATIBLE_LMSTUDIO_URL', value: null });
    expect(edits).toContainEqual({ key: 'OPENAICOMPATIBLE_RENAMED_API_KEY', value: 'sk-local' });
    expect(edits).toContainEqual({ key: 'OPENAICOMPATIBLE_RENAMED_URL', value: 'http://localhost:1234/v1' });
  });

  it('cleans up collision losers on save even when the draft is untouched', async () => {
    mock().respond(
      'backend_settings_read',
      snapshot([
        ['OPENAICOMPATIBLE_DUAL_API_KEY', kv('active', 'sk-openai')],
        ['ANTHROPICCOMPATIBLE_DUAL_API_KEY', kv('active', 'sk-anthropic')],
      ]),
    );
    const model = new SettingsModel();
    await model.load();

    expect(model.isCompatChanged()).toBe(false);
    mock().respond('backend_settings_save', snapshot([['OPENAICOMPATIBLE_DUAL_API_KEY', kv('active', 'sk-openai')]]));
    await model.save();

    const saves = mock().invocations.filter((c) => c.cmd === 'backend_settings_save');
    const edits = (saves[saves.length - 1].args as { request: { edits: CompatEdit[] } }).request.edits;
    expect(edits).toEqual([{ key: 'ANTHROPICCOMPATIBLE_DUAL_API_KEY', value: null }]);
  });

  it('derives instances again on discard and reload-from-disk (conflict flow)', async () => {
    mock().respond('backend_settings_read', snapshot([]));
    const model = new SettingsModel();
    await model.load();

    model.setCompatInstances([instance('DRAFT', 'openai', 'sk-draft')]);
    mock().respond('backend_settings_reload', snapshot(LM_KEYS));
    await model.load(true);

    expect(model.compatSaved).toEqual([instance('LMSTUDIO', 'openai', 'sk-local', 'http://localhost:1234/v1')]);
    expect(model.compatDraft).toEqual(model.compatSaved);
    expect(model.isCompatChanged()).toBe(false);
  });
});
