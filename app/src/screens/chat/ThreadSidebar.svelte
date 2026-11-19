<script lang="ts">
  /**
   * Thread sidebar (mockup `.sidebar`): list from the threads store, day
   * grouping, new chat, open, delete (modal confirm) and rename (context
   * menu + inline edit). The store owns persistence CRUD; this component
   * only calls it.
   */
  import { onMount } from 'svelte';

  import ConfirmDialog from '../../components/ConfirmDialog.svelte';
  import { partitionByFolder } from '../../stores/folderGroups';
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

  /**
   * Folder groups (roadmap item 9) first, then the ungrouped threads through
   * the existing age grouping; every thread lands in exactly one section.
   */
  const partition = $derived(partitionByFolder(threads.list));
  const groups = $derived(groupThreadsByAge(partition.ungrouped));

  /**
   * Collapsed folder headers, per session only (never persisted): a fresh
   * launch re-expands every group.
   */
  let collapsedFolders = $state<Record<string, boolean>>({});

  function toggleFolder(name: string): void {
    collapsedFolders[name] = !collapsedFolders[name];
  }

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
    moveFor = null;
    enteringNewGroup = false;
    newGroupValue = '';
    menuX = event.clientX;
    menuY = event.clientY;
  }

  function closeMenu(): void {
    menuFor = null;
    moveFor = null;
    enteringNewGroup = false;
    newGroupValue = '';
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

  // --- Move to group (roadmap item 9) ---------------------------------------

  /** The thread the move flow targets; non-null switches the menu content. */
  let moveFor = $state<ThreadMeta | null>(null);
  let enteringNewGroup = $state(false);
  let newGroupValue = $state('');

  function startMove(thread: ThreadMeta): void {
    moveFor = thread;
    enteringNewGroup = false;
    newGroupValue = '';
  }

  function commitNewGroup(): void {
    const name = newGroupValue.trim();
    if (name === '') return;
    void commitGroup(name);
  }

  /**
   * Assign (or clear with `null`) the folder group. The open thread goes
   * through the chat state (its snapshot is authoritative and refreshed on
   * every turn); every other row through a load-mutate-save round trip.
   */
  async function commitGroup(name: string | null): Promise<void> {
    const thread = moveFor;
    moveFor = null;
    enteringNewGroup = false;
    newGroupValue = '';
    if (thread === null) return;
    if (thread.id === chat.threadId) {
      await chat.moveToGroup(name);
      return;
    }
    try {
      await threads.setGroup(thread.id, name);
    } catch {
      // Transport failure keeps the previous placement.
    }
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
      closeMenu();
    }
  }}
  onkeydown={(event) => {
    if (event.key === 'Escape' && editingId === null) closeMenu();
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
    {#snippet threadRow(thread: ThreadMeta)}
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
    {/snippet}

    {#each partition.folders as folder (folder.name)}
      <button
        type="button"
        class="thread-group folder-header"
        onclick={() => toggleFolder(folder.name)}
        aria-expanded={!collapsedFolders[folder.name]}
        data-testid="folder-header"
      >
        <svg
          class="chev"
          class:collapsed={collapsedFolders[folder.name]}
          width="8"
          height="8"
          viewBox="0 0 8 8"
          fill="none"
          aria-hidden="true"
        ><path d="M2 1l4 3-4 3" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>
        <span class="folder-name">{folder.name}</span>
        <span class="folder-count">{folder.threads.length}</span>
      </button>
      {#if !collapsedFolders[folder.name]}
        <div class="thread-group-items" role="group" aria-label="{folder.name} group">
          {#each folder.threads as thread (thread.id)}
            {@render threadRow(thread)}
          {/each}
        </div>
      {/if}
    {/each}
    {#each groups as group (group.key)}
      <div class="thread-group" id="thread-group-{group.key}">{group.label}</div>
      <div class="thread-group-items" role="group" aria-labelledby="thread-group-{group.key}">
        {#each group.threads as thread (thread.id)}
          {@render threadRow(thread)}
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
    {#if moveFor === null}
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
        onclick={() => menuFor !== null && startMove(menuFor)}
        data-testid="thread-move-action"
      >
        Move to group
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
    {:else}
      {#each partition.folders as folder (folder.name)}
        <button
          type="button"
          class="ctx-item"
          role="menuitem"
          onclick={() => void commitGroup(folder.name)}
          data-testid="folder-option"
        >
          {folder.name}
        </button>
      {/each}
      {#if enteringNewGroup}
        <input
          class="g-edit"
          placeholder="New group name"
          data-testid="new-group-input"
          bind:value={newGroupValue}
          use:autofocus
          onkeydown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              commitNewGroup();
            } else if (event.key === 'Escape') {
              closeMenu();
            }
          }}
        />
      {:else}
        <button
          type="button"
          class="ctx-item"
          role="menuitem"
          onclick={() => (enteringNewGroup = true)}
          data-testid="new-group-action"
        >
          New group…
        </button>
      {/if}
      <button
        type="button"
        class="ctx-item"
        role="menuitem"
        onclick={() => void commitGroup(null)}
        data-testid="no-group-action"
      >
        No group
      </button>
    {/if}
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
    /* Owner review: the buttons hugged the top edge; the top inset now equals
       the left inset. */
    margin: var(--sp-3);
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

  /* Collapsible folder header (roadmap item 9): same look as the age labels,
     plus the chevron and thread count. */
  .folder-header {
    display: flex;
    align-items: center;
    gap: 6px;
    width: 100%;
    border: none;
    background: none;
    text-align: left;
    cursor: pointer;
  }

  .folder-header .chev {
    flex: none;
    transform: rotate(90deg);
    transition: transform 120ms ease;
  }

  .folder-header .chev.collapsed {
    transform: rotate(0deg);
  }

  .folder-name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .folder-count {
    flex: none;
    margin-left: auto;
    font-weight: 400;
    letter-spacing: 0;
    text-transform: none;
  }

  .g-edit {
    display: block;
    width: 100%;
    margin: 2px 0;
    padding: 4px 8px;
    border: 1px solid var(--accent);
    border-radius: var(--r-sm);
    background: var(--bg-panel);
    color: var(--text-primary);
    font-size: var(--fs-sm);
  }

  .g-edit:focus {
    outline: none;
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
