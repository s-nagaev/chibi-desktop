<script lang="ts">
  /**
   * Thread sidebar (mockup `.sidebar`): list from the threads store, day
   * grouping, folder groups with their own context menu (create on the
   * background, rename and delete on a header), new chat, open, delete
   * (context menu + modal confirm) and rename (context menu + inline edit).
   * The stores own persistence CRUD; this component only calls them.
   */
  import { onMount } from 'svelte';

  import ConfirmDialog from '../../components/ConfirmDialog.svelte';
  import { partitionByFolder } from '../../stores/folderGroups';
  import { groupThreadsByAge } from '../../stores/groupThreads';
  import { collections } from '../../stores/collections.svelte';
  import { groups } from '../../stores/groups.svelte';
  import { playback } from '../../stores/playback.svelte';
  import { threads } from '../../stores/threads.svelte';
  import { transport } from '../../transport';
  import type { CollectionMeta, ThreadMeta } from '../../transport/types';
  import { openFiles } from './fileOpen';
  import {
    clampSidebarWidth,
    loadSidebarWidth,
    saveSidebarWidth,
    SIDEBAR_WIDTH_DEFAULT,
  } from './sidebarWidth';
  import type { ChatState } from './state.svelte';
  import { splitView } from './splitView.svelte';
  import StatusBar from './StatusBar.svelte';
  import ThreadSearchModal from './ThreadSearchModal.svelte';

  let { chat }: { chat: ChatState } = $props();

  onMount(() => {
    // A failed mount-time refresh (transport not ready, etc.) must not become
    // an unhandled rejection in the webview; the sidebar shows the empty state.
    threads.refresh().catch(() => {});
    groups.refresh().catch(() => {});
    collections.refresh().catch(() => {});
  });

  /**
   * One sidebar row: a chat thread or a collection. Collections share the
   * thread projection shape (so one grouping pass covers both) plus a `kind`
   * discriminator that drives the row rendering and the context menu.
   */
  type SidebarRow = ThreadMeta & { kind: 'thread' | 'collection' };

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
      pendingGroupDelete !== null ||
      pendingCollectionDelete !== null
    )
      return;
    event.preventDefault();
    openSearch();
  }


  async function open(id: string): Promise<void> {
    // The store routes the open through the active pane and dedupes: a
    // thread already shown in a pane is activated, never duplicated.
    await splitView.openInActivePane(id);
  }

  /** The collection shown by the active pane, or null when it is not a collection pane. */
  function activeCollectionId(): string | null {
    const pane = splitView.activePane;
    return pane !== null && pane.kind === 'collection' ? pane.collectionId : null;
  }

  /** True when the collection is open in a pane other than the active one. */
  function isCollectionInBackgroundPane(collectionId: string): boolean {
    const pane = splitView.paneOfCollection(collectionId);
    return pane !== null && pane.id !== splitView.activePaneId;
  }

  // --- Split view rewiring (plan task 3) ------------------------------------

  /** The thread the ACTIVE pane shows, or null while the shell is restoring. */
  function activeThreadId(): string | null {
    return splitView.activeChatPane()?.chat.threadId ?? null;
  }

  /** True when the thread is open in a pane other than the active one. */
  function isInBackgroundPane(threadId: string): boolean {
    const pane = splitView.paneOfThread(threadId);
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
    closeMenu();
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
   * Header entry point: pick files with the native picker and open every
   * answer as a file pane. A cancel answers an empty list and does nothing;
   * a refused invocation reports through the toast, never a dialog.
   */
  async function openFileFromPicker(): Promise<void> {
    let paths: string[];
    try {
      paths = await transport.invoke('pick_view_files', { title: 'Open file' });
    } catch {
      showSplitToast('Could not open the file picker.');
      return;
    }
    if (paths.length === 0) return;
    const out = openFiles(paths);
    if (out.limitSkipped > 0) {
      showSplitToast('Split view holds at most 3 panes. Close a pane first.');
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
    closeCollectionMenu();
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
    closeBackgroundMenu();
    closeGroupMenu();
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
    // The fork opens inside the pane that shows the source thread (plan
    // risk R2); a thread open in no pane forks through the active pane's
    // chat, the same live path the pre-split screen used.
    const pane = splitView.paneOfThread(thread.id);
    const target = pane !== null ? pane.chat : chat;
    void target.fork(thread.id);
  }

  function cancelRename(): void {
    editingId = null;
  }

  /**
   * The visible title of a row: every row, open or not, reads the sidebar
   * list, the single source the rename events patch. The chat state's title
   * copy stays persistence-only, so a stale override can never show here.
   */
  function effectiveTitle(thread: ThreadMeta): string {
    return thread.title;
  }

  async function commitRename(id: string): Promise<void> {
    // Enter already committed (the input unmounted): the trailing blur of the
    // removal must be a no-op.
    if (editingId !== id) return;
    editingId = null;
    const thread = threads.list.find((t) => t.id === id);
    const title = editValue.trim();
    if (!thread || title === '' || title === effectiveTitle(thread)) return;
    // A thread open in any pane renames through THAT pane's live ChatState
    // (plan risk R2): the threads-store snapshot copy must never be mutated
    // behind an open pane. Only a thread open in no pane keeps the
    // background load-mutate-save path.
    const pane = splitView.paneOfThread(id);
    if (pane !== null) {
      await pane.chat.rename(title);
      return;
    }
    if (id === chat.threadId) {
      await chat.rename(title);
      return;
    }
    try {
      const stored = await threads.load(id);
      await threads.save({ ...stored, title });
    } catch {
      // Transport failure keeps the previous title; nothing to undo locally.
      return;
    }
    // The backend stores its own name (the first request of a session echoes
    // it back): a background rename must converge it too, best-effort.
    void threads.persistBackendRename(id, title);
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
    // A thread open in any pane moves through THAT pane's live ChatState
    // (plan risk R2); background threads keep the threads-store round trip.
    const pane = splitView.paneOfThread(thread.id);
    if (pane !== null) {
      await pane.chat.moveToGroup(name);
      return;
    }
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

  /**
   * Compact count label for the row badge: the raw number, capped at "99+"
   * so the pill's width stays bounded. The full wording stays on the badge's
   * accessible label.
   */
  function countLabel(count: number): string {
    return count > 99 ? '99+' : String(count);
  }

  // --- Resizable width -------------------------------------------------------

  /**
   * The sidebar's right edge is a drag handle. The width starts at the
   * persisted value (or the `--sidebar-w` default), stays inside
   * [SIDEBAR_WIDTH_MIN, window / 3] and the clamp is recomputed on every
   * window resize, so an already-dragged width can never outgrow the window.
   */
  let sidebarWidth = $state(loadSidebarWidth(window.innerWidth) ?? SIDEBAR_WIDTH_DEFAULT);
  let dragging = $state(false);
  let dragStartX = 0;
  let dragStartWidth = 0;

  function startResize(event: PointerEvent): void {
    if (event.button !== 0) return;
    event.preventDefault();
    dragging = true;
    dragStartX = event.clientX;
    dragStartWidth = sidebarWidth;
    document.body.classList.add('sidebar-resizing');
  }

  $effect(() => {
    if (!dragging) return;
    const move = (event: PointerEvent): void => {
      sidebarWidth = clampSidebarWidth(dragStartWidth + (event.clientX - dragStartX), window.innerWidth);
    };
    const stop = (): void => {
      dragging = false;
      document.body.classList.remove('sidebar-resizing');
      saveSidebarWidth(sidebarWidth);
    };
    document.addEventListener('pointermove', move);
    document.addEventListener('pointerup', stop);
    return () => {
      document.removeEventListener('pointermove', move);
      document.removeEventListener('pointerup', stop);
    };
  });

  /** A shrunken window must never leave a wider sidebar behind. */
  function reclamp(): void {
    sidebarWidth = clampSidebarWidth(sidebarWidth, window.innerWidth);
  }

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

  // --- Group management (roadmap item 9 follow-up) --------------------------

  /** The thread-list background menu ("New group"), at its own coordinates. */
  let bgMenuOpen = $state(false);
  let bgMenuX = $state(0);
  let bgMenuY = $state(0);
  /** The background menu is showing its inline name entry. */
  let creatingGroup = $state(false);
  let newGroupName = $state('');

  /** The group whose header menu (Rename / Delete) is open. */
  let groupMenuFor = $state<string | null>(null);
  let groupMenuX = $state(0);
  let groupMenuY = $state(0);
  /** The group being renamed inline in its header row. */
  let renamingGroup = $state<string | null>(null);
  let groupRenameValue = $state('');
  /** The group whose delete confirmation modal is open. */
  let pendingGroupDelete = $state<string | null>(null);

  /**
   * Right-click on the thread-list background opens the "New group" menu. A
   * right-click on a thread row or on a group header belongs to that target:
   * those elements carry their own handler and this guard leaves their event
   * alone, so the three targets never overlap.
   */
  function openBackgroundMenu(event: MouseEvent): void {
    const target = event.target as Element | null;
    if (target?.closest('.thread') || target?.closest('[data-testid="folder-header"]')) return;
    event.preventDefault();
    closeMenu();
    closeGroupMenu();
    bgMenuOpen = true;
    creatingGroup = false;
    newGroupName = '';
    creatingCollection = false;
    newCollectionName = '';
    bgMenuX = event.clientX;
    bgMenuY = event.clientY;
  }

  function closeBackgroundMenu(): void {
    bgMenuOpen = false;
    creatingGroup = false;
    newGroupName = '';
    creatingCollection = false;
    newCollectionName = '';
  }

  /** The "New group" item switches the menu into its inline name entry. */
  function startNewGroup(): void {
    creatingGroup = true;
    newGroupName = '';
  }

  /**
   * Commit the background "New group" entry. A blank name is dropped. A name
   * that already exists (case-insensitive, after trimming) is not duplicated:
   * the persisted list is deduplicated, so the entry simply closes and the
   * existing group stays as it is.
   */
  async function commitNewGroupFromBackground(): Promise<void> {
    const name = newGroupName.trim();
    closeBackgroundMenu();
    if (name === '') return;
    try {
      await groups.create(name);
    } catch {
      // A transport failure leaves the previous group list in place.
    }
  }

  function openGroupMenu(name: string, event: MouseEvent): void {
    event.preventDefault();
    event.stopPropagation();
    closeMenu();
    closeBackgroundMenu();
    groupMenuFor = name;
    groupMenuX = event.clientX;
    groupMenuY = event.clientY;
  }

  function closeGroupMenu(): void {
    groupMenuFor = null;
  }

  function startGroupRename(name: string): void {
    closeGroupMenu();
    renamingGroup = name;
    groupRenameValue = name;
  }

  /** Escape and blur cancel the inline rename; nothing is persisted. */
  function cancelGroupRename(): void {
    renamingGroup = null;
  }

  /**
   * Commit the inline group rename. Enter saves; Escape and blur cancel. A
   * blank name is rejected and a name equal to the current one
   * (case-insensitively) is a no-op. The shell renames the group and re-files
   * its threads, then the sidebar list is refreshed so the rows follow.
   */
  async function commitGroupRename(name: string): Promise<void> {
    // Enter already committed (the input unmounted): the trailing blur of the
    // removal must be a no-op.
    if (renamingGroup !== name) return;
    renamingGroup = null;
    const next = groupRenameValue.trim();
    if (next === '' || next.toLowerCase() === name.toLowerCase()) return;
    try {
      await groups.rename(name, next);
      // Every pane chat carrying the old group override must follow the
      // rename: a stale override would resurrect the dropped name on that
      // pane's next regular snapshot save.
      for (const pane of splitView.chatPanes()) pane.chat.applyGroupRename(name, next);
      // Collections share the folder namespace: re-file them so a renamed
      // group never strands a collection under a name the group list dropped.
      await collections.renameGroup(name, next);
      await threads.refresh();
    } catch {
      // A transport failure keeps the previous name everywhere.
    }
  }

  function askGroupDelete(name: string): void {
    closeGroupMenu();
    pendingGroupDelete = name;
  }

  function cancelGroupDelete(): void {
    pendingGroupDelete = null;
  }

  /**
   * Confirm the group delete: the group leaves the persisted list and its
   * threads lose their group, so they reappear ungrouped. No chat is deleted;
   * the thread list is refreshed so the sidebar shows the ungrouped rows.
   */
  async function removeGroup(): Promise<void> {
    const name = pendingGroupDelete;
    pendingGroupDelete = null;
    if (name === null) return;
    try {
      await groups.remove(name);
      // The group override must leave every pane chat showing a thread of
      // the deleted group, so no pane's next snapshot save resurrects it.
      for (const pane of splitView.chatPanes()) pane.chat.clearGroup(name);
      // Collections share the folder namespace: ungroup them so a deleted
      // group never resurrects as a phantom folder header.
      await collections.clearGroup(name);
      await threads.refresh();
    } catch {
      // The group and its threads stay as they were.
    }
  }

  // --- Collections (desktop-local forwarded-message canvases) ---------------

  /** The collection fields the sidebar menus need (a row carries no more). */
  type CollectionTarget = Pick<CollectionMeta, 'id' | 'title'>;

  /** The collection whose context menu is open. */
  let collectionMenuFor = $state<CollectionTarget | null>(null);
  let collectionMenuX = $state(0);
  let collectionMenuY = $state(0);
  /** The collection the "Move to group" flow targets; non-null switches the menu. */
  let collectionMoveFor = $state<CollectionTarget | null>(null);
  /** The collection being renamed inline. */
  let editingCollectionId = $state<string | null>(null);
  /** The collection whose delete confirmation modal is open. */
  let pendingCollectionDelete = $state<CollectionTarget | null>(null);
  /** The background menu is showing its inline "New collection" name entry. */
  let creatingCollection = $state(false);
  let newCollectionName = $state('');

  function openCollectionMenu(meta: CollectionTarget, event: MouseEvent): void {
    event.preventDefault();
    menuFor = null;
    moveFor = null;
    closeBackgroundMenu();
    closeGroupMenu();
    collectionMoveFor = null;
    enteringNewGroup = false;
    newGroupValue = '';
    collectionMenuFor = meta;
    collectionMenuX = event.clientX;
    collectionMenuY = event.clientY;
  }

  function closeCollectionMenu(): void {
    collectionMenuFor = null;
    collectionMoveFor = null;
    enteringNewGroup = false;
    newGroupValue = '';
  }

  function startCollectionRename(meta: CollectionTarget): void {
    closeCollectionMenu();
    editingCollectionId = meta.id;
    editValue = meta.title;
  }

  function cancelCollectionRename(): void {
    editingCollectionId = null;
  }

  async function commitCollectionRename(id: string): Promise<void> {
    // Enter already committed (the input unmounted): the trailing blur of the
    // removal must be a no-op.
    if (editingCollectionId !== id) return;
    editingCollectionId = null;
    const meta = collections.list.find((c) => c.id === id);
    const title = editValue.trim();
    if (!meta || title === '' || title === meta.title) return;
    try {
      await collections.rename(id, title);
    } catch {
      // Transport failure keeps the previous title.
    }
  }

  function startCollectionMove(meta: CollectionTarget): void {
    collectionMoveFor = meta;
    enteringNewGroup = false;
    newGroupValue = '';
  }

  function commitNewCollectionGroup(): void {
    const name = newGroupValue.trim();
    if (name === '') return;
    void commitCollectionGroup(name);
  }

  async function commitCollectionGroup(name: string | null): Promise<void> {
    const meta = collectionMoveFor;
    collectionMoveFor = null;
    enteringNewGroup = false;
    newGroupValue = '';
    if (meta === null) return;
    try {
      await collections.setGroup(meta.id, name);
    } catch {
      // Transport failure keeps the previous placement.
    }
  }

  function askCollectionDelete(meta: CollectionTarget): void {
    closeCollectionMenu();
    pendingCollectionDelete = meta;
  }

  function cancelCollectionDelete(): void {
    pendingCollectionDelete = null;
  }

  async function removeCollection(): Promise<void> {
    const meta = pendingCollectionDelete;
    pendingCollectionDelete = null;
    if (meta === null) return;
    try {
      await collections.remove(meta.id);
    } catch {
      // Deletion failed: keep the row as-is.
    }
  }

  /** The background menu's "New collection" item switches into its name entry. */
  function startNewCollection(): void {
    creatingCollection = true;
    newCollectionName = '';
  }

  async function commitNewCollection(): Promise<void> {
    const name = newCollectionName.trim();
    closeBackgroundMenu();
    if (name === '') return;
    try {
      await collections.create(name);
    } catch {
      // A transport failure leaves the previous list in place.
    }
  }
</script>

<svelte:window
  onresize={reclamp}
  onpointerdown={(event) => {
    const target = event.target as Element | null;
    if (menuFor !== null && !target?.closest('[data-thread-menu]')) {
      closeMenu();
    }
    if (bgMenuOpen && !target?.closest('[data-sidebar-menu]')) {
      closeBackgroundMenu();
    }
    if (groupMenuFor !== null && !target?.closest('[data-group-menu]')) {
      closeGroupMenu();
    }
    if (collectionMenuFor !== null && !target?.closest('[data-collection-menu]')) {
      closeCollectionMenu();
    }
  }}
  onkeydown={(event) => {
    if (event.key === 'Escape' && editingId === null && editingCollectionId === null) {
      closeMenu();
      closeBackgroundMenu();
      closeGroupMenu();
      closeCollectionMenu();
    }
    handleShortcut(event);
  }}
/>

<aside class="sidebar" aria-label="Threads" style="width: {sidebarWidth}px;">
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
    <!-- Entry point 1 of plan task 6: the native picker, one file pane per
         picked path (drag and drop is the second entry point). -->
    <button
      type="button"
      class="open-file"
      title="Open file"
      aria-label="Open file"
      onclick={openFileFromPicker}
      data-testid="open-file"
    >
      <svg width="14" height="14" viewBox="0 0 14 14" fill="none"><path d="M3.2 1.8h4.6L11 5v6.4a1 1 0 0 1-1 1H3.2a1 1 0 0 1-1-1V2.8a1 1 0 0 1 1-1Z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><path d="M7.8 2v3H11" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><path d="M6.6 7.2v3.2M5 8.8h3.2" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>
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

  <nav class="thread-scroll" data-testid="thread-scroll" oncontextmenu={openBackgroundMenu}>
    {#snippet threadRow(thread: ThreadMeta)}
      {@const status = rowStatus(thread.id)}
      {@const unread = isUnread(thread)}
      <div
        class="thread"
        class:active={thread.id === activeThreadId()}
        class:in-pane={isInBackgroundPane(thread.id)}
        class:working={status !== null}
        class:unread={unread}
        class:has-count={thread.messageCount > 0}
        class:has-flags={playback.ownerChatId === thread.id || status !== null || unread}
      >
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
          <span class="t-meta">
            {#if thread.lastModel}<span class="t-model">{thread.lastModel}</span>{/if}
            {#if status !== null}<span class="t-work" data-testid="thread-working-status"
                >{status === 'streaming' ? 'streaming' : 'working'}</span
              >{/if}
          </span>
        </button>
        {#if playback.ownerChatId === thread.id || thread.messageCount > 0 || status !== null || unread}
          <span class="t-flags">
            {#if playback.ownerChatId === thread.id}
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
            {#if thread.messageCount > 0}
              <span
                class="t-count"
                title="{thread.messageCount} unread messages"
                aria-label="{thread.messageCount} unread messages"
                data-testid="thread-count"
              >{countLabel(thread.messageCount)}</span>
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
    {/snippet}

    {#snippet collectionRow(row: SidebarRow)}
      <div
        class="thread"
        class:active={activeCollectionId() === row.id}
        class:in-pane={isCollectionInBackgroundPane(row.id)}
      >
        <button
          type="button"
          class="thread-open"
          onclick={() => openCollection(row.id)}
          oncontextmenu={(event) => openCollectionMenu(row, event)}
          data-testid="collection-item"
        >
          {#if editingCollectionId === row.id}
            <input
              class="t-edit"
              data-testid="collection-rename-input"
              bind:value={editValue}
              use:autofocus
              onkeydown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  void commitCollectionRename(row.id);
                } else if (event.key === 'Escape') {
                  cancelCollectionRename();
                }
              }}
              onblur={() => void commitCollectionRename(row.id)}
            />
          {:else}
            <span class="t-title">{row.title}</span>
          {/if}
          <span class="t-meta">
            <span class="t-model" data-testid="collection-subtitle">collection</span>
          </span>
        </button>
      </div>
    {/snippet}

    {#each partition.folders as folder (folder.name)}
      {#if renamingGroup === folder.name}
        <div class="thread-group folder-header">
          <input
            class="g-edit"
            data-testid="group-rename-input"
            bind:value={groupRenameValue}
            use:autofocus
            onkeydown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                void commitGroupRename(folder.name);
              } else if (event.key === 'Escape') {
                cancelGroupRename();
              }
            }}
            onblur={cancelGroupRename}
          />
        </div>
      {:else}
        <button
          type="button"
          class="thread-group folder-header"
          onclick={() => toggleFolder(folder.name)}
          oncontextmenu={(event) => openGroupMenu(folder.name, event)}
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
      {/if}
      {#if !collapsedFolders[folder.name]}
        <div class="thread-group-items" role="group" aria-label="{folder.name} group">
          {#each folder.threads as row (row.id)}
            {#if row.kind === 'collection'}
              {@render collectionRow(row)}
            {:else}
              {@render threadRow(row)}
            {/if}
          {/each}
        </div>
      {/if}
    {/each}
    {#each ageGroups as group (group.key)}
      <div class="thread-group" id="thread-group-{group.key}">{group.label}</div>
      <div class="thread-group-items" role="group" aria-labelledby="thread-group-{group.key}">
        {#each group.threads as row (row.id)}
          {#if row.kind === 'collection'}
            {@render collectionRow(row)}
          {:else}
            {@render threadRow(row)}
          {/if}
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
    onpointerdown={startResize}
    oncontextmenu={(event) => event.preventDefault()}
  ></div>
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
      <!-- Split view entry (plan task 3, owner follow-up): first item,
           accented, with a separator below it. -->
      <button
        type="button"
        class="ctx-item is-new"
        role="menuitem"
        onclick={() => menuFor !== null && void openInSplitView(menuFor)}
        data-testid="thread-split-action"
      >
        Open in split view
      </button>
      <div class="ctx-sep" role="separator"></div>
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
      <button
        type="button"
        class="ctx-item"
        role="menuitem"
        onclick={() => menuFor !== null && askDelete(menuFor)}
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

{#if bgMenuOpen}
  <div
    class="ctx-menu"
    role="menu"
    data-sidebar-menu=""
    data-testid="sidebar-context-menu"
    style="left: {bgMenuX}px; top: {bgMenuY}px;"
  >
    {#if creatingGroup}
      <input
        class="g-edit"
        placeholder="New group name"
        data-testid="new-group-input"
        bind:value={newGroupName}
        use:autofocus
        onkeydown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            void commitNewGroupFromBackground();
          } else if (event.key === 'Escape') {
            closeBackgroundMenu();
          }
        }}
      />
    {:else if creatingCollection}
      <input
        class="g-edit"
        placeholder="New collection name"
        data-testid="new-collection-input"
        bind:value={newCollectionName}
        use:autofocus
        onkeydown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            void commitNewCollection();
          } else if (event.key === 'Escape') {
            closeBackgroundMenu();
          }
        }}
      />
    {:else}
      <button
        type="button"
        class="ctx-item"
        role="menuitem"
        onclick={startNewGroup}
        data-testid="sidebar-new-group-action"
      >
        New group
      </button>
      <button
        type="button"
        class="ctx-item"
        role="menuitem"
        onclick={startNewCollection}
        data-testid="sidebar-new-collection-action"
      >
        New collection
      </button>
    {/if}
  </div>
{/if}

{#if groupMenuFor !== null}
  <div
    class="ctx-menu"
    role="menu"
    data-group-menu=""
    data-testid="group-context-menu"
    style="left: {groupMenuX}px; top: {groupMenuY}px;"
  >
    <button
      type="button"
      class="ctx-item"
      role="menuitem"
      onclick={() => groupMenuFor !== null && startGroupRename(groupMenuFor)}
      data-testid="group-rename-action"
    >
      Rename
    </button>
    <button
      type="button"
      class="ctx-item"
      role="menuitem"
      onclick={() => groupMenuFor !== null && askGroupDelete(groupMenuFor)}
      data-testid="group-delete-action"
    >
      Delete
    </button>
  </div>
{/if}

{#if collectionMenuFor !== null}
  <div
    class="ctx-menu"
    role="menu"
    data-collection-menu=""
    data-testid="collection-context-menu"
    style="left: {collectionMenuX}px; top: {collectionMenuY}px;"
  >
    {#if collectionMoveFor === null}
      <button
        type="button"
        class="ctx-item is-new"
        role="menuitem"
        onclick={() => collectionMenuFor !== null && openCollectionInSplitView(collectionMenuFor)}
        data-testid="collection-split-action"
      >
        Open in split view
      </button>
      <div class="ctx-sep" role="separator"></div>
      <button
        type="button"
        class="ctx-item"
        role="menuitem"
        onclick={() => collectionMenuFor !== null && startCollectionRename(collectionMenuFor)}
        data-testid="collection-rename-action"
      >
        Rename
      </button>
      <button
        type="button"
        class="ctx-item"
        role="menuitem"
        onclick={() => collectionMenuFor !== null && startCollectionMove(collectionMenuFor)}
        data-testid="collection-move-action"
      >
        Move to group
      </button>
      <button
        type="button"
        class="ctx-item"
        role="menuitem"
        onclick={() => collectionMenuFor !== null && askCollectionDelete(collectionMenuFor)}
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
          onclick={() => void commitCollectionGroup(folder.name)}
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
              commitNewCollectionGroup();
            } else if (event.key === 'Escape') {
              closeCollectionMenu();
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
        onclick={() => void commitCollectionGroup(null)}
        data-testid="no-group-action"
      >
        No group
      </button>
    {/if}
  </div>
{/if}

{#if pendingGroupDelete !== null}
  <ConfirmDialog
    title="Delete group"
    onconfirm={() => void removeGroup()}
    oncancel={cancelGroupDelete}
  >
    <p class="del-text">
      Delete group
      <span class="del-title" title={pendingGroupDelete}>"{pendingGroupDelete}"</span>?
    </p>
    <p>
      The chats in this group are not deleted: they stay in your sidebar and simply become
      ungrouped.
    </p>
  </ConfirmDialog>
{/if}

{#if pendingCollectionDelete !== null}
  <ConfirmDialog
    title="Delete collection"
    onconfirm={() => void removeCollection()}
    oncancel={cancelCollectionDelete}
  >
    <p class="del-text">
      Delete collection
      <span class="del-title" title={pendingCollectionDelete.title}
        >"{pendingCollectionDelete.title}"</span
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

  /* Icon buttons of the header row (open file, search, hide sidebar):
     identical size and hover treatment, so the row's layout never shifts. */
  .search-btn,
  .collapse-btn,
  .open-file {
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
  .collapse-btn:hover,
  .open-file:hover {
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

  /* A thread open in a NON-active pane (plan task 3): a subtle left accent
     bar via an inset box shadow, so the row's layout never shifts. The
     active pane's row keeps the .active fill instead. */
  .thread.in-pane {
    box-shadow: inset 2px 0 0 var(--accent-dim);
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
