<script module lang="ts">
  import type { ThreadMeta } from '../../transport/types';

  /**
   * One sidebar row: a chat thread or a collection. Collections share the
   * thread projection shape (so one grouping pass covers both) plus a `kind`
   * discriminator that drives the row rendering and the context menu.
   */
  export type SidebarRow = ThreadMeta & { kind: 'thread' | 'collection' };
</script>

<script lang="ts">
  /**
   * One sidebar row (mockup `.thread`): the title or its inline rename input,
   * the model/status meta lane and the row state markers (sound anchor, count
   * badge, working ring, unread dot). The pane highlights and the markers are
   * read from the split view, playback and thread stores right here; the
   * sidebar shell owns the rename state and the four context menus and
   * receives the row's clicks, right-clicks and rename input events through
   * its callback props.
   */
  import { playback } from '../../stores/playback.svelte';
  import type { ChatState } from './state.svelte';
  import { splitView } from './splitView.svelte';

  let {
    chat,
    row,
    editing,
    unread,
    editValue = $bindable(''),
    onopen,
    onmenu,
    oncommitrename,
    oncancelrename,
  }: {
    chat: ChatState;
    row: SidebarRow;
    /** True while this row's inline rename input is showing. */
    editing: boolean;
    /** True when the row shows content the user has not seen yet. */
    unread: boolean;
    /** Text of the inline rename input, owned by the shell. */
    editValue?: string;
    /** A click on the row opens the thread or the collection. */
    onopen: (row: SidebarRow) => void;
    /** A right-click on the row opens its context menu. */
    onmenu: (row: SidebarRow, event: MouseEvent) => void;
    /** Enter or blur on the rename input commits the new title. */
    oncommitrename: (row: SidebarRow) => void;
    /** Escape on the rename input drops the edit. */
    oncancelrename: (row: SidebarRow) => void;
  } = $props();

  /** Collections render like threads; the kind picks the state markers. */
  const threadKind = $derived(row.kind === 'thread');

  /** The thread the ACTIVE pane shows, or null while the shell is restoring. */
  function activeThreadId(): string | null {
    return splitView.activeChatPane()?.chat.threadId ?? null;
  }

  /** The collection shown by the active pane, or null when it is not a collection pane. */
  function activeCollectionId(): string | null {
    const pane = splitView.activePane;
    return pane !== null && pane.kind === 'collection' ? pane.collectionId : null;
  }

  /** True when the thread is open in a pane other than the active one. */
  function isInBackgroundPane(threadId: string): boolean {
    const pane = splitView.paneOfThread(threadId);
    return pane !== null && pane.id !== splitView.activePaneId;
  }

  /** True when the collection is open in a pane other than the active one. */
  function isCollectionInBackgroundPane(collectionId: string): boolean {
    const pane = splitView.paneOfCollection(collectionId);
    return pane !== null && pane.id !== splitView.activePaneId;
  }

  /**
   * Working status of a row: the pane chat is authoritative when the thread
   * is open in any pane (its own live turn state); otherwise the active
   * pane's chat keeps the pre-split background-stash behavior.
   */
  function rowStatus(threadId: string): 'streaming' | 'working' | null {
    const pane = splitView.paneOfThread(threadId);
    if (pane !== null) return pane.chat.workingStatus(threadId);
    return chat.workingStatus(threadId);
  }

  /**
   * Compact count label for the row badge: the raw number, capped at "99+"
   * so the pill's width stays bounded. The full wording stays on the badge's
   * accessible label.
   */
  function countLabel(count: number): string {
    return count > 99 ? '99+' : String(count);
  }

  /** jsdom has no real focus events: focus and select on mount. */
  function autofocus(node: HTMLInputElement): void {
    node.focus();
    node.select();
  }

  /** The row the active pane shows carries the .active fill. */
  const active = $derived(
    threadKind ? row.id === activeThreadId() : row.id === activeCollectionId(),
  );

  /** A row open in a NON-active pane carries the .in-pane accent bar. */
  const inPane = $derived(
    threadKind ? isInBackgroundPane(row.id) : isCollectionInBackgroundPane(row.id),
  );

  /** Working status of the row; a collection row never carries one. */
  const status = $derived(threadKind ? rowStatus(row.id) : null);

  /** Sound anchor: the chat that owns the global playback channel. */
  const ownsPlayback = $derived(threadKind && playback.ownerChatId === row.id);
</script>

<div
  class="thread"
  class:active
  class:in-pane={inPane}
  class:working={status !== null}
  class:unread={threadKind && unread}
  class:has-count={threadKind && row.messageCount > 0}
  class:has-flags={ownsPlayback || status !== null || (threadKind && unread)}
>
  <button
    type="button"
    class="thread-open"
    onclick={() => onopen(row)}
    oncontextmenu={(event) => onmenu(row, event)}
    data-testid={threadKind ? 'thread-item' : 'collection-item'}
  >
    {#if editing}
      <input
        class="t-edit"
        data-testid={threadKind ? 'thread-rename-input' : 'collection-rename-input'}
        bind:value={editValue}
        use:autofocus
        onkeydown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            oncommitrename(row);
          } else if (event.key === 'Escape') {
            oncancelrename(row);
          }
        }}
        onblur={() => oncommitrename(row)}
      />
    {:else}
      <span class="t-title">{row.title}</span>
    {/if}
    <span class="t-meta">
      {#if threadKind}
        {#if row.lastModel}<span class="t-model">{row.lastModel}</span>{/if}
        {#if status !== null}<span class="t-work" data-testid="thread-working-status"
            >{status === 'streaming' ? 'streaming' : 'working'}</span
          >{/if}
      {:else}
        <span class="t-model" data-testid="collection-subtitle">collection</span>
      {/if}
    </span>
  </button>
  {#if threadKind && (ownsPlayback || row.messageCount > 0 || status !== null || unread)}
    <span class="t-flags">
      {#if ownsPlayback}
        <!-- Sound anchor (approved mockup): marks the chat that owns the
             global playback channel. Purely store-driven, it follows the
             channel on take-over and disappears on stop; dimmed while
             the channel is paused. -->
        <span
          class="t-sound"
          class:paused={!playback.playing}
          aria-hidden="true"
          title={playback.playing ? 'Playing audio' : 'Playback paused'}
          data-testid="thread-sound-anchor"
        >
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none">
            <path
              d="M1.5 4.5h1.8L6 2v8L3.3 7.5H1.5z"
              fill="currentColor"
            />
            <path
              d="M8 4a2.6 2.6 0 010 4M9.6 2.8a4.6 4.6 0 010 6.4"
              stroke="currentColor"
              stroke-width="1.1"
              stroke-linecap="round"
            />
          </svg>
        </span>
      {/if}
      {#if row.messageCount > 0}
        <span
          class="t-count"
          title="{row.messageCount} unread messages"
          aria-label="{row.messageCount} unread messages"
          data-testid="thread-count"
        >{countLabel(row.messageCount)}</span>
      {/if}
      {#if status !== null}
        <span
          class="t-working"
          aria-hidden="true"
          title={status === 'streaming' ? 'Turn in progress' : 'Working in background'}
          data-testid="thread-working-ring"
        ></span>
      {/if}
      {#if unread}
        <span
          class="t-unread"
          aria-hidden="true"
          title="Unread content"
          data-testid="thread-unread-dot"
        ></span>
      {/if}
    </span>
  {/if}
</div>

<style>
  .thread {
    display: flex;
    align-items: center;
    border-radius: var(--r-md);
    color: var(--text-secondary);
  }

  .thread:hover {
    background: var(--bg-panel);
    color: var(--text-primary);
  }

  .thread.active {
    background: var(--bg-elevated);
    color: var(--text-primary);
  }

  .thread-open {
    flex: 1;
    min-width: 0;
    text-align: left;
    padding: 8px 10px;
  }

  .thread.active .t-title {
    color: var(--accent-text);
  }

  .t-title {
    display: block;
    font-size: var(--fs-sm);
    font-weight: 500;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .t-edit {
    display: block;
    width: 100%;
    min-width: 0;
    padding: 1px 4px;
    border: 1px solid var(--accent);
    border-radius: var(--r-sm);
    background: var(--bg-elevated);
    color: var(--text-primary);
    font-size: var(--fs-sm);
    font-weight: 500;
  }

  .t-edit:focus {
    outline: none;
  }

  /* Row state markers (count pill / working / unread), per the approved
     ui-mockup: one flags row at the right edge, vertically centered. */
  .thread {
    position: relative;
  }

  .t-flags {
    position: absolute;
    top: 50%;
    right: 10px;
    transform: translateY(-50%);
    display: flex;
    align-items: center;
    gap: 5px;
    pointer-events: none;
  }

  .t-unread {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--accent);
    box-shadow: 0 0 6px var(--accent-shadow);
  }

  .thread.unread .t-title {
    color: var(--text-primary);
    font-weight: 600;
  }

  .t-working {
    width: 10px;
    height: 10px;
    border-radius: 50%;
    border: 2px solid var(--accent-dim);
    border-top-color: var(--accent);
    animation: t-spin 0.9s linear infinite;
  }

  @keyframes t-spin {
    to {
      transform: rotate(360deg);
    }
  }

  /* Reserve space so ellipsized titles never slide under the flags. */
  .thread.has-flags .t-title {
    padding-right: 24px;
  }

  /* The count badge lives in the flags row at the right edge; the widest
     combo (99+ pill + spinner + dot) reserves room so neither the title nor
     the meta line slides under the flags on a 268px sidebar. */
  .thread.has-count .t-title,
  .thread.has-count .t-meta {
    padding-right: 58px;
  }

  /* The meta lane shares the same reserve: the model ellipsizes before the
     row's flags instead of running under them. */
  .thread.has-flags .t-meta {
    padding-right: 24px;
  }

  /* The meta lane: model, then the working status. The lane shrinks as a
     whole (min-width 0) so a long model name ellipsizes instead of pushing
     the row wide. */
  .t-meta {
    display: flex;
    align-items: center;
    gap: 5px;
    min-width: 0;
    font-size: var(--fs-xs);
    color: var(--text-faint);
  }

  .t-model {
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }

  .t-count {
    flex: none;
    min-width: 20px;
    padding: 1px 5px;
    border-radius: var(--r-full);
    background: var(--accent-dim);
    border: 1px solid var(--accent-ring);
    color: var(--accent-text);
    font-size: 10px;
    font-weight: 600;
    line-height: 1.4;
    text-align: center;
    font-variant-numeric: tabular-nums;
    box-sizing: border-box;
  }

  .t-work {
    flex: none;
    color: var(--accent-text);
    font-weight: 500;
  }

  /* Sound anchor icon (global playback channel owner): sits at the front of
     the flags lane, dimmed while the channel is paused. */
  .t-sound {
    flex: none;
    display: flex;
    align-items: center;
    color: var(--accent);
  }

  .t-sound.paused {
    opacity: 0.45;
  }

  .t-work::before {
    content: '\00b7 ';
    color: var(--text-faint);
  }

  /* A thread open in a NON-active pane (plan task 3): a subtle left accent
     bar via an inset box shadow, so the row's layout never shifts. The
     active pane's row keeps the .active fill instead. */
  .thread.in-pane {
    box-shadow: inset 2px 0 0 var(--accent-dim);
  }
</style>
