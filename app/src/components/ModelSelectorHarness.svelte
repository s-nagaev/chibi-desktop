<script lang="ts">
  // Test harness: exposes the bound value of ModelSelector to assertions.
  import ModelSelector from './ModelSelector.svelte';
  import type { GroupedModelOptions } from './modelOptions';

  let {
    groups,
    onValue,
  }: {
    groups: GroupedModelOptions;
    onValue?: (value: string | undefined) => void;
  } = $props();

  let value = $state<string | undefined>();

  $effect(() => {
    onValue?.(value ?? groups.lead[0]?.value ?? groups.groups[0]?.options[0]?.value);
  });
</script>

<ModelSelector bind:value {groups} />
