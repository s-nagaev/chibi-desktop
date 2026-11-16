<script lang="ts">
  // Test harness: exposes the bound value of ModelSelector to assertions.
  import ModelSelector from '../components/ModelSelector.svelte';

  let {
    options,
    onValue,
  }: {
    options: string[];
    onValue?: (value: string) => void;
  } = $props();

  let value = $state<string | undefined>();

  $effect(() => {
    onValue?.(value ?? options[0]);
  });
</script>

<ModelSelector bind:value {options} />
