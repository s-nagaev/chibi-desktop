/**
 * The model-selector option contract, shared by every call site. The value is
 * the model id the wire selects (`ModelEntry.name`); the label is the display
 * name the user reads. `ModelSelector` itself stays catalog-agnostic.
 */
import type { ModelEntry } from '../transport/types';

export interface ModelOption {
  /** Model id sent with `send_request`. */
  value: string;
  /** Display name rendered in the selector. */
  label: string;
}

/** One provider section of the picker: a header label plus its models. */
export interface ModelOptionGroup {
  /** The provider name rendered as the non-selectable section header. */
  provider: string;
  /** That provider's models, in catalog order. */
  options: ModelOption[];
}

/**
 * The picker content: flat `lead` entries that belong to no provider group
 * (an unknown stored pick), then one group per provider.
 */
export interface GroupedModelOptions {
  lead: ModelOption[];
  groups: ModelOptionGroup[];
}

/** Total selectable entries across the lead list and every provider group. */
export function totalModelOptions(grouped: GroupedModelOptions): number {
  return (
    grouped.lead.length +
    grouped.groups.reduce((sum, group) => sum + group.options.length, 0)
  );
}

/**
 * Catalog → grouped picker sections. Models keep the catalog's order inside
 * their group; groups sort alphabetically by provider name. A selected id the
 * catalog does not carry (a stored `lastModel` written by another backend)
 * keeps its own lead entry, marked unknown, instead of being silently reset
 * to the catalog's first model.
 */
export function toGroupedModelOptions(
  catalog: ModelEntry[],
  selected?: string | null,
): GroupedModelOptions {
  const lead: ModelOption[] = [];
  if (selected && !catalog.some((entry) => entry.name === selected)) {
    lead.push({ value: selected, label: `${selected} (unknown)` });
  }

  const byProvider = new Map<string, ModelOption[]>();
  for (const entry of catalog) {
    let options = byProvider.get(entry.provider);
    if (!options) {
      options = [];
      byProvider.set(entry.provider, options);
    }
    options.push({ value: entry.name, label: entry.displayName });
  }

  const groups: ModelOptionGroup[] = [...byProvider.entries()]
    .sort(([a], [b]) => a.localeCompare(b, undefined, { sensitivity: 'base' }))
    .map(([provider, options]) => ({ provider, options }));

  return { lead, groups };
}
