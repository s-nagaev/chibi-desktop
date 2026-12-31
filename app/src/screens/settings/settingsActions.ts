/**
 * Pure helpers behind the settings screen: the conditional-row governance
 * map, field hints, the font stepper bounds, the failover-chain mode mapping,
 * the query/filter visibility arithmetic and the provider-group divider
 * predicate. No DOM and no reactive state here: the Svelte components pass
 * the model, the search query and each section's own filter in.
 */
import { filterInstances, instanceIgnored } from './compat-ui';
import type { BackendValue, SettingsModel } from './model.svelte';
import { SECTIONS, compatInstancesDef, sectionById, type KeyDef, type SectionDef } from './registry';

export const FONT_MIN = 12;
export const FONT_MAX = 18;

/** Conditional rows: controlled key -> governing app-enum definition. */
export const GOVERNING = new Map<string, KeyDef>();
for (const s of SECTIONS) {
  for (const c of s.keys) {
    if (c.app && c.conditional) {
      for (const key of c.conditional) GOVERNING.set(key, c);
    }
  }
}

export function rangeHint(d: KeyDef): string {
  if (d.kind !== 'int' && d.kind !== 'float') return '';
  const parts: string[] = [];
  if (d.min !== undefined && d.max !== undefined) parts.push(`${d.min}–${d.max}`);
  else if (d.min !== undefined) parts.push(`≥ ${d.min}`);
  else if (d.max !== undefined) parts.push(`≤ ${d.max}`);
  if (parts.length === 0) return '';
  return ` (${parts[0]}${d.def !== '' ? `, default ${d.def}` : ''})`;
}

/** One stepper click: the next size inside the bounds, otherwise unchanged. */
export function stepFont(current: number, delta: number): number {
  const next = current + delta;
  if (next >= FONT_MIN && next <= FONT_MAX) return next;
  return current;
}

/** Value of an app-level location/mode control (derived from its dotenv keys). */
export function appEnumValue(
  d: KeyDef,
  model: Pick<SettingsModel, 'chromaLocation' | 'storageMode'>,
): string {
  return d.appKey === 'chromaLocation' ? model.chromaLocation : model.storageMode;
}

/** Failover chain select state: a named mode or the free-text `custom` mode. */
export function failoverMode(d: KeyDef, draft: Record<string, BackendValue>): string {
  const v = String(draft[d.k] ?? d.def);
  return v === 'auto' || v === 'disabled' ? v : 'custom';
}

/**
 * Chain value for a picked failover mode: a named mode writes itself; the
 * `custom` mode prefills the registry example when the field still holds a
 * named mode or is empty, and keeps the typed chain otherwise (null = no
 * write).
 */
export function failoverChainFor(
  d: KeyDef,
  mode: string,
  draft: Record<string, BackendValue>,
): string | null {
  if (mode !== 'custom') return mode;
  const current = String(draft[d.k] ?? '');
  if (current === 'auto' || current === 'disabled' || current === '') {
    return String(d.ex ?? '');
  }
  return null;
}

// -- query and filter visibility ---------------------------------------------

/** Row matches both the global query and its own section filter. */
export function matchesFilter(globalQuery: string, sectionQuery: string, d: KeyDef): boolean {
  for (const q of [globalQuery, sectionQuery]) {
    const t = q.trim().toLowerCase();
    if (t !== '' && !`${d.k} ${d.desc}`.toLowerCase().includes(t)) return false;
  }
  return true;
}

/** Hidden when filtered out or governed by an app-enum in its `local` mode. */
export function rowHidden(
  d: KeyDef,
  globalQuery: string,
  sectionQuery: string,
  model: SettingsModel,
): boolean {
  if (!matchesFilter(globalQuery, sectionQuery, d)) return true;
  const governor = GOVERNING.get(d.k);
  if (!governor?.appKey) return false;
  const active = governor.appKey === 'chromaLocation' ? model.chromaLocation : model.storageMode;
  return active === 'local';
}

/** Non-ignored compatible-provider instances (the section's one dirty unit). */
export function compatInstanceCount(model: SettingsModel): number {
  return model.compatDraft.filter((inst) => !instanceIgnored(inst)).length;
}

/**
 * Compat-card matches under the active global query; everything matches while
 * the query only hits the section's own key text or description.
 */
export function compatMatches(globalQuery: string, model: SettingsModel): number {
  const q = globalQuery.trim().toLowerCase();
  const count = compatInstanceCount(model);
  if (q === '') return count;
  const d = compatInstancesDef;
  if (d && `${d.k} ${d.desc}`.toLowerCase().includes(q)) return count;
  return filterInstances(model.compatDraft, globalQuery).length;
}

export function visibleRowCount(
  section: SectionDef,
  globalQuery: string,
  sectionQuery: string,
  model: SettingsModel,
): number {
  // The compat section matches like its cards do (mockup dataset.search:
  // name + URL + type), not like a key list. The placeholder row itself is
  // referenced directly (the SectionDef carries no keys, so the provenance
  // row counts stay at the mockup's 102/2/100).
  if (section.id === 'compat') return compatMatches(globalQuery, model) > 0 ? 1 : 0;
  return section.keys.filter((d) => !rowHidden(d, globalQuery, sectionQuery, model)).length;
}

/** A section renders while the global query is empty or it has visible rows. */
export function sectionVisible(
  section: SectionDef,
  globalQuery: string,
  sectionQuery: string,
  model: SettingsModel,
): boolean {
  return globalQuery.trim() === '' || visibleRowCount(section, globalQuery, sectionQuery, model) > 0;
}

/** Sidebar count per section (mockup: the compat chip shows the instance count). */
export function navCount(
  section: SectionDef,
  globalQuery: string,
  sectionQuery: string,
  model: SettingsModel,
): number {
  const hasQuery = globalQuery.trim() !== '';
  if (section.id === 'compat') {
    return hasQuery ? compatMatches(globalQuery, model) : compatInstanceCount(model);
  }
  return hasQuery
    ? visibleRowCount(section, globalQuery, sectionQuery, model)
    : section.keys.length;
}

// -- provider section grouping (Configured / Available dividers) -------------

const providers = sectionById('providers') as SectionDef;

export function providerSetCount(model: SettingsModel): number {
  return providers.keys.filter((d) => model.isSet(d)).length;
}

export function providerDefCount(model: SettingsModel): number {
  return providers.keys.length - providerSetCount(model);
}

export function providerVisibleCount(
  group: 'set' | 'default',
  model: SettingsModel,
  globalQuery: string,
  sectionQuery: string,
): number {
  return providers.keys.filter(
    (d) =>
      (model.isSet(d) ? 'set' : 'default') === group &&
      !rowHidden(d, globalQuery, sectionQuery, model),
  ).length;
}

/** Provider grouping affordance: dividers only while BOTH groups have visible rows. */
export function showProviderDividers(
  model: SettingsModel,
  globalQuery: string,
  sectionQuery: string,
): boolean {
  return (
    providerSetCount(model) > 0 &&
    providerDefCount(model) > 0 &&
    providerVisibleCount('set', model, globalQuery, sectionQuery) > 0 &&
    providerVisibleCount('default', model, globalQuery, sectionQuery) > 0
  );
}

/** Section rows: the provider section follows the live configured-first order. */
export function sectionKeys(section: SectionDef, model: SettingsModel): KeyDef[] {
  return section.id === 'providers' ? model.providerOrder : section.keys;
}
