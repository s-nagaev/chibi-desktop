<script lang="ts">
  /**
   * Thread sidebar (mockup `.sidebar`): list from the threads store, day
   * grouping, new chat, open, delete (modal confirm) and rename (context
   * menu + inline edit). The store owns persistence CRUD; this component
   * only calls it.
   */
  import { onMount } from 'svelte';

  import ConfirmDialog from '../../components/ConfirmDialog.svelte';
  import { groupThreadsByAge } from '../../stores/groupThreads';
  import { threads } from '../../stores/threads.svelte';
  import type { ThreadMeta } from '../../transport/types';
  import type { ChatState } from './state.svelte';
  import StatusBar from './StatusBar.svelte';
  import ThreadSearchModal from './ThreadSearchModal.svelte';

  let { chat }: { chat: ChatState } = $props();

  onMount(() => {
    // A failed mount-time refresh (transport not ready, etc.) must not become
    // an unhandled rejection in the webview; the sidebar shows the empty state.
    threads.refresh().catch(() => {});
  });

  /** Pure grouping lives in `stores/groupThreads.ts`; re-derives when the store list changes. */
  const groups = $derived(groupThreadsByAge(threads.list));

  // --- Thread search (roadmap item 2) --------------------------------------

  let searchOpen = $state(false);

  function openSearch(): void {
    searchOpen = true;
  }

  function closeSearch(): void {
    searchOpen = false;
  }

  /** `/` opens the search modal anywhere, except while typing in a field. */
  function handleShortcut(event: KeyboardEvent): void {
    const target = event.target as HTMLElement | null;
    const typing =
      target !== null &&
      (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable);
    if (event.key !== '/' || typing || searchOpen || pendingDelete !== null) return;
    event.preventDefault();
    openSearch();
  }


  async function open(id: string): Promise<void> {
    await chat.openThread(id);
  }

  // --- Delete confirmation (modal) -----------------------------------------

  let pendingDelete = $state<ThreadMeta | null>(null);

  function askDelete(thread: ThreadMeta): void {
    closeMenu();
    pendingDelete = thread;
  }

  function cancelDelete(): void {
    pendingDelete = null;
  }

  async function remove(): Promise<void> {
    const id = pendingDelete?.id;
    pendingDelete = null;
    if (id === undefined) return;
    try {
      await threads.delete(id);
    } catch {
      // Deletion failed (transport error, etc.); keep the row as-is.
      return;
    }
    if (chat.threadId === id) chat.newThread();
  }

  // --- Context menu + inline rename ---------------------------------------

  let menuFor = $state<ThreadMeta | null>(null);
  let menuX = $state(0);
  let menuY = $state(0);
  let editingId = $state<string | null>(null);
  let editValue = $state('');

  function openMenu(thread: ThreadMeta, event: MouseEvent): void {
    menuFor = thread;
    menuX = event.clientX;
    menuY = event.clientY;
  }

  function closeMenu(): void {
    menuFor = null;
  }

  function startRename(thread: ThreadMeta): void {
    closeMenu();
    editingId = thread.id;
    editValue = effectiveTitle(thread);
  }

  /** Fork this thread's context into a new thread (roadmap item 5). */
  function fork(thread: ThreadMeta): void {
    closeMenu();
    void chat.fork(thread.id);
  }

  function cancelRename(): void {
    editingId = null;
  }

  /**
   * The visible title of a row: the open thread follows the chat state
   * (override-aware), every other row the store entry.
   */
  function effectiveTitle(thread: ThreadMeta): string {
    return thread.id === chat.threadId ? chat.title : thread.title;
  }

  async function commitRename(id: string): Promise<void> {
    // Enter already committed (the input unmounted): the trailing blur of the
    // removal must be a no-op.
    if (editingId !== id) return;
    editingId = null;
    const thread = threads.list.find((t) => t.id === id);
    const title = editValue.trim();
    if (!thread || title === '' || title === effectiveTitle(thread)) return;
    if (id === chat.threadId) {
      await chat.rename(title);
      return;
    }
    try {
      const stored = await threads.load(id);
      await threads.save({ ...stored, title });
    } catch {
      // Transport failure keeps the previous title; nothing to undo locally.
    }
  }

  /** jsdom has no real focus events: focus and select on mount. */
  function autofocus(node: HTMLInputElement): void {
    node.focus();
    node.select();
  }

  function meta(thread: ThreadMeta): string {
    const model = thread.lastModel ? ` \u00b7 ${thread.lastModel}` : '';
    return `${thread.messageCount} messages${model}`;
  }
</script>

<svelte:window
  onpointerdown={(event) => {
    const target = event.target as Element | null;
    if (menuFor !== null && !target?.closest('[data-thread-menu]')) {
      menuFor = null;
    }
  }}
  onkeydown={(event) => {
    if (event.key === 'Escape' && editingId === null) menuFor = null;
    handleShortcut(event);
  }}
/>

<aside class="sidebar" aria-label="Threads">
  <div class="sidebar-header">
    <button type="button" class="new-chat" onclick={() => chat.newThread()} data-testid="new-chat">
      <svg width="14" height="14" viewBox="0 0 14 14" fill="none"><path d="M7 2v10M2 7h10" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>
      New chat
    </button>
    <button
      type="button"
      class="search-btn"
      title="Search threads"
      aria-label="Search threads"
      onclick={openSearch}
      data-testid="search-threads"
    >
      <svg width="14" height="14" viewBox="0 0 14 14" fill="none"><circle cx="6" cy="6" r="4" stroke="currentColor" stroke-width="1.6"/><path d="M9.2 9.2 12 12" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>
    </button>
  </div>

  <nav class="thread-scroll">
    {#each groups as group (group.key)}
      <div class="thread-group" id="thread-group-{group.key}">{group.label}</div>
      <div class="thread-group-items" role="group" aria-labelledby="thread-group-{group.key}">
        {#each group.threads as thread (thread.id)}
          <div class="thread" class:active={thread.id === chat.threadId}>
            <button
              type="button"
              class="thread-open"
              onclick={() => open(thread.id)}
              oncontextmenu={(event) => openMenu(thread, event)}
              data-testid="thread-item"
            >
              {#if editingId === thread.id}
                <input
                  class="t-edit"
                  data-testid="thread-rename-input"
                  bind:value={editValue}
                  use:autofocus
                  onkeydown={(event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault();
                      void commitRename(thread.id);
                    } else if (event.key === 'Escape') {
                      cancelRename();
                    }
                  }}
                  onblur={() => void commitRename(thread.id)}
                />
              {:else}
                <span class="t-title">{effectiveTitle(thread)}</span>
              {/if}
              <span class="t-meta">{meta(thread)}</span>
            </button>
            <button
              type="button"
              class="thread-delete"
              title="Delete thread"
              aria-label="Delete thread {thread.title}"
              onclick={() => askDelete(thread)}
              data-testid="thread-delete"
            >
              <svg width="11" height="11" viewBox="0 0 11 11" fill="none"><path d="M2 2l7 7M9 2l-7 7" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>
            </button>
          </div>
        {/each}
      </div>
    {/each}
    {#if threads.list.length === 0 && !threads.loading}
      <p class="thread-empty">No saved threads yet.</p>
    {/if}
  </nav>

  <StatusBar />
</aside>

{#if menuFor !== null}
  <div
    class="ctx-menu"
    role="menu"
    data-thread-menu=""
    data-testid="thread-context-menu"
    style="left: {menuX}px; top: {menuY}px;"
  >
    <button
      type="button"
      class="ctx-item"
      role="menuitem"
      onclick={() => menuFor !== null && startRename(menuFor)}
      data-testid="thread-rename-action"
    >
      Rename
    </button>
    <button
      type="button"
      class="ctx-item"
      role="menuitem"
      disabled={chat.forking}
      onclick={() => menuFor !== null && fork(menuFor)}
      data-testid="thread-fork-action"
    >
      {chat.forking ? 'Forking…' : 'Fork'}
    </button>
  </div>
{/if}

{#if pendingDelete !== null}
  <ConfirmDialog title="Delete thread" onconfirm={() => void remove()} oncancel={cancelDelete}>
    <p class="del-text">
      Delete thread
      <span class="del-title" title={pendingDelete.title}>"{pendingDelete.title}"</span>?
    </p>
    <p>This action cannot be undone.</p>
  </ConfirmDialog>
{/if}

{#if searchOpen}
  <ThreadSearchModal {chat} onclose={closeSearch} />
{/if}

<style>
  .sidebar {
    width: var(--sidebar-w);
    flex: none;
    display: flex;
    flex-direction: column;
    background: var(--bg-sidebar);
    border-right: 1px solid var(--border);
    min-height: 0;
  }

  .sidebar-header {
    display: flex;
    align-items: stretch;
    gap: var(--sp-2);
    margin: 0 var(--sp-3) var(--sp-3);
  }

  .new-chat {
    display: flex;
    flex: 1;
    align-items: center;
    justify-content: center;
    gap: var(--sp-2);
    padding: 9px 12px;
    border: 1px dashed var(--border-strong);
    border-radius: var(--r-md);
    color: var(--text-secondary);
    font-size: var(--fs-sm);
    font-weight: 500;
  }

  .new-chat:hover {
    border-color: var(--accent);
    color: var(--accent-text);
    background: var(--accent-dim);
  }

  .search-btn {
    flex: none;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 0 12px;
    border: 1px dashed var(--border-strong);
    border-radius: var(--r-md);
    color: var(--text-secondary);
  }

  .search-btn:hover {
    border-color: var(--accent);
    color: var(--accent-text);
    background: var(--accent-dim);
  }

  .thread-scroll {
    flex: 1;
    overflow-y: auto;
    padding: 0 var(--sp-3);
    min-height: 0;
    overscroll-behavior: contain;
  }

  .thread-group {
    font-size: var(--fs-xs);
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.09em;
    color: var(--text-faint);
    padding: var(--sp-3) var(--sp-2) var(--sp-1);
  }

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

  .thread-delete {
    flex: none;
    padding: 6px;
    border-radius: var(--r-sm);
    color: var(--text-faint);
    line-height: 0;
    visibility: hidden;
  }

  .thread:hover .thread-delete,
  .thread.active .thread-delete {
    visibility: visible;
  }

  .thread-delete:hover {
    color: var(--danger);
    background: var(--danger-bg);
  }

  .del-text {
    color: var(--text-primary);
  }

  .del-title {
    display: inline-block;
    max-width: 260px;
    vertical-align: bottom;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-weight: 500;
  }

  .ctx-menu {
    position: fixed;
    z-index: 60;
    min-width: 120px;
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

  .thread-empty {
    padding: var(--sp-3) var(--sp-2);
    font-size: var(--fs-xs);
    color: var(--text-faint);
  }
</style>
