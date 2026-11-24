/**
 * Folder group store (roadmap item 9 follow-up): the explicit group list the
 * sidebar renders on top of the groups found on threads. The list is
 * persisted beside the thread snapshots, so a group that currently holds no
 * thread still survives a restart. Each mutation answers the new canonical
 * list, which the store adopts as-is.
 *
 * The store owns the persisted list only; re-filing the threads of a renamed
 * or deleted group happens in the shell, so the caller refreshes the thread
 * list afterwards.
 */
import { transport } from '../transport';

class GroupsStore {
  list = $state<string[]>([]);

  /** Load the persisted group list (canonical order). */
  async refresh(): Promise<void> {
    this.list = await transport.invoke('group_list');
  }

  /** Create a group and adopt the returned list. */
  async create(name: string): Promise<void> {
    this.list = await transport.invoke('group_create', { name });
  }

  /** Rename a group (and its threads, shell-side) and adopt the new list. */
  async rename(from: string, to: string): Promise<void> {
    this.list = await transport.invoke('group_rename', { from, to });
  }

  /** Delete a group (its threads become ungrouped) and adopt the new list. */
  async remove(name: string): Promise<void> {
    this.list = await transport.invoke('group_delete', { name });
  }
}

export const groups = new GroupsStore();
