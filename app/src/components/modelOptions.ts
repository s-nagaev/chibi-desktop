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

/**
 * Catalog → selector options. A selected id the catalog does not carry (a
 * stored `lastModel` written by another backend) keeps its own entry, marked
 * unknown, instead of being silently reset to the catalog's first model.
 */
export function toModelOptions(
  catalog: ModelEntry[],
  selected?: string | null,
): ModelOption[] {
  const options = catalog.map((entry) => ({ value: entry.name, label: entry.displayName }));
  if (selected && !options.some((option) => option.value === selected)) {
    options.unshift({ value: selected, label: `${selected} (unknown)` });
  }
  return options;
}
