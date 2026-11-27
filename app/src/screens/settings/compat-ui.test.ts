/**
 * Compatible-provider renderer-support tests (compatible-providers/plan.md,
 * task 2): the validation matrix behind the instance cards, the card-filter
 * haystack, the derived env-key chips, the blocked-save focus target, and
 * card CRUD over the SettingsModel one-unit draft. No DOM, no backend.
 */
import { describe, expect, it } from 'vitest';

import { SettingsModel } from './model.svelte';
import {
  BUILTIN_PROVIDER_NAMES,
  COMPAT_DEFAULT_URL,
  CUSTOM_OPTION,
  compatChipText,
  compatFocusSelector,
  comboOptionValues,
  filterInstances,
  instanceSearchText,
  providerComboState,
  validInstanceNames,
  validateCompatInstances,
} from './compat-ui';
import type { CompatInstance } from './compat';

function instance(name: string, type: 'openai' | 'anthropic', apiKey: string, url = ''): CompatInstance {
  return { name, type, apiKey, url };
}

describe('validateCompatInstances', () => {
  it('blocks an empty name and an empty key with the name field first', () => {
    // A URL keeps the card from being fully empty (and thus ignored).
    const result = validateCompatInstances([instance('', 'openai', '', 'http://x.example')]);
    expect(result.ok).toBe(false);
    expect(result.firstBad).toEqual({ index: 0, field: 'name' });
    expect(result.cards[0]?.nameError).toBe('Name is required');
    expect(result.cards[0]?.keyError).toContain('API key is required');
    expect(result.cards[0]?.nameWarning).toBeNull();
  });

  it('blocks names outside ^[A-Za-z0-9_]+$', () => {
    const result = validateCompatInstances([instance('LM Studio', 'openai', 'sk-x')]);
    expect(result.ok).toBe(false);
    expect(result.firstBad).toEqual({ index: 0, field: 'name' });
    expect(result.cards[0]?.nameError).toBe('Only letters, digits and underscores are allowed');
  });

  it('blocks duplicate names among instances (case-insensitive)', () => {
    const result = validateCompatInstances([
      instance('DUP', 'openai', 'sk-1'),
      instance('dup', 'anthropic', 'sk-2'),
    ]);
    expect(result.ok).toBe(false);
    expect(result.firstBad).toEqual({ index: 0, field: 'name' });
    expect(result.cards[0]?.nameError).toBe('Duplicate instance name');
    expect(result.cards[1]?.nameError).toBe('Duplicate instance name');
  });

  it('warns only on a built-in provider-name collision', () => {
    const result = validateCompatInstances([instance('OpenAI', 'openai', 'sk-x')]);
    expect(result.ok).toBe(true);
    expect(result.firstBad).toBeNull();
    expect(result.cards[0]?.nameError).toBeNull();
    expect(result.cards[0]?.nameWarning).toContain('"openai"');
    expect(result.cards[0]?.nameWarning).toContain('silently skip');
  });

  it('ignores a fully-empty card but not a URL-only one', () => {
    const empty = validateCompatInstances([instance('', 'openai', '', '')]);
    expect(empty.ok).toBe(true);
    expect(empty.cards[0]?.ignored).toBe(true);

    const urlOnly = validateCompatInstances([instance('', 'openai', '', 'http://x.example')]);
    expect(urlOnly.ok).toBe(false);
    expect(urlOnly.cards[0]?.ignored).toBe(false);
    expect(urlOnly.cards[0]?.nameError).toBe('Name is required');
  });

  it('points firstBad at the first blocking field in card order', () => {
    const result = validateCompatInstances([
      instance('OK_NAME', 'openai', ''),
      instance('BAD NAME', 'openai', 'sk-x'),
    ]);
    expect(result.ok).toBe(false);
    expect(result.firstBad).toEqual({ index: 0, field: 'apiKey' });
  });
});

describe('instance search + chips', () => {
  const cards = [
    instance('LMSTUDIO', 'openai', 'sk-local', 'http://localhost:1234/v1'),
    instance('PROXY', 'anthropic', 'sk-ant', 'https://api.anthropic.com'),
  ];

  it('builds the haystack from name + URL + type, lowercased', () => {
    expect(instanceSearchText(cards[0] as CompatInstance)).toBe(
      'lmstudio http://localhost:1234/v1 openai',
    );
  });

  it('filters on name, URL and type; an empty query keeps every card', () => {
    expect(filterInstances(cards, '')).toEqual([0, 1]);
    expect(filterInstances(cards, '  LMSTUDIO ')).toEqual([0]);
    expect(filterInstances(cards, '1234')).toEqual([0]);
    expect(filterInstances(cards, 'anthropic')).toEqual([1]);
    expect(filterInstances(cards, 'no-match-xyz')).toEqual([]);
  });

  it('derives env-key chips with an uppercased name and an empty-name placeholder', () => {
    expect(compatChipText(cards[0] as CompatInstance, 'API_KEY')).toBe('OPENAICOMPATIBLE_LMSTUDIO_API_KEY');
    expect(compatChipText(cards[0] as CompatInstance, 'URL')).toBe('OPENAICOMPATIBLE_LMSTUDIO_URL');
    expect(compatChipText(cards[1] as CompatInstance, 'API_KEY')).toBe('ANTHROPICCOMPATIBLE_PROXY_API_KEY');
    expect(compatChipText(instance('', 'openai', ''), 'URL')).toBe('OPENAICOMPATIBLE_..._URL');
  });

  it('exposes the backend default URLs per type', () => {
    expect(COMPAT_DEFAULT_URL.openai).toBe('http://localhost:1234/v1');
    expect(COMPAT_DEFAULT_URL.anthropic).toBe('https://api.anthropic.com');
  });

  it('carries the 31 unique built-in provider names for the collision warning', () => {
    expect(BUILTIN_PROVIDER_NAMES).toHaveLength(31);
    expect(new Set(BUILTIN_PROVIDER_NAMES).size).toBe(31);
  });

  it('targets the focus jump at the blocked card field', () => {
    expect(compatFocusSelector(2, 'name')).toBe('[data-testid="compat-name-2"]');
    expect(compatFocusSelector(0, 'apiKey')).toBe('[data-testid="compat-apikey-0"]');
  });
});

describe('routing provider combos (plan task 4, mockup fillComboOptions)', () => {
  const cards = [
    instance('LMSTUDIO', 'openai', 'sk-local'),
    instance('PROXY', 'anthropic', 'sk-ant'),
  ];

  it('offers the built-ins plus registered draft instances, both types included', () => {
    // STT/TTS combos intentionally include anthropic instances too (plan m8).
    expect(comboOptionValues(cards)).toEqual([...BUILTIN_PROVIDER_NAMES, 'LMSTUDIO', 'PROXY']);
    expect(comboOptionValues([])).toEqual([...BUILTIN_PROVIDER_NAMES]);
  });

  it('skips ignored, unnamed and keyless cards from the instance options', () => {
    expect(
      validInstanceNames([
        instance('', 'openai', ''),
        instance('NOKEY', 'openai', ''),
        instance('OK', 'openai', 'k'),
      ]),
    ).toEqual(['OK']);
  });

  it('selects a named option for built-in and instance values, reveal hidden', () => {
    expect(providerComboState('melious', cards)).toEqual({
      selected: 'melious',
      customValue: '',
      showCustom: false,
    });
    expect(providerComboState('LMSTUDIO', cards)).toEqual({
      selected: 'LMSTUDIO',
      customValue: '',
      showCustom: false,
    });
  });

  it('falls back to the custom reveal (prefilled) for values outside the options', () => {
    expect(providerComboState('my-gateway', cards)).toEqual({
      selected: CUSTOM_OPTION,
      customValue: 'my-gateway',
      showCustom: true,
    });
    // Unset keys render as a custom reveal with an empty input (no named
    // option picked), exactly like the mockup's combo over an empty value.
    expect(providerComboState('', cards)).toEqual({
      selected: CUSTOM_OPTION,
      customValue: '',
      showCustom: true,
    });
  });

  it('drops a deleted instance back into the custom reveal with its bare name', () => {
    expect(providerComboState('LMSTUDIO', [])).toEqual({
      selected: CUSTOM_OPTION,
      customValue: 'LMSTUDIO',
      showCustom: true,
    });
  });
});

describe('card CRUD over the SettingsModel one-unit draft', () => {
  it('adds, edits and removes cards as a single dirty unit, restored on discard', () => {
    const model = new SettingsModel();
    expect(model.isCompatChanged()).toBe(false);
    expect(model.changedCount).toBe(0);

    model.setCompatInstances([instance('', 'openai', '', '')]);
    expect(model.compatDraft).toHaveLength(1);
    expect(model.isCompatChanged()).toBe(true);
    expect(model.changedCount).toBe(1);

    model.setCompatInstances([instance('LMSTUDIO', 'openai', 'sk-local', 'http://localhost:1234/v1')]);
    expect(model.changedCount).toBe(1);

    // Removing the only card returns the draft to the (empty) saved state.
    model.setCompatInstances([]);
    expect(model.changedCount).toBe(0);

    model.setCompatInstances([
      instance('A', 'openai', 'k1'),
      instance('B', 'anthropic', 'k2', 'https://api.anthropic.com'),
    ]);
    expect(model.changedCount).toBe(1);

    model.discard();
    expect(model.compatDraft).toEqual([]);
    expect(model.isCompatChanged()).toBe(false);
  });

  it('keeps two dirty sources (key + cards) at changedCount 2, cards collapsing into one', () => {
    const model = new SettingsModel();
    model.setKey('TEMPERATURE', '0.7');
    model.setCompatInstances([instance('A', 'openai', 'k1'), instance('B', 'anthropic', 'k2')]);
    expect(model.changedCount).toBe(2);
  });
});
