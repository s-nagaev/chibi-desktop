<script lang="ts">
  /**
   * Thread sidebar (mockup `.sidebar`): list from the threads store, day
   * grouping, folder groups with their own context menu (create on the
   * background, rename and delete on a header), new chat, open, delete
   * (context menu + modal confirm) and rename (context menu + inline edit).
   * The stores own persistence CRUD; this component only calls them.
   *
   * The shell renders the header, the scroll container, the resize handle,
   * the split toast and the four context menus; the rows render through
   * ThreadSidebarRow, the folder groups through ThreadSidebarFolder, the
   * resize drag state lives in threadSidebarResize and the menu state
   * machines in threadSidebarMenus.
   */
  import { onMount } from 'svelte';

  import ConfirmDialog from '../../components/ConfirmDialog.svelte';
  import { partitionByFolder } from '../../stores/folderGroups';
  import { groupThreadsByAge } from '../../stores/groupThreads';
  import { collections } from '../../stores/collections.svelte';
  import { groups } from '../../stores/groups.svelte';
  import { threads } from '../../stores/threads.svelte';
  import type { ThreadMeta } from '../../transport/types';
  import type { ChatState } from './state.svelte';
  import { splitView } from './splitView.svelte';
  import StatusBar from './StatusBar.svelte';
  import ThreadSearchModal from './ThreadSearchModal.svelte';
  import ThreadSidebarFolder from './ThreadSidebarFolder.svelte';
  import { ThreadSidebarMenus, type CollectionTarget } from './threadSidebarMenus.svelte';
  import { createSidebarResize } from './threadSidebarResize.svelte';
  import ThreadSidebarRow from './ThreadSidebarRow.svelte';
  import type { SidebarRow } from './ThreadSidebarRow.svelte';

  let { chat }: { chat: ChatState } = $props();

  onMount(() => {
    // A failed mount-time refresh (transport not ready, etc.) must not become
    // an unhandled rejection in the webview; the sidebar shows the empty state.
    threads.refresh().catch(() => {});
    groups.refresh().catch(() => {});
    collections.refresh().catch(() => {});
  });

  /** The four sidebar context menus: their state, coordinates and handlers. */
  const menus = new ThreadSidebarMenus(() => chat);

  const threadRows = $derived<SidebarRow[]>(
    threads.list.map((thread) => ({ ...thread, kind: 'thread' as const })),
  );
  const collectionRows = $derived<SidebarRow[]>(
    collections.list.map((collection) => ({
      id: collection.id,
      title: collection.title,
      createdAt: collection.createdAt,
      updatedAt: collection.updatedAt,
      messageCount: collection.entryCount,
      lastModel: null,
      group: collection.group ?? null,
      kind: 'collection' as const,
    })),
  );

  /**
   * Folder groups (roadmap item 9) first, then the ungrouped rows through the
   * existing age grouping; every row lands in exactly one section. Collections
   * participate in the same grouping (they carry a group name from the shared
   * folder namespace), merged with the threads by last activity.
   */
  const sidebarRows = $derived<SidebarRow[]>(
    [...collectionRows, ...threadRows].sort((a, b) => b.updatedAt - a.updatedAt),
  );
  const partition = $derived(partitionByFolder<SidebarRow>(sidebarRows, groups.list));
  const ageGroups = $derived(groupThreadsByAge(partition.ungrouped));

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
    if (
      event.key !== '/' ||
      typing ||
      searchOpen ||
      pendingDelete !== null ||
      menus.pendingGroupDelete !== null ||
      menus.pendingCollectionDelete !== null
    )
      return;
    event.preventDefault();
    openSearch();
  }

  /**
   * Row callbacks: the row components report their clicks, right-clicks and
   * inline rename events back here, where the row's kind picks the thread or
   * the collection flow.
   */
  function rowEditing(row: SidebarRow): boolean {
    return row.kind === 'collection'
      ? menus.editingCollectionId === row.id
      : menus.editingId === row.id;
  }

  function rowOpen(row: SidebarRow): void {
    if (row.kind === 'collection') openCollection(row.id);
    else void open(row.id);
  }

  function rowMenu(row: SidebarRow, event: MouseEvent): void {
    if (row.kind === 'collection') menus.openCollectionMenu(row, event);
    else menus.openMenu(row, event);
  }

  function rowCommitRename(row: SidebarRow): void {
    if (row.kind === 'collection') void menus.commitCollectionRename(row.id);
    else void menus.commitRename(row.id);
  }

  function rowCancelRename(row: SidebarRow): void {
    if (row.kind === 'collection') menus.cancelCollectionRename();
    else menus.cancelRename();
  }

  async function open(id: string): Promise<void> {
    // The store routes the open through the active pane and dedupes: a
    // thread already shown in a pane is activated, never duplicated.
    await splitView.openInActivePane(id);
  }

  /** Non-modal split view feedback (no dialog): one toast, auto-dismissed. */
  let splitToast = $state<string | null>(null);
  let splitToastTimer: ReturnType<typeof setTimeout> | undefined;

  function showSplitToast(message: string): void {
    splitToast = message;
    if (splitToastTimer !== undefined) clearTimeout(splitToastTimer);
    splitToastTimer = setTimeout(() => (splitToast = null), 4000);
  }

  /**
   * Context menu entry: open the thread in a NEW pane right of the active
   * one. The store dedupes and enforces the pane cap; a failure is reported
   * through the toast instead of a dialog.
   */
  async function openInSplitView(thread: ThreadMeta): Promise<void> {
    menus.closeMenu();
    const result = await splitView.openInSplit(thread.id);
    if (!result.ok) {
      showSplitToast(
        result.reason === 'limit'
          ? 'Split view holds at most 3 chats. Close a pane first.'
          : 'Could not open this chat in split view.',
      );
    }
  }

  /**
   * Open one collection the way a chat opens: in the active pane (an active
   * chat or file pane is converted in place when no collection pane exists),
   * else in the nearest collection pane. The store dedupes by collection id;
   * a refused open reports through the existing split toast.
   */
  function openCollection(id: string): void {
    const result = splitView.openCollectionInActivePane(id);
    if (!result.ok) {
      showSplitToast(
        result.reason === 'limit'
          ? 'Split view holds at most 3 panes. Close a pane first.'
          : 'Could not open this collection in split view.',
      );
    }
  }

  /**
   * Context menu entry: open the collection in a NEW pane right of the active
   * one. The store dedupes and enforces the pane cap; a failure is reported
   * through the toast instead of a dialog.
   */
  function openCollectionInSplitView(collection: CollectionTarget): void {
    menus.closeCollectionMenu();
    const result = splitView.openCollection(collection.id);
    if (!result.ok) {
      showSplitToast(
        result.reason === 'limit'
          ? 'Split view holds at most 3 panes. Close a pane first.'
          : 'Could not open this collection in split view.',
      );
    }
  }

  // --- Delete confirmation (modal) -----------------------------------------

  let pendingDelete = $state<ThreadMeta | null>(null);

  function askDelete(thread: ThreadMeta): void {
    menus.closeMenu();
    pendingDelete = thread;
  }

  function cancelDelete(): void {
    pendingDelete = null;
  }

  async function remove(): Promise<void> {
    const id = pendingDelete?.id;
    pendingDelete = null;
    if (id === undefined) return;
    // A pane showing the thread closes first (a no-op for the last remaining
    // pane: the newThread() below replaces the deleted conversation there).
    const pane = splitView.paneOfThread(id);
    if (pane !== null) splitView.closePane(pane.id);
    try {
      await threads.delete(id);
    } catch {
      // Deletion failed (transport error, etc.); keep the row as-is.
      return;
    }
    if (chat.threadId === id) chat.newThread();
  }

  /** jsdom has no real focus events: focus and select on mount. */
  function autofocus(node: HTMLInputElement): void {
    node.focus();
    node.select();
  }

  // --- Resizable width -------------------------------------------------------

  /**
   * The sidebar's right edge is a drag handle; see threadSidebarResize for
   * the width state, the clamp and the drag handlers. The inline style of the
   * sidebar binds to the width, the handle starts the drag and the window
   * resize re-clamps it.
   */
  const resize = createSidebarResize();

  // --- Row state markers (working / unread, per the approved mockup) --------

  /**
   * Session-scoped last-seen message counts, keyed by thread id. The open
   * thread stays seen at its live message count; a row's first sighting in
   * the list is its baseline, so nothing is flagged unread on launch. Not
   * persisted: unread is a "new content since you looked" hint, a restart
   * resets it.
   */
  let lastSeen = $state<Record<string, number>>({});

  $effect(() => {
    for (const thread of threads.list) {
      if (thread.id === chat.threadId) {
        // The live message list is the truth for the open thread, fresher
        // than the sidebar projection (which lags until the next save).
        const live = chat.messages.length;
        if (lastSeen[thread.id] !== live) lastSeen[thread.id] = live;
      } else if (lastSeen[thread.id] === undefined) {
        lastSeen[thread.id] = thread.messageCount;
      }
    }
  });

  /** True when the row shows content the user has not seen yet. */
  function isUnread(thread: ThreadMeta): boolean {
    if (thread.id === chat.threadId) return false;
    const seen = lastSeen[thread.id];
    return seen !== undefined && thread.messageCount > seen;
  }
</script>

<svelte:window
  onresize={resize.reclamp}
  onpointerdown={(event) => {
    const target = event.target as Element | null;
    if (menus.menuFor !== null && !target?.closest('[data-thread-menu]')) {
      menus.closeMenu();
    }
    if (menus.bgMenuOpen && !target?.closest('[data-sidebar-menu]')) {
      menus.closeBackgroundMenu();
    }
    if (menus.groupMenuFor !== null && !target?.closest('[data-group-menu]')) {
      menus.closeGroupMenu();
    }
    if (menus.collectionMenuFor !== null && !target?.closest('[data-collection-menu]')) {
      menus.closeCollectionMenu();
    }
  }}
  onkeydown={(event) => {
    if (event.key === 'Escape' && menus.editingId === null && menus.editingCollectionId === null) {
      menus.closeMenu();
      menus.closeBackgroundMenu();
      menus.closeGroupMenu();
      menus.closeCollectionMenu();
    }
    handleShortcut(event);
  }}
/>

<aside class="sidebar" aria-label="Threads" style="width: {resize.width}px;">
  <div class="sidebar-header">
    <!-- The new chat starts in the ACTIVE chat pane, or in the nearest one
         when a file pane is active (plan task 3). -->
    <button
      type="button"
      class="new-chat"
      onclick={() => {
        if (!splitView.newThreadInActiveChat()) {
          showSplitToast('Split view holds at most 3 chats. Close a pane first.');
        }
      }}
      data-testid="new-chat"
    >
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
    <!-- Hide the sidebar (plan task 4): the store owns the flag and its
         persistence; the shell stops rendering this component when it is set. -->
    <button
      type="button"
      class="collapse-btn"
      title="Hide sidebar"
      aria-label="Hide sidebar"
      onclick={() => splitView.setSidebarCollapsed(true)}
      data-testid="sidebar-collapse"
    >
      <svg width="14" height="14" viewBox="0 0 14 14" fill="none"><path d="M2.5 2.5v9" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/><path d="M11.5 3.5 8 7l3.5 3.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>
    </button>
  </div>

  <nav class="thread-scroll" data-testid="thread-scroll" oncontextmenu={(event) => menus.openBackgroundMenu(event)}>
    {#snippet rowItem(row: SidebarRow)}
      <ThreadSidebarRow
        {chat}
        {row}
        editing={rowEditing(row)}
        unread={isUnread(row)}
        bind:editValue={menus.editValue}
        onopen={rowOpen}
        onmenu={rowMenu}
        oncommitrename={rowCommitRename}
        oncancelrename={rowCancelRename}
      />
    {/snippet}

    {#each partition.folders as folder (folder.name)}
      <ThreadSidebarFolder
        {folder}
        collapsed={!!collapsedFolders[folder.name]}
        renaming={menus.renamingGroup === folder.name}
        bind:renameValue={menus.groupRenameValue}
        ontoggle={() => toggleFolder(folder.name)}
        onmenu={(event) => menus.openGroupMenu(folder.name, event)}
        onrenamecommit={() => void menus.commitGroupRename(folder.name)}
        onrenamecancel={() => menus.cancelGroupRename()}
      >
        {#each folder.threads as row (row.id)}
          {@render rowItem(row)}
        {/each}
      </ThreadSidebarFolder>
    {/each}
    {#each ageGroups as group (group.key)}
      <div class="thread-group" id="thread-group-{group.key}">{group.label}</div>
      <div class="thread-group-items" role="group" aria-labelledby="thread-group-{group.key}">
        {#each group.threads as row (row.id)}
          {@render rowItem(row)}
        {/each}
      </div>
    {/each}
    {#if sidebarRows.length === 0 && !threads.loading}
      <p class="thread-empty">No saved threads yet.</p>
    {/if}
  </nav>

  <StatusBar />

  <div
    class="resize-handle"
    role="separator"
    aria-orientation="vertical"
    aria-label="Resize sidebar"
    data-testid="sidebar-resize-handle"
    onpointerdown={resize.startResize}
    oncontextmenu={(event) => event.preventDefault()}
  ></div>
</aside>

{#if menus.menuFor !== null}
  <div
    class="ctx-menu"
    role="menu"
    data-thread-menu=""
    data-testid="thread-context-menu"
    style="left: {menus.menuX}px; top: {menus.menuY}px;"
  >
    {#if menus.moveFor === null}
      <!-- Split view entry (plan task 3, owner follow-up): first item,
           accented, with a separator below it. -->
      <button
        type="button"
        class="ctx-item is-new"
        role="menuitem"
        onclick={() => menus.menuFor !== null && void openInSplitView(menus.menuFor)}
        data-testid="thread-split-action"
      >
        Open in split view
      </button>
      <div class="ctx-sep" role="separator"></div>
      <button
        type="button"
        class="ctx-item"
        role="menuitem"
        onclick={() => menus.menuFor !== null && menus.startRename(menus.menuFor)}
        data-testid="thread-rename-action"
      >
        Rename
      </button>
      <button
        type="button"
        class="ctx-item"
        role="menuitem"
        onclick={() => menus.menuFor !== null && menus.startMove(menus.menuFor)}
        data-testid="thread-move-action"
      >
        Move to group
      </button>
      <button
        type="button"
        class="ctx-item"
        role="menuitem"
        disabled={chat.forking}
        onclick={() => menus.menuFor !== null && menus.fork(menus.menuFor)}
        data-testid="thread-fork-action"
      >
        {chat.forking ? 'Forking…' : 'Fork'}
      </button>
      <button
        type="button"
        class="ctx-item"
        role="menuitem"
        onclick={() => menus.menuFor !== null && askDelete(menus.menuFor)}
        data-testid="thread-delete-action"
      >
        Delete thread
      </button>
    {:else}
      {#each partition.folders as folder (folder.name)}
        <button
          type="button"
          class="ctx-item"
          role="menuitem"
          onclick={() => void menus.commitGroup(folder.name)}
          data-testid="folder-option"
        >
          {folder.name}
        </button>
      {/each}
      {#if menus.enteringNewGroup}
        <input
          class="g-edit"
          placeholder="New group name"
          data-testid="new-group-input"
          bind:value={menus.newGroupValue}
          use:autofocus
          onkeydown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              menus.commitNewGroup();
            } else if (event.key === 'Escape') {
              menus.closeMenu();
            }
          }}
        />
      {:else}
        <button
          type="button"
          class="ctx-item"
          role="menuitem"
          onclick={() => (menus.enteringNewGroup = true)}
          data-testid="new-group-action"
        >
          New group…
        </button>
      {/if}
      <button
        type="button"
        class="ctx-item"
        role="menuitem"
        onclick={() => void menus.commitGroup(null)}
        data-testid="no-group-action"
      >
        No group
      </button>
    {/if}
  </div>
{/if}

{#if menus.bgMenuOpen}
  <div
    class="ctx-menu"
    role="menu"
    data-sidebar-menu=""
    data-testid="sidebar-context-menu"
    style="left: {menus.bgMenuX}px; top: {menus.bgMenuY}px;"
  >
    {#if menus.creatingGroup}
      <input
        class="g-edit"
        placeholder="New group name"
        data-testid="new-group-input"
        bind:value={menus.newGroupName}
        use:autofocus
        onkeydown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            void menus.commitNewGroupFromBackground();
          } else if (event.key === 'Escape') {
            menus.closeBackgroundMenu();
          }
        }}
      />
    {:else if menus.creatingCollection}
      <input
        class="g-edit"
        placeholder="New collection name"
        data-testid="new-collection-input"
        bind:value={menus.newCollectionName}
        use:autofocus
        onkeydown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            void menus.commitNewCollection();
          } else if (event.key === 'Escape') {
            menus.closeBackgroundMenu();
          }
        }}
      />
    {:else}
      <button
        type="button"
        class="ctx-item"
        role="menuitem"
        onclick={() => menus.startNewGroup()}
        data-testid="sidebar-new-group-action"
      >
        New group
      </button>
      <button
        type="button"
        class="ctx-item"
        role="menuitem"
        onclick={() => menus.startNewCollection()}
        data-testid="sidebar-new-collection-action"
      >
        New collection
      </button>
    {/if}
  </div>
{/if}

{#if menus.groupMenuFor !== null}
  <div
    class="ctx-menu"
    role="menu"
    data-group-menu=""
    data-testid="group-context-menu"
    style="left: {menus.groupMenuX}px; top: {menus.groupMenuY}px;"
  >
    <button
      type="button"
      class="ctx-item"
      role="menuitem"
      onclick={() => menus.groupMenuFor !== null && menus.startGroupRename(menus.groupMenuFor)}
      data-testid="group-rename-action"
    >
      Rename
    </button>
    <button
      type="button"
      class="ctx-item"
      role="menuitem"
      onclick={() => menus.groupMenuFor !== null && menus.askGroupDelete(menus.groupMenuFor)}
      data-testid="group-delete-action"
    >
      Delete
    </button>
  </div>
{/if}

{#if menus.collectionMenuFor !== null}
  <div
    class="ctx-menu"
    role="menu"
    data-collection-menu=""
    data-testid="collection-context-menu"
    style="left: {menus.collectionMenuX}px; top: {menus.collectionMenuY}px;"
  >
    {#if menus.collectionMoveFor === null}
      <button
        type="button"
        class="ctx-item is-new"
        role="menuitem"
        onclick={() => menus.collectionMenuFor !== null && openCollectionInSplitView(menus.collectionMenuFor)}
        data-testid="collection-split-action"
      >
        Open in split view
      </button>
      <div class="ctx-sep" role="separator"></div>
      <button
        type="button"
        class="ctx-item"
        role="menuitem"
        onclick={() => menus.collectionMenuFor !== null && menus.startCollectionRename(menus.collectionMenuFor)}
        data-testid="collection-rename-action"
      >
        Rename
      </button>
      <button
        type="button"
        class="ctx-item"
        role="menuitem"
        onclick={() => menus.collectionMenuFor !== null && menus.startCollectionMove(menus.collectionMenuFor)}
        data-testid="collection-move-action"
      >
        Move to group
      </button>
      <button
        type="button"
        class="ctx-item"
        role="menuitem"
        onclick={() => menus.collectionMenuFor !== null && menus.askCollectionDelete(menus.collectionMenuFor)}
        data-testid="collection-delete-action"
      >
        Delete collection
      </button>
    {:else}
      {#each partition.folders as folder (folder.name)}
        <button
          type="button"
          class="ctx-item"
          role="menuitem"
          onclick={() => void menus.commitCollectionGroup(folder.name)}
          data-testid="folder-option"
        >
          {folder.name}
        </button>
      {/each}
      {#if menus.enteringNewGroup}
        <input
          class="g-edit"
          placeholder="New group name"
          data-testid="new-group-input"
          bind:value={menus.newGroupValue}
          use:autofocus
          onkeydown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              menus.commitNewCollectionGroup();
            } else if (event.key === 'Escape') {
              menus.closeCollectionMenu();
            }
          }}
        />
      {:else}
        <button
          type="button"
          class="ctx-item"
          role="menuitem"
          onclick={() => (menus.enteringNewGroup = true)}
          data-testid="new-group-action"
        >
          New group…
        </button>
      {/if}
      <button
        type="button"
        class="ctx-item"
        role="menuitem"
        onclick={() => void menus.commitCollectionGroup(null)}
        data-testid="no-group-action"
      >
        No group
      </button>
    {/if}
  </div>
{/if}

{#if menus.pendingGroupDelete !== null}
  <ConfirmDialog
    title="Delete group"
    onconfirm={() => void menus.removeGroup()}
    oncancel={() => menus.cancelGroupDelete()}
  >
    <p class="del-text">
      Delete group
      <span class="del-title" title={menus.pendingGroupDelete}>"{menus.pendingGroupDelete}"</span>?
    </p>
    <p>
      The chats in this group are not deleted: they stay in your sidebar and simply become
      ungrouped.
    </p>
  </ConfirmDialog>
{/if}

{#if menus.pendingCollectionDelete !== null}
  <ConfirmDialog
    title="Delete collection"
    onconfirm={() => void menus.removeCollection()}
    oncancel={() => menus.cancelCollectionDelete()}
  >
    <p class="del-text">
      Delete collection
      <span class="del-title" title={menus.pendingCollectionDelete.title}
        >"{menus.pendingCollectionDelete.title}"</span
      >?
    </p>
    <p>This action cannot be undone.</p>
  </ConfirmDialog>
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

{#if splitToast !== null}
  <!-- Non-modal split view feedback (plan task 3): auto-dismisses, never a
       ConfirmDialog. -->
  <div class="split-toast" role="status" data-testid="split-toast">{splitToast}</div>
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
    position: relative;
    background: var(--bg-sidebar);
    border-right: 1px solid var(--border);
    min-height: 0;
  }

  /* Drag handle on the right edge: centered on the border, slightly proud of
     the sidebar so the col-resize cursor appears before the chat pane. */
  .resize-handle {
    position: absolute;
    top: 0;
    right: -3px;
    width: 6px;
    height: 100%;
    cursor: col-resize;
    touch-action: none;
    z-index: 20;
  }

  /* While dragging: no text selection racing the pointer, and the col-resize
     cursor everywhere so it cannot flicker off the 6px handle. */
  :global(body.sidebar-resizing) {
    cursor: col-resize;
    user-select: none;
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

  /* Icon buttons of the header row (search, hide sidebar):
     identical size and hover treatment, so the row's layout never shifts. */
  .search-btn,
  .collapse-btn {
    flex: none;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 0 12px;
    border: 1px dashed var(--border-strong);
    border-radius: var(--r-md);
    color: var(--text-secondary);
  }

  .search-btn:hover,
  .collapse-btn:hover {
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

  /* "Open in split view" (plan task 3): accented entry, set off from the
     older items by a separator. */
  .ctx-item.is-new {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    white-space: nowrap;
    color: var(--accent-text);
    background: var(--accent-dim);
  }

  .ctx-item.is-new:hover {
    background: var(--accent-ring);
    color: var(--accent-text);
  }

  .ctx-sep {
    height: 1px;
    margin: 4px 2px;
    background: var(--border);
  }

  /* Non-modal toast for split view limits and load failures. */
  .split-toast {
    position: fixed;
    left: 50%;
    bottom: 24px;
    transform: translateX(-50%);
    z-index: 80;
    padding: 8px 14px;
    border: 1px solid var(--border-strong);
    border-radius: var(--r-md);
    background: var(--bg-elevated);
    color: var(--text-primary);
    font-size: var(--fs-sm);
    box-shadow: 0 8px 24px rgb(0 0 0 / 35%);
  }

  .thread-empty {
    padding: var(--sp-3) var(--sp-2);
    font-size: var(--fs-xs);
    color: var(--text-faint);
  }
</style>
