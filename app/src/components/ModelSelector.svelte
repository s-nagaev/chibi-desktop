<script lang="ts">
  /**
   * Shared model selector (mockup's `model-select`): a plain `<select>` over a
   * model list. Consumed by the chat composer (§4) and the onboarding final
   * step (§5.4); the option list is the caller's concern: the backend
   * advertises the catalog, this component only renders `{value,label}` pairs
   * (see `modelOptions.ts`).
   */
  import type { ModelOption } from './modelOptions';

  let {
    value = $bindable<string | undefined>(),
    options,
    label = 'Model',
    disabled = false,
    id = 'model-select',
  }: {
    value: string | undefined;
    options: ModelOption[];
    label?: string;
    disabled?: boolean;
    id?: string;
  } = $props();
</script>

<select {id} class="model-select" aria-label={label} {disabled} bind:value>
  {#each options as option (option.value)}
    <option value={option.value}>{option.label}</option>
  {/each}
</select>

<style>
  .model-select {
    padding: var(--sp-1) var(--sp-2);
    border-radius: var(--r-sm);
    border: 1px solid var(--border-strong);
    background: var(--bg-elevated);
    color: var(--text-faint);
    font-size: var(--fs-sm);
    cursor: pointer;
  }

  .model-select:hover {
    border-color: var(--text-faint);
    color: var(--text-primary);
  }
</style>
