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
  /* Mockup `.model-select`: a rounded mono pill with a built-in chevron. */
  .model-select {
    appearance: none;
    -webkit-appearance: none;
    padding: 4px 26px 4px 10px;
    background:
      var(--bg-panel)
      url("data:image/svg+xml;charset=utf-8,%3Csvg xmlns='http://www.w3.org/2000/svg' width='10' height='6' viewBox='0 0 10 6'%3E%3Cpath d='M1 1l4 4 4-4' stroke='%23857d70' stroke-width='1.5' fill='none' stroke-linecap='round'/%3E%3C/svg%3E")
      no-repeat right 9px center;
    border: 1px solid var(--border);
    border-radius: var(--r-full);
    font-family: var(--font-mono);
    font-size: var(--fs-xs);
    color: var(--text-secondary);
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
