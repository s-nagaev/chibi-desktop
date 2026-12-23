<script lang="ts">
  /**
   * Plain text viewer body: a single `pre.file-pre` holding the content as
   * text, never as HTML. The wrap state is owned by `FilePane` (the toggle
   * button is in the pane topbar).
   */
  let {
    content,
    wrap,
  }: {
    content: string;
    /** Wrap long lines inside the pane width instead of scrolling sideways. */
    wrap: boolean;
  } = $props();
</script>

<pre class="file-pre" class:wrap data-testid="text-viewer">{content}</pre>

<style>
  .file-pre {
    margin: 0;
    padding: var(--sp-4) var(--sp-5) var(--sp-7);
    font-family: var(--font-mono);
    font-size: var(--fs-sm);
    line-height: 1.65;
    color: var(--text-secondary);
    white-space: pre;
    tab-size: 2;
    overflow-x: auto;
  }

  .file-pre.wrap {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
</style>
