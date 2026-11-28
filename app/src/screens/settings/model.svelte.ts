/**
 * Settings screen state machine (design-doc §6.2/§6.4): draft vs saved backend
 * dotenv values, TUI-typed-editor validation, save-blocking, unsaved-changes
 * tracking, and the disk-conflict flow over the transport commands
 * (`backend_settings_read` / `_reload` / `_save` / `_check_conflict`).
 *
 * The lossless engine and the (mtime, len) external-edit guard live Rust-side;
 * a save that hits the guard rejects with `code: "changed_on_disk"`, which this
 * model surfaces as the conflict banner state. "Keep my changes" arms a forced
 * save that overwrites the disk version.
 */
import { transport } from '../../transport';
import { asCmdError } from '../../transport/types';
import type { KeyValueWire, SettingsSnapshot } from '../../transport/types';
import {
  deriveCompatInstances,
  isCompatKey,
  isConsumedCompatKey,
  managedCompatNames,
  projectCompatEdits,
  type CompatInstance,
  type CompatLiveKeys,
} from './compat';
import { SECTIONS, defOf, sectionById, type KeyDef } from './registry';

export type BackendValue = string | boolean;

export interface SaveOutcome {
  ok: boolean;
  /** Validation blocked the save (per-key errors are in `errors`). */
  blocked?: boolean;
  /** The disk version moved under us; the conflict banner is up. */
  conflict?: boolean;
  message?: string;
}

const INT_RE = /^-?\d+$/;
const FLOAT_RE = /^-?\d+(\.\d+)?$/;

/**
 * Keys the owner excluded from the UI (design-doc §6.3): the pinned
 * MAX_CONVERSATION_AGE_MINUTES, every Telegram key (§2 + §13), the Google CSE
 * keys and the DynamoDB keys, plus the telegram-era UI keys the owner removed
 * from the mockup entirely (they are active lines in the first-run template,
 * so without the filter they would surface in the "Other keys" card). The
 * lossless engine keeps preserving them in the
 * file Rust-side; the frontend only refuses to render or transmit them.
 */
const RETIRED_KEY_PREFIXES = ['TELEGRAM_', 'GOOGLE_SEARCH_', 'AWS_', 'DDB_'];
const RETIRED_KEYS = new Set([
  'MAX_CONVERSATION_AGE_MINUTES',
  'USERS_WHITELIST',
  'GROUPS_WHITELIST',
  'ALLOW_BOTS',
  'WEBAPP_URL',
  'ANSWER_DIRECT_MESSAGES_ONLY',
  'MESSAGE_FOR_DISALLOWED_USERS',
  'BOT_NAME',
  'PUBLIC_MODE',
  'HIDE_MODELS',
  'HIDE_IMAGINE',
  'IMAGE_GENERATIONS_WHITELIST',
]);

function isRetiredKey(key: string): boolean {
  return RETIRED_KEYS.has(key) || RETIRED_KEY_PREFIXES.some((p) => key.startsWith(p));
}

function sameValue(a: BackendValue | undefined, b: BackendValue | undefined): boolean {
  if (typeof a === 'boolean' || typeof b === 'boolean') return a === b;
  return String(a ?? '') === String(b ?? '');
}

function defValue(d: KeyDef): BackendValue {
  return typeof d.def === 'boolean' ? d.def : String(d.def);
}

export class SettingsModel {
  /** True once a snapshot (read or reload) has been adopted. */
  loaded = $state(false);
  /** Absolute path of the backend dotenv file, from the snapshot. */
  path = $state('');
  /** Edited values (bool keys hold booleans, everything else strings). */
  draft = $state<Record<string, BackendValue>>({});
  /** Values as of the last successful load/save. */
  saved = $state<Record<string, BackendValue>>({});
  /** Live validation message per key (absent = valid). */
  errors = $state<Record<string, string>>({});
  /** Unknown file keys (read-only display, preserved verbatim by the engine). */
  unknownValues = $state<[string, string | null][]>([]);
  /** Disk-conflict banner visibility (§6.4). */
  conflictVisible = $state(false);
  /** Set by "Keep my changes": the next save carries `force: true`. */
  forceNextSave = $state(false);
  /** Providers rows in configured-first order (refreshed on load/save/reset). */
  providerOrder = $state<KeyDef[]>([]);
  /**
   * Compatible-provider instances derived from the live compat keys as of the
   * last load/save (the saved side of the one-unit instance diff).
   */
  compatSaved = $state<CompatInstance[]>([]);
  /** Editable instance cards (the draft side of the one-unit instance diff). */
  compatDraft = $state<CompatInstance[]>([]);
  /** Active compat keys on disk as of the last load/save (projection base). */
  compatLive = $state<CompatLiveKeys>({});

  // -- app-level location/mode controls, derived from the keys they govern --

  get chromaLocation(): 'local' | 'remote' {
    return String(this.draft['CHROMA_HOST'] ?? '') !== '' ? 'remote' : 'local';
  }

  get storageMode(): 'local' | 'redis' {
    return String(this.draft['REDIS'] ?? '') !== '' ? 'redis' : 'local';
  }

  /** Load the file, generating it Rust-side when missing (`section 5.5`). */
  async load(reload = false): Promise<void> {
    const snap = await transport.invoke(reload ? 'backend_settings_reload' : 'backend_settings_read');
    this.adopt(snap);
  }

  /** Adopt a wire snapshot as both the saved base and the fresh draft. */
  adopt(snap: SettingsSnapshot): void {
    const file = new Map(snap.values);
    const next: Record<string, BackendValue> = {};
    for (const section of sectionList()) {
      for (const d of section.keys) {
        if (d.app) continue; // app-enum rows derive from the keys they control
        next[d.k] = fromWire(d, file.get(d.k));
      }
    }
    this.path = snap.path;
    this.draft = next;
    this.saved = { ...next };
    this.errors = {};
    this.adoptCompat(snap.values);
    this.unknownValues = unknownOtherValues(snap.values, this.compatLive);
    this.conflictVisible = false;
    this.forceNextSave = false;
    this.loaded = true;
    this.refreshProviderOrder();
  }

  /**
   * Derive the compatible-provider instances from the snapshot's live compat
   * keys and reset both sides of the one-unit diff (fresh draft == saved).
   */
  private adoptCompat(values: [string, KeyValueWire][]): void {
    this.compatLive = liveCompatKeys(values);
    this.compatSaved = deriveCompatInstances(this.compatLive);
    this.compatDraft = this.compatSaved.map((instance) => ({ ...instance }));
  }

  /** Reorder the provider rows: configured first, alphabetical inside each group. */
  refreshProviderOrder(): void {
    const providers = sectionById('providers');
    if (!providers) return;
    const setKeys: KeyDef[] = [];
    const defKeys: KeyDef[] = [];
    for (const d of providers.keys) {
      (this.isSet(d) ? setKeys : defKeys).push(d);
    }
    const byName = (a: KeyDef, b: KeyDef) => a.k.localeCompare(b.k);
    setKeys.sort(byName);
    defKeys.sort(byName);
    this.providerOrder = [...setKeys, ...defKeys];
  }

  /** "Set" = the draft value differs from the shipped default. */
  isSet(d: KeyDef): boolean {
    if (d.app && d.appKey) {
      const current = d.appKey === 'chromaLocation' ? this.chromaLocation : this.storageMode;
      return current !== String(d.def);
    }
    return !sameValue(this.draft[d.k], defValue(d));
  }

  /** A dotenv key changed relative to the last saved state. */
  isKeyChanged(key: string): boolean {
    return !sameValue(this.draft[key], this.saved[key]);
  }

  /** Keys whose value differs from the saved state, in registry order. */
  changedKeys(): string[] {
    const changed: string[] = [];
    for (const section of sectionList()) {
      for (const d of section.keys) {
        if (d.app) continue;
        if (this.isKeyChanged(d.k)) changed.push(d.k);
      }
    }
    return changed;
  }

  get changedCount(): number {
    // The compatible-instance list counts as one dirty unit regardless of how
    // many cards moved.
    return this.changedKeys().length + (this.isCompatChanged() ? 1 : 0);
  }

  // -- compatible-provider instances (one draft unit) --------------------------

  /** Replace the editable instance cards (the renderer's single entry point). */
  setCompatInstances(instances: CompatInstance[]): void {
    this.compatDraft = instances;
  }

  /** The instance list differs from the last saved state (as one unit). */
  isCompatChanged(): boolean {
    return !sameInstances(this.compatDraft, this.compatSaved);
  }

  // -- editing ---------------------------------------------------------------

  /** Write a draft value and revalidate that key. */
  setKey(key: string, value: BackendValue): void {
    this.draft[key] = value;
    this.revalidate(key);
  }

  /** Switch an app-level location/mode control, with its side effects. */
  setAppEnum(appKey: 'chromaLocation' | 'storageMode', value: string): void {
    if (appKey === 'chromaLocation') {
      if (value === 'local') {
        this.setKey('CHROMA_HOST', '');
      } else if (String(this.draft['CHROMA_HOST'] ?? '') === '') {
        const host = defOf('CHROMA_HOST');
        this.setKey('CHROMA_HOST', host?.ex ?? '');
      }
    } else if (appKey === 'storageMode') {
      if (value === 'local') {
        this.setKey('REDIS', '');
        this.setKey('REDIS_PASSWORD', '');
      } else if (String(this.draft['REDIS'] ?? '') === '') {
        const redis = defOf('REDIS');
        this.setKey('REDIS', redis?.ex ?? '');
      }
    }
  }

  /** Discard every unsaved change (draft returns to the saved state). */
  discard(): void {
    this.draft = { ...this.saved };
    this.compatDraft = this.compatSaved.map((instance) => ({ ...instance }));
    this.errors = {};
    this.refreshProviderOrder();
  }

  /** Keep-my-changes: hide the banner and overwrite the disk version next save. */
  keepMine(): void {
    this.conflictVisible = false;
    this.forceNextSave = true;
  }

  // -- validation (TUI-typed-editor semantics) --------------------------------

  /** Validation message for one key, or null when the value is acceptable. */
  validateKey(d: KeyDef): string | null {
    if (d.app || d.kind === 'bool') return null;
    const v = String(this.draft[d.k] ?? '').trim();
    if (d.kind === 'enum-failover') {
      if (v !== 'auto' && v !== 'disabled' && v === '') {
        return 'Custom chain is empty — enter an ordered provider/model list';
      }
      return null;
    }
    if (v === '') return null; // empty = key not written to the file
    if (d.kind === 'int') {
      if (!INT_RE.test(v)) return 'Must be an integer';
      if (d.min !== undefined && parseInt(v, 10) < d.min) return `Minimum is ${d.min}`;
      if (d.max !== undefined && parseInt(v, 10) > d.max) return `Maximum is ${d.max}`;
    }
    if (d.kind === 'float') {
      if (!FLOAT_RE.test(v)) return 'Must be a number';
      const f = parseFloat(v);
      if (d.min !== undefined && f < d.min) return `Minimum is ${d.min}`;
      if (d.max !== undefined && f > d.max) return `Maximum is ${d.max}`;
    }
    return null;
  }

  /** Revalidate one key after an edit (live per-key error display). */
  revalidate(key: string): void {
    const d = defOf(key);
    if (!d) return;
    const message = this.validateKey(d);
    if (message) this.errors[key] = message;
    else delete this.errors[key];
  }

  /** Validate everything; returns the first invalid key, if any. */
  validateAll(): string | null {
    let firstInvalid: string | null = null;
    for (const section of sectionList()) {
      for (const d of section.keys) {
        if (d.app) continue;
        const message = this.validateKey(d);
        if (message) {
          this.errors[d.k] = message;
          if (!firstInvalid) firstInvalid = d.k;
        } else {
          delete this.errors[d.k];
        }
      }
    }
    return firstInvalid;
  }

  // -- save -------------------------------------------------------------------

  /**
   * Validate, then push the changed keys through `backend_settings_save`.
   * Invalid values block the save (nothing is invoked). A `changed_on_disk`
   * rejection raises the conflict banner instead of writing.
   */
  async save(): Promise<SaveOutcome> {
    const firstInvalid = this.validateAll();
    if (firstInvalid) return { ok: false, blocked: true };

    const edits = [
      ...this.changedKeys().map((key) => {
        const v = this.draft[key];
        const value = typeof v === 'boolean' ? (v ? 'true' : 'false') : String(v).trim();
        // Empty string comments the key out (design-doc §6.2 / engine semantics).
        return { key, value: value === '' ? null : value };
      }),
      // Instance projection runs on every save: even an untouched draft must
      // clean up collision losers and stale keys, so the file never carries
      // two live prefixes for one name.
      ...projectCompatEdits(this.compatLive, this.compatDraft),
    ];

    if (edits.length > 0) {
      try {
        const snap = await transport.invoke('backend_settings_save', {
          request: { edits, force: this.forceNextSave },
        });
        this.forceNextSave = false;
        this.saved = { ...this.draft };
        this.path = snap.path;
        // Re-derive from the saved snapshot: names round-trip uppercased, so
        // the fresh draft must adopt the persisted (uppercase) forms.
        this.adoptCompat(snap.values);
        this.unknownValues = unknownOtherValues(snap.values, this.compatLive);
        this.refreshProviderOrder();
      } catch (err) {
        const cmd = asCmdError(err);
        if (cmd?.code === 'changed_on_disk') {
          this.conflictVisible = true;
          return { ok: false, conflict: true };
        }
        return { ok: false, message: cmd?.message ?? String(err) };
      }
    } else {
      this.forceNextSave = false;
    }
    return { ok: true };
  }

  /** Ask the bridge whether the file moved under us (focus re-check). */
  async checkConflict(): Promise<void> {
    if (!this.loaded) return;
    const report = await transport.invoke('backend_settings_check_conflict');
    if (report.changed) this.conflictVisible = true;
  }
}

function sectionList() {
  return SECTIONS;
}

/** Active compatible keys on disk, key → value (the projection base). */
function liveCompatKeys(values: [string, KeyValueWire][]): CompatLiveKeys {
  const live: CompatLiveKeys = {};
  for (const [key, kv] of values) {
    if (kv.state === 'active' && isCompatKey(key)) live[key] = kv.value ?? '';
  }
  return live;
}

/**
 * "Other keys" rows: file keys the registry does not define, minus compat keys
 * consumed by a derived instance (the key's name carries a live API key under
 * any prefix). URL-only orphan keys and commented-out compat keys stay visible:
 * no card claims them. A commented key keeps its name on the card but not its
 * stored value (null renders as "(commented out)"): the value is retired.
 */
function unknownOtherValues(
  values: [string, KeyValueWire][],
  live: CompatLiveKeys,
): [string, string | null][] {
  const managed = managedCompatNames(live);
  return values
    .filter(([key]) => !defOf(key) && !isRetiredKey(key) && !isConsumedCompatKey(key, managed))
    .map(([key, kv]) => [key, kv.state === 'active' ? (kv.value ?? null) : null]);
}

/** Order-insensitive equality of two instance lists (the one-unit diff). */
function sameInstances(a: readonly CompatInstance[], b: readonly CompatInstance[]): boolean {
  if (a.length !== b.length) return false;
  const signature = (instance: CompatInstance) =>
    `${instance.name}\u0000${instance.type}\u0000${instance.apiKey}\u0000${instance.url}`;
  const left = a.map(signature).sort();
  const right = b.map(signature).sort();
  return left.every((value, i) => value === right[i]);
}

/** Map one wire KeyValueWire onto the draft value for its registry definition. */
function fromWire(d: KeyDef, kv: KeyValueWire | undefined): BackendValue {
  // Only an ACTIVE line carries a value: a commented-out key was deleted or
  // cleared (the engine's clear() comments it out), so it must adopt the
  // default exactly like an absent one — the old value never resurfaces.
  const present = kv !== undefined && kv.state === 'active';
  const raw = present ? (kv?.value ?? '') : '';
  if (d.kind === 'bool') {
    if (!present) return defValue(d);
    if (raw === 'true') return true;
    if (raw === 'false') return false;
    return defValue(d);
  }
  if (!present) return defValue(d);
  return raw;
}
