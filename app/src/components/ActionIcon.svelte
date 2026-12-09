<script lang="ts">
  /**
   * Shared pictogram for the icon-only actions (message actions row, the
   * collection provenance row): one component so the copy, check, delete,
   * forward and speak glyphs stay visually identical wherever they are
   * rendered. Each glyph is a 12x12 stroke icon that inherits the button's
   * currentColor.
   */
  let { kind }: { kind: 'copy' | 'copied' | 'delete' | 'forward' | 'speak' | 'speaking' } =
    $props();
</script>

{#if kind === 'copied'}
  <svg width="12" height="12" viewBox="0 0 12 12" fill="none"><path d="M2 6.5l2.6 2.6L10 3.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>
{:else if kind === 'copy'}
  <svg width="12" height="12" viewBox="0 0 12 12" fill="none"><rect x="3.6" y="3.6" width="6.4" height="6.4" rx="1" stroke="currentColor" stroke-width="1.1"/><path d="M8.4 2.4H3a1 1 0 00-1 1v5" stroke="currentColor" stroke-width="1.1" stroke-linecap="round"/></svg>
{:else if kind === 'delete'}
  <svg width="12" height="12" viewBox="0 0 12 12" fill="none"><path d="M2 3.2h8M4.8 3V2.2a.8.8 0 01.8-.8h.8a.8.8 0 01.8.8V3M3.2 3.2l.4 6.2a.9.9 0 00.9.8h3a.9.9 0 00.9-.8l.4-6.2M4.9 5.2v3.2M7.1 5.2v3.2" stroke="currentColor" stroke-width="1.1" stroke-linecap="round"/></svg>
{:else if kind === 'forward'}
  <svg width="12" height="12" viewBox="0 0 12 12" fill="none"><path d="M2 9.5V8a3 3 0 013-3h5M8 2.5L10.5 5 8 7.5" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/></svg>
{:else if kind === 'speak'}
  <svg width="12" height="12" viewBox="0 0 12 12" fill="none"><path d="M2 4.6v2.8h1.8L6.5 9.6V2.4L3.8 4.6H2z" stroke="currentColor" stroke-width="1.1" stroke-linejoin="round"/><path d="M8.4 4.4a2.3 2.3 0 010 3.2" stroke="currentColor" stroke-width="1.1" stroke-linecap="round"/></svg>
{:else}
  <svg width="12" height="12" viewBox="0 0 12 12" fill="none"><path d="M2 4.6v2.8h1.8L6.5 9.6V2.4L3.8 4.6H2z" stroke="currentColor" stroke-width="1.1" stroke-linejoin="round"/><path d="M8.4 3.6a3.4 3.4 0 010 4.8M9.7 2.4a5.2 5.2 0 010 7.2" stroke="currentColor" stroke-width="1.1" stroke-linecap="round"/></svg>
{/if}
