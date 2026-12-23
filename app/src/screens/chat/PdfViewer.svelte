<script lang="ts">
  /**
   * PDF viewer body for the file pane: the document loads from the `viewfile://`
   * custom URI scheme (the `viewfileUrl` helper in `fileViewers.ts` builds the
   * URL the pane passes in), never through `read_text_file`. Pages render one
   * to a `<canvas>` with pdf.js; only pages near the viewport render (an
   * IntersectionObserver schedules them), the rest keep correctly sized
   * placeholder boxes. Fit-width and +/- zoom, page navigation and explicit
   * loading and error states complete the viewer, in the same visual language
   * as `ImageViewer` / `VideoViewer`.
   */
  import { getDocument, GlobalWorkerOptions } from 'pdfjs-dist';
  import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
  import type { PDFDocumentProxy, RenderTask } from 'pdfjs-dist';

  // One-time worker wiring: Vite resolves the `?url` import to the emitted
  // worker asset URL. If the worker asset fails to load, pdf.js falls back to
  // its fake (main-thread) worker on its own, so a broken worker degrades
  // performance instead of crashing the viewer.
  GlobalWorkerOptions.workerSrc = workerUrl;

  let {
    url,
    name,
  }: {
    /** The `viewfile://localhost/<encoded path>` URL to load. */
    url: string;
    /** File name shown in the viewer toolbar. */
    name: string;
  } = $props();

  const MIN_SCALE = 0.25;
  const MAX_SCALE = 4;
  const ZOOM_STEP = 1.25;
  /** Horizontal padding around the page column, in px (matches --sp-4). */
  const PAGE_PAD = 16;
  /** Vertical margin (px) around the viewport within which a page renders. */
  const RENDER_MARGIN = 300;

  type DocState = 'loading' | 'loaded' | 'error';

  interface PageBox {
    /** Page number, 1-based. */
    page: number;
    /** Page size in CSS px at scale 1 (pdf.js viewport units). */
    width: number;
    height: number;
  }

  let status = $state<DocState>('loading');
  /** Per-page placeholder boxes, in document order (page 1 first). */
  let pages = $state<PageBox[]>([]);
  let numPages = $state<number>(0);
  /** Fit-width mode (the default) or the explicit zoom factor. */
  let fitWidth = $state<boolean>(true);
  let scale = $state<number>(1);
  /** 1-based number of the page the reader is on. */
  let currentPage = $state<number>(1);
  /** Bumped by Retry so the document reloads from scratch. */
  let retrySeq = $state<number>(0);
  /** Value of the page jump input. */
  let pageInput = $state<number>(1);

  let stageEl = $state<HTMLDivElement | null>(null);
  /** Stage width in px; drives the fit-width scale. */
  let stageWidth = $state<number>(0);

  /** Page wrapper elements, by 1-based page number (filled by the action). */
  let pageEls = new Map<number, HTMLElement>();
  /** The loaded document; null before load and after cleanup. */
  let doc: PDFDocumentProxy | null = null;
  /** Seq guard: a load that lands after a newer one (or unmount) is dropped. */
  let loadSeq = 0;
  /** Generation bumped on every scale change; stale renders stop silently. */
  let renderGen = 0;
  let observer: IntersectionObserver | null = null;
  let resizeObserver: ResizeObserver | null = null;
  /** Pending render tasks, by page; cancelled on zoom change and cleanup. */
  let renderTasks = new Map<number, RenderTask>();
  /** Pages near the viewport (1-based); drives re-rendering on zoom changes. */
  let visiblePages = new Set<number>();
  /** Last seen intersection ratio per visible page; picks the current page. */
  let visibleRatios = new Map<number, number>();
  /** Pages already rendered at the current generation. */
  let renderedPages = new Set<number>();

  function clampScale(value: number): number {
    return Math.min(MAX_SCALE, Math.max(MIN_SCALE, value));
  }

  /** Scale that fits the first page's width into the stage padding included. */
  const fitScale = $derived.by(() => {
    const first = pages[0];
    if (first === undefined || stageWidth <= 2 * PAGE_PAD) return 1;
    return clampScale((stageWidth - 2 * PAGE_PAD) / first.width);
  });
  /** The scale the viewer renders at: fit-width derived or explicit. */
  const effectiveScale = $derived(fitWidth ? fitScale : scale);

  const zoomLabel = $derived(fitWidth ? 'Fit' : `${Math.round(effectiveScale * 100)}%`);

  // A new URL (or a Retry) starts from scratch: loading, fit width, page 1.
  // The cleanup tears the previous document down, so a pane path change
  // replaces everything cleanly.
  $effect(() => {
    url;
    retrySeq;
    teardown();
    status = 'loading';
    pages = [];
    numPages = 0;
    currentPage = 1;
    pageInput = 1;
    fitWidth = true;
    scale = 1;
    const seq = ++loadSeq;
    void loadDocument(seq);
    return () => {
      loadSeq++;
      teardown();
    };
  });

  $effect(() => {
    // Track the scale sources: an effective scale change re-renders the
    // visible pages at the new size (placeholder boxes resize via markup).
    effectiveScale;
    if (status !== 'loaded') return;
    rerenderVisible();
  });

  async function loadDocument(seq: number): Promise<void> {
    try {
      const loaded = await getDocument({ url }).promise;
      if (seq !== loadSeq) {
        void loaded.destroy();
        return;
      }
      doc = loaded;
      // Collect the real per-page sizes once: placeholders then match every
      // page even in mixed-size documents.
      const boxes: PageBox[] = [];
      for (let i = 1; i <= loaded.numPages; i++) {
        const page = await loaded.getPage(i);
        if (seq !== loadSeq) return;
        const viewport = page.getViewport({ scale: 1 });
        boxes.push({ page: i, width: viewport.width, height: viewport.height });
      }
      if (seq !== loadSeq) return;
      pages = boxes;
      numPages = loaded.numPages;
      status = 'loaded';
      // The page wrappers mount on the next flush, after `pages` lands.
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      if (seq !== loadSeq) return;
      setupObservers();
      stageWidth = stageEl?.clientWidth ?? 0;
      rerenderVisible();
    } catch {
      if (seq !== loadSeq) return;
      // A failure after the document landed (for example `getPage` throwing)
      // must still release it, or the proxy leaks until the next teardown.
      const failed = doc;
      doc = null;
      if (failed !== null) void failed.destroy();
      status = 'error';
    }
  }

  function setupObservers(): void {
    const stage = stageEl;
    if (stage === null) return;
    stageWidth = stage.clientWidth;
    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(() => {
        stageWidth = stage.clientWidth;
      });
      resizeObserver.observe(stage);
    }
    if (typeof IntersectionObserver === 'undefined') {
      // No IntersectionObserver (jsdom): render every page instead of none.
      for (let i = 1; i <= numPages; i++) queueRender(i);
      return;
    }
    observer = new IntersectionObserver(onIntersect, {
      root: stage,
      rootMargin: `${RENDER_MARGIN}px 0px`,
    });
    for (const el of pageEls.values()) observer.observe(el);
  }

  function onIntersect(entries: IntersectionObserverEntry[]): void {
    for (const entry of entries) {
      const page = Number((entry.target as HTMLElement).dataset.page);
      if (!Number.isInteger(page)) continue;
      if (entry.isIntersecting) {
        visiblePages.add(page);
        visibleRatios.set(page, entry.intersectionRatio);
        queueRender(page);
      } else {
        visiblePages.delete(page);
        visibleRatios.delete(page);
      }
    }
    // The current page is the most fully visible one; keeps the indicator and
    // the navigation in step with free scrolling.
    let best = 0;
    for (const [page, ratio] of visibleRatios) {
      if (ratio > best) {
        best = ratio;
        currentPage = page;
      }
    }
  }

  /** A rejected render task is an error unless the render was cancelled. */
  function isCancelledRender(err: unknown): boolean {
    if ((err as { name?: string } | null)?.name === 'RenderingCancelledException') {
      return true;
    }
    const message = err instanceof Error ? err.message : String(err);
    return message.includes('cancel');
  }

  function queueRender(page: number): void {
    if (doc === null || status !== 'loaded') return;
    if (renderedPages.has(page)) return;
    void renderPage(page);
  }

  async function renderPage(page: number): Promise<void> {
    if (doc === null) return;
    const gen = renderGen;
    renderedPages.add(page);
    try {
      const pdfPage = await doc.getPage(page);
      if (gen !== renderGen) return;
      // A leftover task for this page (a superseded re-render) goes first.
      renderTasks.get(page)?.cancel();
      const el = pageEls.get(page);
      const canvas = el?.querySelector('canvas') ?? null;
      const ctx = canvas?.getContext('2d') ?? null;
      if (canvas === null || ctx === null) return;
      // Backing store at devicePixelRatio for crisp text; the CSS size stays
      // at the plain scale, so the canvas fills its placeholder box exactly.
      const dpr = window.devicePixelRatio || 1;
      const viewport = pdfPage.getViewport({ scale: effectiveScale * dpr });
      canvas.width = Math.floor(viewport.width);
      canvas.height = Math.floor(viewport.height);
      const task = pdfPage.render({ canvasContext: ctx, viewport });
      renderTasks.set(page, task);
      await task.promise;
    } catch (err) {
      // A cancelled render task rejects; that is not an error to surface.
      // Any other failure un-marks the page so a later re-render pass (a zoom
      // change or a renewed intersection) can retry it instead of leaving a
      // permanently blank canvas behind a "rendered" mark.
      if (!isCancelledRender(err)) renderedPages.delete(page);
    } finally {
      if (gen === renderGen) renderTasks.delete(page);
    }
  }

  /**
   * Re-render the visible pages at the current scale: cancel everything
   * pending, blank the canvases and schedule the visible set again.
   */
  function rerenderVisible(): void {
    renderGen++;
    for (const task of renderTasks.values()) task.cancel();
    renderTasks.clear();
    renderedPages.clear();
    for (const el of pageEls.values()) {
      const canvas = el.querySelector('canvas');
      if (canvas !== null) {
        canvas.width = 0;
        canvas.height = 0;
      }
    }
    // Nothing observed yet (or nothing visible): page 1 is the safe bet.
    if (visiblePages.size === 0) visiblePages.add(1);
    for (const page of visiblePages) queueRender(page);
  }

  /** Full teardown: render tasks, observers, the document, element map. */
  function teardown(): void {
    renderGen++;
    for (const task of renderTasks.values()) task.cancel();
    renderTasks.clear();
    renderedPages.clear();
    visiblePages.clear();
    visibleRatios.clear();
    observer?.disconnect();
    observer = null;
    resizeObserver?.disconnect();
    resizeObserver = null;
    const previous = doc;
    doc = null;
    if (previous !== null) void previous.destroy();
    pageEls.clear();
  }

  function zoomBy(factor: number): void {
    fitWidth = false;
    scale = clampScale(effectiveScale * factor);
  }

  function fitToWidth(): void {
    fitWidth = true;
  }

  function scrollToPage(page: number): void {
    const target = Math.min(numPages, Math.max(1, Math.round(page)));
    if (Number.isNaN(target)) return;
    currentPage = target;
    pageInput = target;
    pageEls.get(target)?.scrollIntoView({ block: 'start' });
  }

  function prevPage(): void {
    scrollToPage(currentPage - 1);
  }

  function nextPage(): void {
    scrollToPage(currentPage + 1);
  }

  function onPageKey(event: KeyboardEvent): void {
    if (event.key === 'Enter') {
      scrollToPage(Number(pageInput));
      (event.currentTarget as HTMLInputElement).blur();
    }
  }

  /** Action: register each page wrapper for rendering and observation. */
  function setPage(el: HTMLElement, page: number): { destroy: () => void } {
    pageEls.set(page, el);
    return {
      destroy: () => {
        pageEls.delete(page);
      },
    };
  }

  function pageSize(box: PageBox): string {
    const width = Math.max(1, Math.round(box.width * effectiveScale));
    const height = Math.max(1, Math.round(box.height * effectiveScale));
    return `width: ${width}px; height: ${height}px;`;
  }
</script>

<div class="pdf-view" data-testid="pdf-viewer">
  {#if status === 'error'}
    <div class="media-center" data-testid="pdf-error">
      <p class="media-state-title">Could not open this file</p>
      <p class="media-state-detail" data-testid="pdf-error-name">{name}</p>
      <p class="media-state-hint">The PDF could not be loaded.</p>
      <button
        type="button"
        class="btn media-retry"
        onclick={() => (retrySeq += 1)}
        data-testid="pdf-retry"
      >
        Retry
      </button>
    </div>
  {:else}
    <div class="media-toolbar" data-testid="pdf-toolbar">
      <span class="media-name" title={name} data-testid="pdf-name">{name}</span>
      <div class="pdf-controls">
        <div class="zoom-controls">
          <button
            type="button"
            class="btn zoom-btn"
            class:on={fitWidth}
            title="Fit width"
            aria-label="Fit width"
            aria-pressed={fitWidth}
            onclick={fitToWidth}
            data-testid="pdf-fit"
          >
            Fit
          </button>
          <button
            type="button"
            class="btn zoom-btn"
            title="Zoom out"
            aria-label="Zoom out"
            onclick={() => zoomBy(1 / ZOOM_STEP)}
            data-testid="pdf-zoom-out"
          >
            -
          </button>
          <span class="zoom-label" data-testid="pdf-zoom-label">{zoomLabel}</span>
          <button
            type="button"
            class="btn zoom-btn"
            title="Zoom in"
            aria-label="Zoom in"
            onclick={() => zoomBy(ZOOM_STEP)}
            data-testid="pdf-zoom-in"
          >
            +
          </button>
        </div>
        {#if status === 'loaded'}
          <div class="page-nav">
            <button
              type="button"
              class="btn zoom-btn"
              title="Previous page"
              aria-label="Previous page"
              disabled={currentPage <= 1}
              onclick={prevPage}
              data-testid="pdf-page-prev"
            >
              ‹
            </button>
            <input
              class="page-input"
              type="number"
              min="1"
              max={numPages}
              bind:value={pageInput}
              onkeydown={onPageKey}
              aria-label="Page number"
              data-testid="pdf-page-input"
            />
            <span class="page-total" data-testid="pdf-page-total">/ {numPages}</span>
            <button
              type="button"
              class="btn zoom-btn"
              title="Next page"
              aria-label="Next page"
              disabled={currentPage >= numPages}
              onclick={nextPage}
              data-testid="pdf-page-next"
            >
              ›
            </button>
          </div>
        {/if}
      </div>
    </div>
    <div class="pdf-stage" bind:this={stageEl} data-testid="pdf-stage">
      <div class="pdf-pages">
        {#each pages as box (box.page)}
          <div
            class="pdf-page"
            style={pageSize(box)}
            data-page={box.page}
            data-testid="pdf-page-{box.page}"
            use:setPage={box.page}
          >
            <canvas style={pageSize(box)}></canvas>
          </div>
        {/each}
      </div>
      {#if status === 'loading'}
        <div class="media-overlay" data-testid="pdf-loading">Loading…</div>
      {/if}
    </div>
  {/if}
</div>

<style>
  .pdf-view {
    display: flex;
    flex-direction: column;
    height: 100%;
    min-height: 0;
  }

  .media-toolbar {
    display: flex;
    align-items: center;
    gap: var(--sp-3);
    flex: none;
    padding: var(--sp-2) var(--sp-5);
    border-bottom: 1px solid var(--border);
    background: var(--bg-app);
  }

  .media-name {
    min-width: 0;
    font-family: var(--font-mono);
    font-size: var(--fs-xs);
    color: var(--text-muted);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .pdf-controls {
    display: flex;
    align-items: center;
    gap: var(--sp-3);
    margin-left: auto;
    flex: none;
  }

  /* Two-class selector so it wins over the global `.btn` padding. */
  .zoom-controls .zoom-btn,
  .page-nav .zoom-btn {
    min-width: 26px;
    padding: 2px var(--sp-2);
    justify-content: center;
    border-radius: var(--r-sm);
    font-family: var(--font-mono);
    font-size: var(--fs-xs);
  }

  .zoom-controls .zoom-btn.on {
    color: var(--accent-text);
    border-color: var(--accent);
    background: var(--bg-elevated);
  }

  .zoom-label {
    min-width: 44px;
    text-align: center;
    font-family: var(--font-mono);
    font-size: var(--fs-xs);
    color: var(--text-muted);
    font-variant-numeric: tabular-nums;
  }

  .page-nav {
    display: flex;
    align-items: center;
    gap: var(--sp-1);
  }

  .page-input {
    width: 48px;
    min-width: 0;
    padding: 2px var(--sp-1);
    border: 1px solid var(--border);
    border-radius: var(--r-sm);
    background: var(--bg-panel);
    color: var(--text-primary);
    font-family: var(--font-mono);
    font-size: var(--fs-xs);
    text-align: center;
    font-variant-numeric: tabular-nums;
  }

  .page-total {
    font-family: var(--font-mono);
    font-size: var(--fs-xs);
    color: var(--text-muted);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }

  .pdf-stage {
    position: relative;
    flex: 1;
    min-height: 0;
    overflow: auto;
    background: var(--bg-code);
  }

  .pdf-pages {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: var(--sp-4);
    padding: var(--sp-4);
    min-width: fit-content;
  }

  /* The placeholder box: correct size before and after the page renders. */
  .pdf-page {
    flex: none;
    background: #fff;
    border-radius: var(--r-sm);
    box-shadow: 0 1px 3px rgb(0 0 0 / 0.25);
  }

  .pdf-page canvas {
    display: block;
  }

  .media-overlay {
    position: absolute;
    inset: 0;
    display: grid;
    place-items: center;
    color: var(--text-muted);
    font-size: var(--fs-sm);
    pointer-events: none;
  }

  .media-center {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: var(--sp-2);
    flex: 1;
    min-height: 0;
    padding: var(--sp-6) var(--sp-5);
    text-align: center;
  }

  .media-state-title {
    font-size: var(--fs-md);
    font-weight: 600;
    color: var(--text-primary);
  }

  .media-state-detail {
    color: var(--text-muted);
    font-size: var(--fs-sm);
    overflow-wrap: anywhere;
  }

  .media-state-hint {
    color: var(--text-faint);
    font-size: var(--fs-xs);
  }

  .media-retry {
    margin-top: var(--sp-3);
  }
</style>
