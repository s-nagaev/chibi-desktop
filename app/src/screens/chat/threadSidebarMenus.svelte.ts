/**
 * The sidebar's four context-menu state machines. Each menu keeps its own
 * viewport coordinates and its own open/close pair: the thread menu (with the
 * inline rename and the move-to-group flow), the thread-list background menu
 * (new group, new collection), the group header menu (rename, delete) and the
 * collection menu. They coordinate only to close each other, the way one
 * context menu behaves.
 *
 * Runes live in this `.svelte.ts` module (Svelte 5): the sidebar creates one
 * instance per mount, so the menus close with the sidebar and every mount
 * starts from a clean state.
 */
import { collections } from '../../stores/collections.svelte';
import { groups } from '../../stores/groups.svelte';
import { threads } from '../../stores/threads.svelte';
import type { CollectionMeta, ThreadMeta } from '../../transport/types';
import type { ChatState } from './state.svelte';
import { splitView } from './splitView.svelte';

/** The collection fields the sidebar menus need (a row carries no more). */
export type CollectionTarget = Pick<CollectionMeta, 'id' | 'title'>;

export class ThreadSidebarMenus {
  /**
   * The chat the sidebar shell works against: the active pane's chat, or the
   * fallback while the shell restores. Read through a getter because the
   * active pane (and with it the chat) can change while the sidebar lives.
   */
  readonly #chat: () => ChatState;

  constructor(chat: () => ChatState) {
    this.#chat = chat;
  }

  // --- Context menu + inline rename ---------------------------------------

  /** The thread whose context menu is open. */
  menuFor = $state<ThreadMeta | null>(null);
  menuX = $state(0);
  menuY = $state(0);
  editingId = $state<string | null>(null);
  editValue = $state('');

  openMenu(thread: ThreadMeta, event: MouseEvent): void {
    this.menuFor = thread;
    this.moveFor = null;
    this.enteringNewGroup = false;
    this.newGroupValue = '';
    this.closeBackgroundMenu();
    this.closeGroupMenu();
    this.menuX = event.clientX;
    this.menuY = event.clientY;
  }

  closeMenu(): void {
    this.menuFor = null;
    this.moveFor = null;
    this.enteringNewGroup = false;
    this.newGroupValue = '';
  }

  startRename(thread: ThreadMeta): void {
    this.closeMenu();
    this.editingId = thread.id;
    this.editValue = this.effectiveTitle(thread);
  }

  /** Fork this thread's context into a new thread (roadmap item 5). */
  fork(thread: ThreadMeta): void {
    this.closeMenu();
    // The fork opens inside the pane that shows the source thread (plan
    // risk R2); a thread open in no pane forks through the active pane's
    // chat, the same live path the pre-split screen used.
    const pane = splitView.paneOfThread(thread.id);
    const target = pane !== null ? pane.chat : this.#chat();
    void target.fork(thread.id);
  }

  cancelRename(): void {
    this.editingId = null;
  }

  /**
   * The visible title of a row: every row, open or not, reads the sidebar
   * list, the single source the rename events patch. The chat state's title
   * copy stays persistence-only, so a stale override can never show here.
   */
  effectiveTitle(thread: ThreadMeta): string {
    return thread.title;
  }

  async commitRename(id: string): Promise<void> {
    // Enter already committed (the input unmounted): the trailing blur of the
    // removal must be a no-op.
    if (this.editingId !== id) return;
    this.editingId = null;
    const thread = threads.list.find((t) => t.id === id);
    const title = this.editValue.trim();
    if (!thread || title === '' || title === this.effectiveTitle(thread)) return;
    // A thread open in any pane renames through THAT pane's live ChatState
    // (plan risk R2): the threads-store snapshot copy must never be mutated
    // behind an open pane. Only a thread open in no pane keeps the
    // background load-mutate-save path.
    const pane = splitView.paneOfThread(id);
    if (pane !== null) {
      await pane.chat.rename(title);
      return;
    }
    const chat = this.#chat();
    if (id === chat.threadId) {
      await chat.rename(title);
      return;
    }
    try {
      // The load-modify-save runs under the thread's store lock, so a
      // concurrent save of the same thread can never interleave between the
      // read and the write.
      await threads.serialize(id, async ({ load, save }) => {
        const stored = await load(id);
        await save({ ...stored, title });
      });
    } catch {
      // Transport failure keeps the previous title; nothing to undo locally.
      return;
    }
    // The backend stores its own name (the first request of a session echoes
    // it back): a background rename must converge it too, best-effort.
    void threads.persistBackendRename(id, title);
  }

  // --- Move to group (roadmap item 9) ---------------------------------------

  /** The thread the move flow targets; non-null switches the menu content. */
  moveFor = $state<ThreadMeta | null>(null);
  enteringNewGroup = $state(false);
  newGroupValue = $state('');

  startMove(thread: ThreadMeta): void {
    this.moveFor = thread;
    this.enteringNewGroup = false;
    this.newGroupValue = '';
  }

  commitNewGroup(): void {
    const name = this.newGroupValue.trim();
    if (name === '') return;
    void this.commitGroup(name);
  }

  /**
   * Assign (or clear with `null`) the folder group. The open thread goes
   * through the chat state (its snapshot is authoritative and refreshed on
   * every turn); every other row through a load-mutate-save round trip.
   */
  async commitGroup(name: string | null): Promise<void> {
    const thread = this.moveFor;
    this.moveFor = null;
    this.enteringNewGroup = false;
    this.newGroupValue = '';
    if (thread === null) return;
    // A thread open in any pane moves through THAT pane's live ChatState
    // (plan risk R2); background threads keep the threads-store round trip.
    const pane = splitView.paneOfThread(thread.id);
    if (pane !== null) {
      await pane.chat.moveToGroup(name);
      return;
    }
    const chat = this.#chat();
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

  // --- Group management (roadmap item 9 follow-up) --------------------------

  /** The thread-list background menu ("New group"), at its own coordinates. */
  bgMenuOpen = $state(false);
  bgMenuX = $state(0);
  bgMenuY = $state(0);
  /** The background menu is showing its inline name entry. */
  creatingGroup = $state(false);
  newGroupName = $state('');

  /** The group whose header menu (Rename / Delete) is open. */
  groupMenuFor = $state<string | null>(null);
  groupMenuX = $state(0);
  groupMenuY = $state(0);
  /** The group being renamed inline in its header row. */
  renamingGroup = $state<string | null>(null);
  groupRenameValue = $state('');
  /** The group whose delete confirmation modal is open. */
  pendingGroupDelete = $state<string | null>(null);

  /**
   * Right-click on the thread-list background opens the "New group" menu. A
   * right-click on a thread row or on a group header belongs to that target:
   * those elements carry their own handler and this guard leaves their event
   * alone, so the three targets never overlap.
   */
  openBackgroundMenu(event: MouseEvent): void {
    const target = event.target as Element | null;
    if (target?.closest('.thread') || target?.closest('[data-testid="folder-header"]')) return;
    event.preventDefault();
    this.closeMenu();
    this.closeGroupMenu();
    this.bgMenuOpen = true;
    this.creatingGroup = false;
    this.newGroupName = '';
    this.creatingCollection = false;
    this.newCollectionName = '';
    this.bgMenuX = event.clientX;
    this.bgMenuY = event.clientY;
  }

  closeBackgroundMenu(): void {
    this.bgMenuOpen = false;
    this.creatingGroup = false;
    this.newGroupName = '';
    this.creatingCollection = false;
    this.newCollectionName = '';
  }

  /** The "New group" item switches the menu into its inline name entry. */
  startNewGroup(): void {
    this.creatingGroup = true;
    this.newGroupName = '';
  }

  /**
   * Commit the background "New group" entry. A blank name is dropped. A name
   * that already exists (case-insensitive, after trimming) is not duplicated:
   * the persisted list is deduplicated, so the entry simply closes and the
   * existing group stays as it is.
   */
  async commitNewGroupFromBackground(): Promise<void> {
    const name = this.newGroupName.trim();
    this.closeBackgroundMenu();
    if (name === '') return;
    try {
      await groups.create(name);
    } catch {
      // A transport failure leaves the previous group list in place.
    }
  }

  openGroupMenu(name: string, event: MouseEvent): void {
    event.preventDefault();
    event.stopPropagation();
    this.closeMenu();
    this.closeBackgroundMenu();
    this.groupMenuFor = name;
    this.groupMenuX = event.clientX;
    this.groupMenuY = event.clientY;
  }

  closeGroupMenu(): void {
    this.groupMenuFor = null;
  }

  startGroupRename(name: string): void {
    this.closeGroupMenu();
    this.renamingGroup = name;
    this.groupRenameValue = name;
  }

  /** Escape and blur cancel the inline rename; nothing is persisted. */
  cancelGroupRename(): void {
    this.renamingGroup = null;
  }

  /**
   * Commit the inline group rename. Enter saves; Escape and blur cancel. A
   * blank name is rejected and a name equal to the current one
   * (case-insensitively) is a no-op. The shell renames the group and re-files
   * its threads, then the sidebar list is refreshed so the rows follow.
   */
  async commitGroupRename(name: string): Promise<void> {
    // Enter already committed (the input unmounted): the trailing blur of the
    // removal must be a no-op.
    if (this.renamingGroup !== name) return;
    this.renamingGroup = null;
    const next = this.groupRenameValue.trim();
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

  askGroupDelete(name: string): void {
    this.closeGroupMenu();
    this.pendingGroupDelete = name;
  }

  cancelGroupDelete(): void {
    this.pendingGroupDelete = null;
  }

  /**
   * Confirm the group delete: the group leaves the persisted list and its
   * threads lose their group, so they reappear ungrouped. No chat is deleted;
   * the thread list is refreshed so the sidebar shows the ungrouped rows.
   */
  async removeGroup(): Promise<void> {
    const name = this.pendingGroupDelete;
    this.pendingGroupDelete = null;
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

  /** The collection whose context menu is open. */
  collectionMenuFor = $state<CollectionTarget | null>(null);
  collectionMenuX = $state(0);
  collectionMenuY = $state(0);
  /** The collection the "Move to group" flow targets; non-null switches the menu. */
  collectionMoveFor = $state<CollectionTarget | null>(null);
  /** The collection being renamed inline. */
  editingCollectionId = $state<string | null>(null);
  /** The collection whose delete confirmation modal is open. */
  pendingCollectionDelete = $state<CollectionTarget | null>(null);
  /** The background menu is showing its inline "New collection" name entry. */
  creatingCollection = $state(false);
  newCollectionName = $state('');

  openCollectionMenu(meta: CollectionTarget, event: MouseEvent): void {
    event.preventDefault();
    this.menuFor = null;
    this.moveFor = null;
    this.closeBackgroundMenu();
    this.closeGroupMenu();
    this.collectionMoveFor = null;
    this.enteringNewGroup = false;
    this.newGroupValue = '';
    this.collectionMenuFor = meta;
    this.collectionMenuX = event.clientX;
    this.collectionMenuY = event.clientY;
  }

  closeCollectionMenu(): void {
    this.collectionMenuFor = null;
    this.collectionMoveFor = null;
    this.enteringNewGroup = false;
    this.newGroupValue = '';
  }

  startCollectionRename(meta: CollectionTarget): void {
    this.closeCollectionMenu();
    this.editingCollectionId = meta.id;
    this.editValue = meta.title;
  }

  cancelCollectionRename(): void {
    this.editingCollectionId = null;
  }

  async commitCollectionRename(id: string): Promise<void> {
    // Enter already committed (the input unmounted): the trailing blur of the
    // removal must be a no-op.
    if (this.editingCollectionId !== id) return;
    this.editingCollectionId = null;
    const meta = collections.list.find((c) => c.id === id);
    const title = this.editValue.trim();
    if (!meta || title === '' || title === meta.title) return;
    try {
      await collections.rename(id, title);
    } catch {
      // Transport failure keeps the previous title.
    }
  }

  startCollectionMove(meta: CollectionTarget): void {
    this.collectionMoveFor = meta;
    this.enteringNewGroup = false;
    this.newGroupValue = '';
  }

  commitNewCollectionGroup(): void {
    const name = this.newGroupValue.trim();
    if (name === '') return;
    void this.commitCollectionGroup(name);
  }

  async commitCollectionGroup(name: string | null): Promise<void> {
    const meta = this.collectionMoveFor;
    this.collectionMoveFor = null;
    this.enteringNewGroup = false;
    this.newGroupValue = '';
    if (meta === null) return;
    try {
      await collections.setGroup(meta.id, name);
    } catch {
      // Transport failure keeps the previous placement.
    }
  }

  askCollectionDelete(meta: CollectionTarget): void {
    this.closeCollectionMenu();
    this.pendingCollectionDelete = meta;
  }

  cancelCollectionDelete(): void {
    this.pendingCollectionDelete = null;
  }

  async removeCollection(): Promise<void> {
    const meta = this.pendingCollectionDelete;
    this.pendingCollectionDelete = null;
    if (meta === null) return;
    try {
      await collections.remove(meta.id);
    } catch {
      // Deletion failed: keep the row as-is.
    }
  }

  /** The background menu's "New collection" item switches into its name entry. */
  startNewCollection(): void {
    this.creatingCollection = true;
    this.newCollectionName = '';
  }

  async commitNewCollection(): Promise<void> {
    const name = this.newCollectionName.trim();
    this.closeBackgroundMenu();
    if (name === '') return;
    try {
      await collections.create(name);
    } catch {
      // A transport failure leaves the previous list in place.
    }
  }
}
