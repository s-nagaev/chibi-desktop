<script lang="ts">
  /**
   * Read-only markdown viewer body for the file pane.
   *
   * The content goes through the file-pane pipeline (`fileMarkdown.ts`) into one
   * sanitised HTML island that wears the shared `.md` prose class, so a document
   * is typeset exactly like chat output (headings, tables, fenced code with the
   * copy button, diagrams). The scroller is the viewer's own, not the pane's, so
   * `ChatPane`'s `.conv` measure is mirrored here as a local rule.
   */
  import { renderFileMarkdown } from './fileMarkdown';
  import { handleCodeCopyClick } from './markdown';
  import { renderMermaidPlaceholders } from './mermaid-render';

  let { content }: { content: string } = $props();

  const html = $derived(renderFileMarkdown(content));

  let body: HTMLDivElement | null = $state(null);

  function writeClipboard(text: string): void {
    if (typeof navigator !== 'undefined' && navigator.clipboard) {
      navigator.clipboard.writeText(text).catch(() => {});
    }
  }

  // The body is one sanitised HTML island, so its copy buttons cannot carry
  // Svelte handlers: one delegated listener covers them all, including every
  // re-render of the island.
  $effect(() => {
    const el = body;
    if (!el) return;
    const onClick = (event: MouseEvent): void => {
      handleCodeCopyClick(event.target, writeClipboard);
    };
    el.addEventListener('click', onClick);
    return () => el.removeEventListener('click', onClick);
  });

  // Mermaid post-render, only when the rendered html carries a placeholder.
  // Re-runs are safe: claimed placeholders are skipped and finished diagrams
  // come back from the render cache.
  $effect(() => {
    const el = body;
    if (!el || !html.includes('class="mermaid"')) return;
    void renderMermaidPlaceholders(el);
  });
</script>

<div class="md-view" data-testid="md-viewer">
  <div class="md" bind:this={body}>{@html html}</div>
</div>

<style>
  .md-view {
    display: flex;
    flex-direction: column;
    height: 100%;
    min-height: 0;
    overflow: auto;
    /* Wide code blocks scroll inside their own `pre`; a document must never
       push the pane into a sideways scroll. */
    overflow-x: hidden;
    padding: var(--sp-4) var(--sp-5);
  }

  /* Same measure as `.conv` in ChatPane: prose stays in a readable column
     instead of spanning a wide pane. */
  .md {
    max-width: 780px;
    margin: 0 auto;
    width: 100%;
  }

  /* Images arrive through `{@html}` and carry no scoped class, so their rule
     has to go through `:global`. */
  .md :global(img) {
    max-width: 100%;
    height: auto;
  }
</style>
