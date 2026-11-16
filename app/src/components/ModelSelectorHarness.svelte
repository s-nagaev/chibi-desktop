<script lang="ts">
  // Test harness: exposes the bound value of ModelSelector to assertions.
  import ModelSelector from '../components/ModelSelector.svelte';
  import type { ModelOption } from '../components/modelOptions';

  let {
    options,
    onValue,
  }: {
    options: ModelOption[];
    onValue?: (value: string | undefined) => void;
  } = $props();

  let value = $state<string | undefined>();

  $effect(() => {
    onValue?.(value ?? options[0]?.value);
  });
</script>

<ModelSelector bind:value {options} />