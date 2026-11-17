import { describe, expect, it } from 'vitest';

import {
  toGroupedModelOptions,
  totalModelOptions,
} from './modelOptions';
import type { ModelEntry } from '../transport/types';

function entry(
  name: string,
  provider: string,
  displayName = name,
): ModelEntry {
  return {
    name,
    provider,
    displayName,
    active: false,
    imageGeneration: false,
  };
}

const CATALOG: ModelEntry[] = [
  entry('glm-5.3-flash', 'Melious', 'GLM 5.3 Flash'),
  entry('deepseek-v4.1-flash', 'Melious', 'DeepSeek 4.1 Flash'),
  entry('gpt-5-mini', 'OpenAI', 'GPT-5 mini'),
];

describe('toGroupedModelOptions', () => {
  it('groups the catalog by provider and sorts the groups alphabetically', () => {
    const grouped = toGroupedModelOptions([
      ...CATALOG,
      entry('claude-haiku-4-5', 'Anthropic', 'Claude Haiku 4.5'),
    ]);

    expect(grouped.lead).toEqual([]);
    expect(grouped.groups.map((group) => group.provider)).toEqual([
      'Anthropic',
      'Melious',
      'OpenAI',
    ]);
  });

  it('keeps the catalog order inside a group and the display names as labels', () => {
    const grouped = toGroupedModelOptions(CATALOG);
    const melious = grouped.groups.find((g) => g.provider === 'Melious');

    expect(melious?.options).toEqual([
      { value: 'glm-5.3-flash', label: 'GLM 5.3 Flash' },
      { value: 'deepseek-v4.1-flash', label: 'DeepSeek 4.1 Flash' },
    ]);
  });

  it('sorts provider groups case-insensitively', () => {
    const grouped = toGroupedModelOptions([
      entry('m1', 'melious'),
      entry('a1', 'Anthropic'),
    ]);

    expect(grouped.groups.map((group) => group.provider)).toEqual([
      'Anthropic',
      'melious',
    ]);
  });

  it('keeps a selected id the catalog does not carry as an unknown lead entry', () => {
    const grouped = toGroupedModelOptions(CATALOG, 'retired-model');

    expect(grouped.lead).toEqual([
      { value: 'retired-model', label: 'retired-model (unknown)' },
    ]);
    // The groups themselves stay untouched by the unknown pick.
    expect(grouped.groups).toHaveLength(2);
  });

  it('does not add a lead entry when the selection is in the catalog', () => {
    const grouped = toGroupedModelOptions(CATALOG, 'gpt-5-mini');

    expect(grouped.lead).toEqual([]);
    expect(totalModelOptions(grouped)).toBe(3);
  });

  it('answers an empty picker for an empty catalog', () => {
    const grouped = toGroupedModelOptions([], undefined);

    expect(grouped).toEqual({ lead: [], groups: [] });
    expect(totalModelOptions(grouped)).toBe(0);
  });
});
