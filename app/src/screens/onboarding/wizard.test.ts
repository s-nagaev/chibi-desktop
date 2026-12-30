import { beforeEach, describe, expect, it } from 'vitest';

import { transport } from '../../transport';
import type { MockTransport } from '../../transport/mock';
import { OnboardingWizard } from './wizard.svelte';

// The wizard talks to the shared transport singleton; these tests drive it
// directly (no component mount) to pin the capability gate and the option
// mapping of the final-step model picker.
const mock = () => transport as MockTransport;
beforeEach(() => {
  mock().reset();
});

const READY = { protocolVersion: 1, commands: ['cmd'], models: true };
const READY_NO_MODELS = { protocolVersion: 1, commands: ['cmd'], models: false };

const CATALOG = {
  models: [
    {
      name: 'glm-5.3-flash',
      provider: 'Melious',
      displayName: 'GLM 5.3 Flash',
      active: true,
      imageGeneration: false,
    },
    {
      name: 'deepseek-v4.1-flash',
      provider: 'Melious',
      displayName: 'DeepSeek 4.1 Flash',
      active: false,
      imageGeneration: false,
    },
  ],
  default: { provider: 'Melious', model: 'glm-5.3-flash' },
};

describe('OnboardingWizard model catalog', () => {
  it('maps the backend catalog to {value: id, label: displayName} options', async () => {
    mock().respond('get_ready_info', READY).respond('list_models', CATALOG);
    const wizard = new OnboardingWizard();

    await wizard.loadModels();

    expect(wizard.modelsLoaded).toBe(true);
    expect(wizard.modelGroups).toEqual({
      lead: [],
      groups: [
        {
          provider: 'Melious',
          options: [
            { value: 'glm-5.3-flash', label: 'GLM 5.3 Flash' },
            { value: 'deepseek-v4.1-flash', label: 'DeepSeek 4.1 Flash' },
          ],
        },
      ],
    });
  });

  it('keeps a mirrored pick the catalog does not carry, marked unknown', async () => {
    localStorage.setItem('chibi-onboard-model', 'retired-model');
    mock().respond('get_ready_info', READY).respond('list_models', CATALOG);
    const wizard = new OnboardingWizard();

    await wizard.loadModels();

    expect(wizard.model).toBe('retired-model');
    expect(wizard.modelGroups.lead[0]).toEqual({
      value: 'retired-model',
      label: 'retired-model (unknown)',
    });
    localStorage.clear();
  });

  it('never asks for a catalog the backend does not advertise', async () => {
    const baseline = mock().invocations.filter((call) => call.cmd === 'list_models').length;
    mock().respond('get_ready_info', READY_NO_MODELS);
    const wizard = new OnboardingWizard();

    await wizard.loadModels();

    expect(wizard.models).toEqual([]);
    expect(wizard.modelsLoaded).toBe(true);
    expect(
      mock().invocations.filter((call) => call.cmd === 'list_models').length,
    ).toBe(baseline);
  });
});
