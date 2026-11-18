<script lang="ts">
  /**
   * Shared model selector (mockup's `model-select`): a plain `<select>` over
   * grouped model options. Consumed by the chat composer (§4) and the
   * onboarding final step (§5.4); the section list is the caller's concern:
   * the backend advertises the catalog, this component only renders the
   * provider groups with their `{value,label}` options (see `modelOptions.ts`).
   * Provider headers are `<optgroup>` labels: visible, never selectable.
   */
  import type { GroupedModelOptions } from './modelOptions';

  let {
    value = $bindable<string | undefined>(),
    groups,
    label = 'Model',
    disabled = false,
    id = 'model-select',
  }: {
    value: string | undefined;
    groups: GroupedModelOptions;
    label?: string;
    disabled?: boolean;
    id?: string;
  } = $props();
</script>

<select {id} class="model-select" aria-label={label} {disabled} bind:value>
  {#each groups.lead as option (option.value)}
    <option value={option.value}>{option.label}</option>
  {/each}
  {#each groups.groups as group (group.provider)}
    <optgroup label={group.provider}>
      {#each group.options as option (option.value)}
        <option value={option.value}>{option.label}</option>
      {/each}
    </optgroup>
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
    max-width: 240px;
    text-overflow: ellipsis;
  }

  .model-select:hover {
    border-color: var(--text-faint);
    color: var(--text-primary);
  }

  /* The provider section header: quieter than the model options below it. */
  .model-select optgroup {
    font-family: var(--font-sans);
    font-size: var(--fs-xs);
    font-style: normal;
    color: var(--text-faint);
  }

  .model-select optgroup option {
    font-size: var(--fs-sm);
    color: var(--text-primary);
    padding: var(--sp-1) var(--sp-2);
  }
</style>
