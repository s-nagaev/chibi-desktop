/**
 * Compatible-provider instances: the model/projection layer behind the
 * "Compatible providers" section (compatible-providers/plan.md, task 1).
 *
 * The backend discovers dynamic provider instances from `os.environ` at
 * startup: every live dotenv key matching
 * `^(OPENAI|ANTHROPIC)COMPATIBLE_<NAME>_(API_KEY|URL)$` becomes an instance
 * (`chibi/services/providers/compatible.py`). Registration order is openai
 * first, anthropic second; on a name collision the second registration is
 * skipped, so the openai prefix wins and after a save the file must never
 * carry two live prefixes for one name.
 *
 * The dotenv file has no instance array: this module derives the instance
 * list from live keys and projects edits back onto scalar keys. UI-free by
 * design: derivation and projection are pure functions over plain maps, and
 * `null` values mean "comment the key out" (lossless-engine semantics).
 */

export type CompatType = 'openai' | 'anthropic';

export interface CompatInstance {
  /** Card name as typed; persisted uppercased inside the env key. */
  name: string;
  type: CompatType;
  /** Secret value; an empty key means the card is not an instance yet. */
  apiKey: string;
  /** Base URL; empty = backend default (key omitted on save). */
  url: string;
}

/** Live (active) compatible keys on disk, key → value. */
export type CompatLiveKeys = Record<string, string>;

/** One projected dotenv edit; `value: null` comments the key out. */
export interface CompatEdit {
  key: string;
  value: string | null;
}

const PREFIXES: Record<CompatType, string> = { openai: 'OPENAI', anthropic: 'ANTHROPIC' };
const TYPES: readonly CompatType[] = ['openai', 'anthropic'];

const COMPAT_RE = /^(OPENAI|ANTHROPIC)COMPATIBLE_([A-Za-z0-9_]+)_(API_KEY|URL)$/;

/** A card name is usable inside an env key (uppercased) only if it matches. */
export const COMPAT_NAME_RE = /^[A-Za-z0-9_]+$/;

export function isCompatKey(key: string): boolean {
  return COMPAT_RE.test(key);
}

/** Env prefix (OPENAI / ANTHROPIC) of one instance type's compat keys. */
export function compatPrefixFor(type: CompatType): string {
  return PREFIXES[type];
}

/** Env key for one instance field; the name is persisted uppercased. */
export function compatKeyFor(
  instance: Pick<CompatInstance, 'name' | 'type'>,
  field: 'API_KEY' | 'URL',
): string {
  return `${PREFIXES[instance.type]}COMPATIBLE_${instance.name.toUpperCase()}_${field}`;
}

interface ParsedPrefix {
  apiKey?: string;
  url?: string;
}

interface ParsedCompat {
  /** Uppercased name → prefix → live field values. */
  byName: Map<string, Partial<Record<CompatType, ParsedPrefix>>>;
}

function parseCompat(live: CompatLiveKeys): ParsedCompat {
  const byName = new Map<string, Partial<Record<CompatType, ParsedPrefix>>>();
  for (const [key, value] of Object.entries(live)) {
    const match = COMPAT_RE.exec(key);
    if (!match) continue;
    const type: CompatType = match[1] === 'OPENAI' ? 'openai' : 'anthropic';
    const name = match[2].toUpperCase();
    const prefixes = byName.get(name) ?? {};
    const parsed = prefixes[type] ?? {};
    if (match[3] === 'API_KEY') parsed.apiKey = value;
    else parsed.url = value;
    prefixes[type] = parsed;
    byName.set(name, prefixes);
  }
  return { byName };
}

/**
 * Names with a live, non-empty API key under any prefix. A name on this list
 * is "managed": a derived instance consumes its compat keys.
 */
export function managedCompatNames(live: CompatLiveKeys): Set<string> {
  const names = new Set<string>();
  for (const [key, value] of Object.entries(live)) {
    if (value === '') continue;
    const match = COMPAT_RE.exec(key);
    if (match && match[3] === 'API_KEY') names.add(match[2].toUpperCase());
  }
  return names;
}

/**
 * True when a compat key is consumed by a derived instance: its (uppercased)
 * name carries a live, non-empty API key under any prefix. Only consumed keys
 * are hidden from the "Other keys" card; URL-only orphan keys and commented-out
 * compat keys stay visible there (no card claims them).
 */
export function isConsumedCompatKey(key: string, managed: ReadonlySet<string>): boolean {
  const match = COMPAT_RE.exec(key);
  return match !== null && managed.has(match[2].toUpperCase());
}

/**
 * Derive the instance list from live keys. An API key that is absent or empty
 * means "not an instance" (URL-only orphan keys belong to no card). When both
 * prefixes carry a live API key for one name, the openai prefix wins, exactly
 * like the backend's registration order. Derived names are uppercase.
 */
export function deriveCompatInstances(live: CompatLiveKeys): CompatInstance[] {
  const { byName } = parseCompat(live);
  const instances: CompatInstance[] = [];
  for (const [name, prefixes] of byName) {
    for (const type of TYPES) {
      const apiKey = prefixes[type]?.apiKey;
      if (apiKey !== undefined && apiKey !== '') {
        instances.push({ name, type, apiKey, url: prefixes[type]?.url ?? '' });
        break;
      }
    }
  }
  instances.sort((a, b) => a.name.localeCompare(b.name));
  return instances;
}

/**
 * Project the draft instance list onto scalar dotenv edits.
 *
 * - Every valid card writes `<PREFIX>COMPATIBLE_<NAME>_API_KEY`; the URL key
 *   is written only when non-empty (empty URL = backend default, so a live
 *   URL key is commented out instead).
 * - A managed name (any live API key under any prefix) owns both prefixes'
 *   keys: live keys of that name outside the desired set are commented out
 *   (delete, rename, type-switch, collision cleanup).
 * - URL-only orphan keys (no live API key for their name) are untouched:
 *   no card claims them, the engine keeps preserving them.
 * - Cards with an empty API key and duplicate names are skipped (validation
 *   blocks such drafts before save; the first card wins for duplicates).
 */
export function projectCompatEdits(live: CompatLiveKeys, draft: readonly CompatInstance[]): CompatEdit[] {
  const desired = new Map<string, string | null>();
  const claimed = new Set<string>();
  for (const instance of draft) {
    if (instance.apiKey === '') continue;
    const name = instance.name.toUpperCase();
    if (claimed.has(name)) continue;
    claimed.add(name);
    desired.set(compatKeyFor(instance, 'API_KEY'), instance.apiKey);
    desired.set(compatKeyFor(instance, 'URL'), instance.url === '' ? null : instance.url);
  }

  const edits: CompatEdit[] = [];
  for (const [key, value] of desired) {
    const liveValue = live[key];
    if (value === null) {
      if (liveValue !== undefined) edits.push({ key, value: null });
    } else if (liveValue !== value) {
      edits.push({ key, value });
    }
  }
  const managed = managedCompatNames(live);
  for (const key of Object.keys(live)) {
    if (desired.has(key)) continue;
    const match = COMPAT_RE.exec(key);
    if (!match) continue;
    if (managed.has(match[2].toUpperCase())) edits.push({ key, value: null });
  }
  return edits;
}
