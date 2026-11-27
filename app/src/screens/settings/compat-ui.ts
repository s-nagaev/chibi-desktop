/**
 * Compatible-provider renderer support (compatible-providers/plan.md, task 2):
 * pure helpers behind the CompatProviders widget. No DOM here: the Svelte
 * component consumes these functions and the tests pin their behavior
 * directly, so validation outcomes, the search haystack and the derived
 * env-key chips are testable without mounting the app.
 */
import { COMPAT_NAME_RE, compatPrefixFor, type CompatInstance, type CompatType } from './compat';

/** Backend default base URLs: an empty URL field means these (compatible.py). */
export const COMPAT_DEFAULT_URL: Record<CompatType, string> = {
  openai: 'http://localhost:1234/v1',
  anthropic: 'https://api.anthropic.com',
};

/**
 * Built-in provider names for the collision warning: frontend knowledge of the
 * 31 backend built-ins (chibi/services/providers, provider.py). There is no
 * shared registry to import (plan.md accepts the duplication); keep in sync
 * with the backend provider list.
 */
export const BUILTIN_PROVIDER_NAMES: readonly string[] = [
  'alibaba',
  'anthropic',
  'baseten',
  'cloudflare',
  'customopenai',
  'deepinfra',
  'deepseek',
  'elevenlabs',
  'entrim',
  'featherless',
  'fireworks',
  'gemini',
  'greenpt',
  'grok',
  'lyceum',
  'melious',
  'minimax',
  'mistralai',
  'moonshotai',
  'nebius',
  'novita',
  'openai',
  'open_router',
  'parasail',
  'sambanova',
  'siliconflow',
  'stepfun',
  'suno',
  'together',
  'xiaomi',
  'zhipuai',
];

/** Lowercase haystack for the card filter: name + URL + type (mockup dataset.search). */
export function instanceSearchText(inst: CompatInstance): string {
  return `${inst.name} ${inst.url} ${inst.type}`.toLowerCase();
}

/** A fully-empty card (no name, no key, no URL) carries nothing to save. */
export function instanceIgnored(inst: CompatInstance): boolean {
  return inst.name.trim() === '' && inst.apiKey.trim() === '' && inst.url.trim() === '';
}

/** Derived env-key chip text; an empty name renders the "..." placeholder. */
export function compatChipText(
  inst: Pick<CompatInstance, 'name' | 'type'>,
  field: 'API_KEY' | 'URL',
): string {
  const name = inst.name.trim();
  return `${compatPrefixFor(inst.type)}COMPATIBLE_${name === '' ? '...' : name.toUpperCase()}_${field}`;
}

export interface CompatCardCheck {
  /** Fully-empty card: no errors, dimmed in the UI, skipped on save. */
  ignored: boolean;
  /** Blocking: empty name, characters outside ^[A-Za-z0-9_]+$, duplicate. */
  nameError: string | null;
  /** Non-blocking: a built-in provider already owns this name. */
  nameWarning: string | null;
  /** Blocking: the instance registers only while its API key is set. */
  keyError: string | null;
}

export interface CompatValidation {
  cards: CompatCardCheck[];
  /** False while any non-ignored card has a blocking error. */
  ok: boolean;
  /** First blocking field in card order (the blocked-save focus jump target). */
  firstBad: { index: number; field: 'name' | 'apiKey' } | null;
}

/**
 * Per-card validation (mockup applyInstanceValidation semantics): empty name /
 * name outside ^[A-Za-z0-9_]+$ / duplicate name among instances / empty API
 * key block the save; a built-in-name collision warns only (the backend
 * silently skips such an instance); a fully-empty card is ignored.
 */
export function validateCompatInstances(instances: readonly CompatInstance[]): CompatValidation {
  const counts = new Map<string, number>();
  for (const inst of instances) {
    if (instanceIgnored(inst)) continue;
    const name = inst.name.trim().toLowerCase();
    if (name !== '') counts.set(name, (counts.get(name) ?? 0) + 1);
  }

  const cards: CompatCardCheck[] = [];
  let ok = true;
  let firstBad: CompatValidation['firstBad'] = null;
  instances.forEach((inst, index) => {
    if (instanceIgnored(inst)) {
      cards.push({ ignored: true, nameError: null, nameWarning: null, keyError: null });
      return;
    }
    const name = inst.name.trim();
    let nameError: string | null = null;
    let nameWarning: string | null = null;
    if (name === '') nameError = 'Name is required';
    else if (!COMPAT_NAME_RE.test(name)) nameError = 'Only letters, digits and underscores are allowed';
    else if ((counts.get(name.toLowerCase()) ?? 0) > 1) nameError = 'Duplicate instance name';
    else if (BUILTIN_PROVIDER_NAMES.includes(name.toLowerCase())) {
      nameWarning = `A built-in provider named "${name.toLowerCase()}" already exists; the backend will silently skip this instance.`;
    }
    const keyError =
      inst.apiKey.trim() === ''
        ? 'API key is required; the instance is registered only while the key is set'
        : null;
    if (nameError !== null) {
      ok = false;
      firstBad ??= { index, field: 'name' };
    }
    if (keyError !== null) {
      ok = false;
      firstBad ??= { index, field: 'apiKey' };
    }
    cards.push({ ignored: false, nameError, nameWarning, keyError });
  });
  return { cards, ok, firstBad };
}

/** DOM target of the blocked-save focus jump for one bad field. */
export function compatFocusSelector(index: number, field: 'name' | 'apiKey'): string {
  const id = field === 'apiKey' ? 'apikey' : field;
  return `[data-testid="compat-${id}-${index}"]`;
}

/** Card indexes surviving the filter query (empty query keeps every card). */
export function filterInstances(instances: readonly CompatInstance[], query: string): number[] {
  const q = query.trim().toLowerCase();
  if (q === '') return instances.map((_, i) => i);
  const out: number[] = [];
  instances.forEach((inst, i) => {
    if (instanceSearchText(inst).includes(q)) out.push(i);
  });
  return out;
}
