<script lang="ts">
  /**
   * Code viewer body: highlight.js markup inside `pre.code-body > code.hljs`
   * with a sticky line-number gutter, laid out as in the approved mockup
   * (variant A). The wrap state is owned by `FilePane` because the toggle
   * button sits in the pane topbar.
   */
  import { languageForPath } from './fileViewers';
  import { highlightSource, lineCount } from './fileHighlight';

  /** Above this many lines the gutter is dropped to keep the DOM small. */
  const GUTTER_LINE_LIMIT = 5000;

  let {
    content,
    path,
    wrap,
  }: {
    content: string;
    /** File path the language is derived from. */
    path: string;
    /** Wrap long lines instead of scrolling horizontally. */
    wrap: boolean;
  } = $props();

  // Derived from content and path only: toggling wrap must not re-highlight.
  const highlighted = $derived(highlightSource(content, languageForPath(path)));
  const lineNumbers = $derived(
    Array.from({ length: lineCount(content) }, (_, index) => index + 1),
  );
  /**
   * The gutter shows only without wrapping: a wrapped logical line spans
   * several visual lines, so the gutter's one number per line would no longer
   * line up with the code. Very long files drop the gutter for DOM size.
   */
  const showGutter = $derived(!wrap && lineNumbers.length <= GUTTER_LINE_LIMIT);
</script>

<div class="codeview" data-testid="code-viewer">
  <div class="code-grid" class:wrap>
    {#if showGutter}
      <div class="gutter" aria-hidden="true">
        {#each lineNumbers as number (number)}<span>{number}</span>{/each}
      </div>
    {/if}
    <pre class="code-body" class:wrap><code class="hljs" class:wrap>{@html highlighted}</code></pre>
  </div>
</div>

<style>
  /* Sticky gutter and body geometry copied from the approved mockup. */
  .codeview {
    flex: 1;
    min-height: 0;
    overflow: auto;
    background: var(--bg-code);
  }

  .code-grid {
    display: flex;
    min-width: max-content;
  }

  .gutter {
    position: sticky;
    left: 0;
    flex: none;
    padding: var(--sp-4) var(--sp-2) var(--sp-4) var(--sp-4);
    border-right: 1px solid var(--border);
    background: var(--bg-code);
    font-family: var(--font-mono);
    font-size: var(--fs-sm);
    line-height: 1.65;
    color: var(--text-faint);
    text-align: right;
    font-variant-numeric: tabular-nums;
    user-select: none;
  }

  .gutter span {
    display: block;
  }

  .code-body {
    flex: none;
    margin: 0;
    padding: var(--sp-4);
    border: none;
    border-radius: 0;
    background: transparent;
    font-family: var(--font-mono);
    font-size: var(--fs-sm);
    line-height: 1.65;
    white-space: pre;
    tab-size: 2;
    overflow: visible;
    color: var(--text-secondary);
  }

  /* Wrap on: the grid shrinks to the pane width and the body wraps; the
     gutter is not rendered in this mode (see showGutter). */
  .code-grid.wrap {
    min-width: 0;
  }

  .code-body.wrap {
    flex: 1 1 auto;
    min-width: 0;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }

  /* The global `pre code` rule sets white-space on the inner code element
     itself, so the wrap mode has to target that element too: a pre-wrap on
     the pre element alone would not be inherited. */
  .code-body.wrap code,
  code.wrap {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
</style>
