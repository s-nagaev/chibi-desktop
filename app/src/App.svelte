<script lang="ts">
  // Svelte 5 runes-mode placeholder. Task 6 (chat UI) replaces this file.
  let name: string = $state('chibi-desktop');
</script>

<main>
  <h1>{name}</h1>
</main>

<style>
  main {
    display: grid;
    place-items: center;
    min-height: 100vh;
    font-family: system-ui, sans-serif;
  }

  h1 {
    font-weight: 600;
  }
</style>
