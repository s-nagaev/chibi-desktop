<script lang="ts">
  /**
   * One file pane: the same pane geometry and topbar as `ChatPane` (file name
   * as the title, parent directory as the chip, close button, sidebar restore
   * button in the leftmost pane while the sidebar is hidden) around a
   * read-only viewer body. No composer, no status bar: a file pane cannot
   * send anything.
   *
   * The viewer state (loading, error, binary placeholder, truncated banner)
   * lives here and is never persisted: the store keeps only the pane path and
   * the pane reads lazily on mount and on path change through the
   * `read_text_file` command (the allowlist-gated backend read; the frontend
   * never touches the filesystem itself).
   *
   * Image, video and PDF files are the exception: they are never read through
   * `read_text_file`. The pane hands the `viewfile://` protocol URL to
   * `ImageViewer` / `VideoViewer` / `PdfViewer`, which load the bytes directly
   * from the backend's custom URI scheme (`viewfile_protocol.rs`, Range-capable
   * and gated by the same allowlist).
   */
  import { transport } from '../../transport';
  import { asCmdError } from '../../transport/types';
  import { formatBytes } from './attachments';
  import CodeViewer from './CodeViewer.svelte';
  import ImageViewer from './ImageViewer.svelte';
  import MarkdownViewer from './MarkdownViewer.svelte';
  import PdfViewer from './PdfViewer.svelte';
  import TextViewer from './TextViewer.svelte';
  import VideoViewer from './VideoViewer.svelte';
  import { fileNameOf, parentDirectoryOf, viewerForPath, viewfileUrl } from './fileViewers';
  import { splitView } from './splitView.svelte';
  import type { FilePaneView } from './splitView.svelte';

  let {
    pane,
    active,
    canClose,
    width,
    restoreSidebar,
    onRestoreSidebar,
    onActivate,
  }: {
    pane: FilePaneView;
    /** The active pane owns the accent hairline and the full-strength title. */
    active: boolean;
    /** The close button shows only while more than one pane is open. */
    canClose: boolean;
    /** Fixed px width the store rebalanced for this pane (always >= its floor). */
    width: number;
    /** The leftmost pane hosts the sidebar restore button while it is hidden. */
    restoreSidebar: boolean;
    /** Show the sidebar again (the restore button's click). */
    onRestoreSidebar: () => void;
    onActivate: () => void;
  } = $props();

  /**
   * Mirror of the backend `read_text_file` default cap (2 MB): the truncated
   * banner reports the head the backend sent without passing `maxBytes`.
   */
  const READ_CAP_BYTES = 2 * 1024 * 1024;

  type PaneLoadState =
    | { status: 'loading' }
    | { status: 'error'; reason: string }
    | { status: 'binary' }
    | { status: 'media' }
    | { status: 'text'; content: string; truncated: boolean; size: number };

  let loadState = $state<PaneLoadState>({ status: 'loading' });
  /** Sequence guard: a read that lands after a newer read or unmount is dropped. */
  let requestSeq = 0;
  /** Line wrap for the code and text viewers; local, defaults off, not saved. */
  let codeWrap = $state<boolean>(false);
  let textWrap = $state<boolean>(false);

  /**
   * Narrow the `read_text_file` answer once, at the transport boundary. The
   * typed wire shape is text or binary; an error answer from a backend that
   * reports read failures in-band (and any unexpected shape) lands on the
   * error state instead of being rendered as content.
   */
  function stateFromAnswer(answer: unknown): PaneLoadState {
    if (answer !== null && typeof answer === 'object') {
      const record = answer as Record<string, unknown>;
      if (record.kind === 'binary') return { status: 'binary' };
      if (record.kind === 'error') {
        return {
          status: 'error',
          reason: typeof record.reason === 'string' ? record.reason : 'The file could not be read.',
        };
      }
      if (record.kind === 'text' && typeof record.content === 'string') {
        return {
          status: 'text',
          content: record.content,
          truncated: record.truncated === true,
          size: typeof record.size === 'number' ? record.size : record.content.length,
        };
      }
    }
    return { status: 'error', reason: 'Unexpected answer while reading the file.' };
  }

  /**
   * Whether the path is served by the `viewfile://` protocol (image, video or
   * PDF) instead of the text read command.
   */
  function isProtocolViewer(path: string): boolean {
    const kind = viewerForPath(path);
    return kind === 'image' || kind === 'video' || kind === 'pdf';
  }

  async function load(path: string): Promise<void> {
    const seq = ++requestSeq;
    // Image, video and PDF bytes come from the `viewfile://` protocol
    // directly: never ask `read_text_file` for them (it would refuse the
    // binary body).
    if (isProtocolViewer(path)) {
      loadState = { status: 'media' };
      return;
    }
    loadState = { status: 'loading' };
    try {
      const answer: unknown = await transport.invoke('read_text_file', { path });
      if (seq !== requestSeq) return;
      loadState = stateFromAnswer(answer);
    } catch (err) {
      if (seq !== requestSeq) return;
      const cmdError = asCmdError(err);
      const reason =
        cmdError?.message ?? (err instanceof Error ? err.message : String(err));
      loadState = { status: 'error', reason };
    }
  }

  // Read on mount and on every path change; the cleanup bumps the sequence so
  // a continuation that arrives after the effect re-runs (or after unmount)
  // never writes the state of a path this pane no longer shows. A new file
  // also starts with line wrap off (the wrap state is never persisted).
  $effect(() => {
    const path = pane.path;
    codeWrap = false;
    textWrap = false;
    void load(path);
    return () => {
      requestSeq++;
    };
  });

  function retry(): void {
    void load(pane.path);
  }

  const status = $derived(loadState.status);
  const content = $derived(loadState.status === 'text' ? loadState.content : '');
  const truncated = $derived(loadState.status === 'text' && loadState.truncated);
  const size = $derived(loadState.status === 'text' ? loadState.size : 0);
  const errorReason = $derived(loadState.status === 'error' ? loadState.reason : '');
  const viewer = $derived(viewerForPath(pane.path));
  /** The `viewfile://` URL the image/video/PDF viewers load from. */
  const mediaUrl = $derived(viewfileUrl(pane.path));
  /** Whether the wrap toggle applies to the current viewer (code and text only). */
  const hasWrap = $derived(viewer === 'code' || viewer === 'text');
  const wrapOn = $derived(viewer === 'code' ? codeWrap : textWrap);
  /** The wrap toggle shows only on a rendered text body of a code/text viewer. */
  const showWrapToggle = $derived(status === 'text' && hasWrap);

  function toggleWrap(): void {
    if (viewer === 'code') codeWrap = !codeWrap;
    else if (viewer === 'text') textWrap = !textWrap;
  }
  const title = $derived(fileNameOf(pane.path));
  const parentDir = $derived(parentDirectoryOf(pane.path));
  /** Human size once a text read reported it; null while unknown. */
  const sizeLabel = $derived(loadState.status === 'text' ? formatBytes(loadState.size) : null);
  /** The head the backend sent on a truncated read (the cap or the whole file). */
  const shownLabel = $derived(
    truncated ? formatBytes(Math.min(size, READ_CAP_BYTES)) : '',
  );

  // --- Save... context menu (the pane's content area) ----------------------

  let menuOpen = $state(false);
  let menuX = $state(0);
  let menuY = $state(0);
  let menu: HTMLDivElement | null = $state(null);
  let menuLeft = $state(0);
  let menuTop = $state(0);

  function openMenu(event: MouseEvent): void {
    // A right-click on an existing text selection keeps the native menu:
    // the text, code and markdown viewers rely on it for Copy, and the pane
    // must not swallow it. The Save menu is for right-clicks on the file.
    const selection = window.getSelection();
    if (selection !== null && !selection.isCollapsed) return;
    event.preventDefault();
    menuX = event.clientX;
    menuY = event.clientY;
    menuOpen = true;
  }

  function closeMenu(): void {
    menuOpen = false;
  }

  // Viewport-safe placement, one getBoundingClientRect pass per open/prop
  // change (the same pattern as MessageContextMenu).
  $effect(() => {
    const el = menu;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const margin = 8;
    menuLeft = Math.max(margin, Math.min(menuX, window.innerWidth - rect.width - margin));
    menuTop =
      menuY + rect.height > window.innerHeight - margin
        ? Math.max(margin, menuY - rect.height)
        : menuY;
  });

  /** Non-modal save feedback (no dialog): one toast, auto-dismissed. */
  let saveToast = $state<string | null>(null);
  let saveToastTimer: ReturnType<typeof setTimeout> | undefined;

  function showSaveToast(message: string): void {
    saveToast = message;
    if (saveToastTimer !== undefined) clearTimeout(saveToastTimer);
    saveToastTimer = setTimeout(() => (saveToast = null), 4000);
  }

  let saving = $state(false);

  /**
   * Save flow: the dialog opens rooted in the user's Downloads directory and
   * pre-named with the file's base name (`pick_save_view_file_path`); a
   * cancel answers `null` and copies nothing. The chosen destination goes to
   * `save_view_file`, whose allowlist gate is the same one the pane's own
   * readers pass. Success and failure surface through the pane toast.
   */
  async function saveFile(): Promise<void> {
    if (saving) return;
    closeMenu();
    saving = true;
    try {
      const destination = await transport.invoke('pick_save_view_file_path', {
        defaultName: title,
      });
      if (destination === null) return;
      await transport.invoke('save_view_file', {
        sourcePath: pane.path,
        destinationPath: destination,
      });
      showSaveToast(`Saved to ${destination}`);
    } catch {
      showSaveToast(`Could not save ${title}.`);
    } finally {
      saving = false;
    }
  }
  /** Timer cleanup on unmount (the toast must not resurrect itself). */
  $effect(() => {
    return () => {
      if (saveToastTimer !== undefined) clearTimeout(saveToastTimer);
    };
  });
</script>

<!-- Clicking or focusing anywhere in the pane activates it (same pattern as
     ChatPane). -->
<section
  class="pane file-pane"
  class:active
  role="group"
  aria-label="File pane"
  data-testid="file-pane"
  data-pane-active={active}
  style="flex: 0 0 {width}px;"
  onpointerdown={onActivate}
  onfocusin={onActivate}
  oncontextmenu={openMenu}
>
  <div class="main">
    <header class="topbar">
      <div class="topbar-group">
        <!-- Sidebar restore: an in-flow member of the title group, before the
             title, exactly like ChatPane's. -->
        {#if restoreSidebar}
          <button
            type="button"
            class="pane-restore"
            title="Show sidebar"
            aria-label="Show sidebar"
            onclick={onRestoreSidebar}
            data-testid="sidebar-restore"
          >
            <svg width="11" height="11" viewBox="0 0 12 12" fill="none"><path d="M9.5 2.5v7" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/><path d="M3.5 2.5 7 6 3.5 9.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>
          </button>
        {/if}
        <h1 data-testid="file-pane-title">{title}</h1>
        {#if parentDir !== ''}
          <span class="chip file-chip" title={parentDir} data-testid="file-pane-chip">
            <svg width="11" height="11" viewBox="0 0 12 12" fill="none"><path d="M1.5 3.5A1 1 0 012.5 2.5h2.2l1.2 1.4h4.1a1 1 0 011 1v4.6a1 1 0 01-1 1h-7.5a1 1 0 01-1-1v-6z" stroke="currentColor" stroke-width="1.1"/></svg>
            {parentDir}{#if sizeLabel !== null} · {sizeLabel}{/if}
          </span>
        {/if}
      </div>
      <div class="topbar-group topbar-right">
        <!-- Wrap toggle: only while a code or text body is shown, before the
             close button (same placement and SVG as the approved mockup). -->
        {#if showWrapToggle}
          <button
            type="button"
            class="tool-btn"
            class:on={wrapOn}
            title="Toggle line wrap"
            aria-label="Toggle line wrap"
            aria-pressed={wrapOn}
            onclick={toggleWrap}
            data-testid="wrap-toggle"
          >
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none"><path d="M2.6 4.6h10.8M2.6 8.2h7.2a2.1 2.1 0 0 1 0 4.2H7" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/><path d="M8.4 10.9 6.7 12.4 8.4 13.9" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>
          </button>
        {/if}
        {#if canClose}
          <button
            type="button"
            class="pane-close"
            title="Close pane"
            aria-label="Close pane"
            onclick={() => splitView.closePane(pane.id)}
            data-testid="pane-close"
          >
            <svg width="11" height="11" viewBox="0 0 12 12" fill="none"><path d="M3 3l6 6M9 3l-6 6" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>
          </button>
        {/if}
      </div>
    </header>

    <div class="conversation" data-testid="file-pane-body">
      {#if status === 'loading'}
        <div class="file-center" data-testid="file-loading">
          <p class="file-state-detail">Loading…</p>
        </div>
      {:else if status === 'error'}
        <div class="file-center" data-testid="file-error">
          <p class="file-state-title">Could not open this file</p>
          <p class="file-state-detail" data-testid="file-error-reason">{errorReason}</p>
          <button type="button" class="btn file-retry" onclick={retry} data-testid="file-retry">
            Retry
          </button>
        </div>
      {:else if status === 'binary'}
        <div class="file-center" data-testid="file-binary">
          <p class="file-state-title">Unsupported preview</p>
          <p class="file-state-detail" data-testid="file-binary-name">{title}</p>
          <p class="file-state-hint">Binary files (including audio) are not previewed in a text pane.</p>
        </div>
      {:else if status === 'media'}
        <div class="file-view media" data-testid="file-view" data-viewer={viewer}>
          {#if viewer === 'image'}
            <ImageViewer url={mediaUrl} name={title} />
          {:else if viewer === 'video'}
            <VideoViewer url={mediaUrl} name={title} />
          {:else if viewer === 'pdf'}
            <PdfViewer url={mediaUrl} name={title} />
          {/if}
        </div>
      {:else}
        {#if truncated}
          <div class="truncation-banner" data-testid="file-truncated-banner">
            Showing first {shownLabel} of {formatBytes(size)}
          </div>
        {/if}
        <div class="file-view" data-testid="file-view" data-viewer={viewer}>
          {#if viewer === 'md'}
            <MarkdownViewer {content} />
          {:else if viewer === 'code'}
            <CodeViewer {content} path={pane.path} wrap={codeWrap} />
          {:else}
            <TextViewer {content} wrap={textWrap} />
          {/if}
        </div>
      {/if}
    </div>

    {#if saveToast !== null}
      <!-- Save feedback (success and failure): non-modal, auto-dismissed. -->
      <div class="file-toast" role="status" data-testid="file-save-toast">{saveToast}</div>
    {/if}
  </div>

  {#if menuOpen}
    <div
      class="ctx-menu"
      role="menu"
      data-file-menu=""
      data-testid="file-context-menu"
      bind:this={menu}
      style="left: {menuLeft}px; top: {menuTop}px;"
    >
      <button
        type="button"
        class="ctx-item"
        role="menuitem"
        data-testid="file-save-action"
        onclick={() => void saveFile()}
      >
        Save...
      </button>
    </div>
  {/if}
</section>

<!-- The menu closes on a pointerdown anywhere else (same pattern as the
     message context menu) and on Escape. -->
<svelte:window
  onpointerdown={(event) => {
    const target = event.target as Element | null;
    if (menuOpen && target?.closest('[data-file-menu]') === null) {
      closeMenu();
    }
  }}
  onkeydown={(event) => {
    if (menuOpen && event.key === 'Escape') closeMenu();
  }}
/>

<style>
  /* Same pane geometry and topbar styling as ChatPane (scoped copy: the
     component's styles do not cascade into it). */
  .pane {
    display: flex;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
    position: relative;
  }

  .main {
    flex: 1;
    display: flex;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
  }

  .topbar {
    display: flex;
    align-items: center;
    height: var(--topbar-h);
    flex: none;
    padding: 0 var(--sp-5);
    border-bottom: 1px solid var(--border);
    background: var(--bg-app);
  }

  .pane .topbar h1 {
    color: var(--text-secondary);
  }

  .pane.active .topbar {
    box-shadow: inset 0 -1px 0 var(--accent-ring);
  }

  .pane.active .topbar h1 {
    color: var(--text-primary);
  }

  .pane.active .topbar .chip {
    color: var(--text-secondary);
  }

  .topbar-group {
    display: flex;
    align-items: center;
    gap: var(--sp-3);
    min-width: 0;
    max-width: 100%;
  }

  .topbar h1 {
    min-width: 0;
    font-size: var(--fs-md);
    font-weight: 600;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .topbar-right {
    margin-left: auto;
    justify-content: flex-end;
    flex: none;
  }

  /* Topbar icon button, same box and weight as .pane-close (mockup). */
  .tool-btn {
    display: grid;
    place-items: center;
    width: 22px;
    height: 22px;
    flex: none;
    border-radius: var(--r-sm);
    color: var(--text-faint);
    line-height: 0;
  }

  .tool-btn:hover {
    background: var(--bg-elevated);
    color: var(--text-primary);
  }

  .tool-btn.on {
    color: var(--accent-text);
  }

  .pane-close {
    display: grid;
    place-items: center;
    width: 22px;
    height: 22px;
    flex: none;
    border-radius: var(--r-sm);
    color: var(--text-faint);
    line-height: 0;
  }

  .pane-close:hover {
    background: var(--bg-elevated);
    color: var(--text-primary);
  }

  .pane-restore {
    display: grid;
    place-items: center;
    width: 22px;
    height: 22px;
    flex: none;
    border-radius: var(--r-sm);
    color: var(--text-faint);
    line-height: 0;
  }

  .pane-restore:hover {
    background: var(--bg-elevated);
    color: var(--text-primary);
  }

  .chip {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    padding: 3px 10px;
    border-radius: var(--r-full);
    border: 1px solid var(--border);
    background: var(--bg-panel);
    font-family: var(--font-mono);
    font-size: var(--fs-xs);
    color: var(--text-muted);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  /* The file chip gives up its width before the file name: the name is the
     pane's identity and never truncates first. */
  .file-chip {
    flex: 0 1 auto;
  }

  .file-pane .topbar h1 {
    flex: 0 0 auto;
  }

  .conversation {
    flex: 1;
    overflow-y: auto;
    min-height: 0;
    overscroll-behavior: contain;
  }

  /* ---- truncated banner ---- */

  .truncation-banner {
    position: sticky;
    top: 0;
    z-index: 1;
    padding: var(--sp-2) var(--sp-5);
    border-bottom: 1px solid var(--border);
    background: var(--bg-elevated);
    color: var(--text-muted);
    font-size: var(--fs-xs);
    font-family: var(--font-mono);
  }

  /* ---- viewer body ---- */

  .file-view {
    min-height: 0;
  }

  /* Image, video and PDF viewers fill the pane body: the stage owns its own
     scroller and fits the media to the available height. */
  .file-view.media {
    display: flex;
    flex-direction: column;
    height: 100%;
    min-height: 0;
  }

  /* ---- loading / error / binary states ---- */

  .file-center {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: var(--sp-2);
    min-height: 100%;
    padding: var(--sp-6) var(--sp-5);
    text-align: center;
  }

  .file-state-title {
    font-size: var(--fs-md);
    font-weight: 600;
    color: var(--text-primary);
  }

  .file-state-detail {
    color: var(--text-muted);
    font-size: var(--fs-sm);
    overflow-wrap: anywhere;
  }

  .file-state-hint {
    color: var(--text-faint);
    font-size: var(--fs-xs);
  }

  .file-retry {
    margin-top: var(--sp-3);
  }

  /* ---- save context menu (same look as MessageContextMenu) ---- */

  .ctx-menu {
    position: fixed;
    z-index: 60;
    min-width: 140px;
    padding: 4px;
    background: var(--bg-elevated);
    border: 1px solid var(--border-strong);
    border-radius: var(--r-md);
    box-shadow: 0 8px 24px rgb(0 0 0 / 35%);
  }

  .ctx-item {
    display: block;
    width: 100%;
    text-align: left;
    padding: 6px 10px;
    border-radius: var(--r-sm);
    color: var(--text-secondary);
    font-size: var(--fs-sm);
  }

  .ctx-item:hover {
    background: var(--bg-panel);
    color: var(--text-primary);
  }

  /* ---- save toast (same look as the sidebar's split toast) ---- */

  .file-toast {
    position: absolute;
    left: var(--sp-5);
    bottom: var(--sp-4);
    z-index: 55;
    max-width: calc(100% - 2 * var(--sp-5));
    padding: 6px 12px;
    border: 1px solid var(--border-strong);
    border-radius: var(--r-md);
    background: var(--bg-elevated);
    color: var(--text-secondary);
    font-size: var(--fs-xs);
    box-shadow: 0 8px 24px rgb(0 0 0 / 35%);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
</style>
