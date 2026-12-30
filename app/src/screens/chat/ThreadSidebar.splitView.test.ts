/**
 * Split view rewiring driven from the sidebar: opening a thread into a new
 * pane, the pane cap and load-failure toasts, active-pane routing of row
 * clicks, new chat placement, pane-scoped rename and fork, pane close on
 * delete, and collection panes. UI-level over MockTransport, same
 * conventions as ChatScreen.test.ts.
 */

import { flushSync, unmount } from 'svelte';
import { describe, expect, it, vi } from 'vitest';

import { splitView, type ViewPane } from './splitView.svelte';
import {
  meta,
  mock,
  mountChat,
  republish,
  row,
  rowContainer,
  seed,
  stored,
} from './threadSidebarTestSupport';

describe('ThreadSidebar split view rewiring (plan task 3)', () => {
  function panes(): HTMLElement[] {
    return [...document.body.querySelectorAll('[data-testid="chat-pane"]')] as HTMLElement[];
  }

  function splitToast(): HTMLElement | null {
    return document.body.querySelector('[data-testid="split-toast"]');
  }

  function activePaneTitle(): string | null {
    const pane = document.body.querySelector('[data-testid="chat-pane"][data-pane-active="true"]');
    return pane?.querySelector('[data-testid="thread-title"]')?.textContent ?? null;
  }

  /** The thread id the store's active pane shows; '' for a file pane. */
  function activeThreadId(): string {
    const pane = splitView.activePane;
    return pane !== null && pane.kind === 'chat' ? pane.chat.threadId : '';
  }

  /** The message count of the store's active pane; 0 for a file pane. */
  function activePaneMessages(): number {
    const pane = splitView.activePane;
    return pane !== null && pane.kind === 'chat' ? pane.chat.messages.length : 0;
  }

  /** The thread id of a pane; '' for a file pane (it has no thread). */
  function paneThreadId(pane: ViewPane | null | undefined): string {
    if (pane === null || pane === undefined) return '';
    return pane.kind === 'chat' ? pane.chat.threadId : '';
  }

  function contextMenu(rowEl: Element): void {
    rowEl.dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 12, clientY: 30 }),
    );
    flushSync();
  }

  function menuAction(testId: string): HTMLButtonElement {
    const el = document.body.querySelector(`[data-testid="${testId}"]`) as HTMLButtonElement;
    expect(el, testId).toBeDefined();
    return el;
  }

  /** Open `threadId` in a split pane through the context menu entry. */
  async function splitOpen(threadId: string): Promise<void> {
    const opens = mock().invocations.filter((i) => i.cmd === 'get_cwd').length;
    contextMenu(row(threadId));
    menuAction('thread-split-action').click();
    flushSync();
    await vi.waitFor(() => {
      expect(mock().invocations.filter((i) => i.cmd === 'get_cwd').length).toBeGreaterThan(opens);
    });
  }

  /** Every thread loads the same one-message snapshot under its own id. */
  function scriptLoads(): void {
    mock().respondWith('thread_load', (args) => {
      const id = (args as { threadId: string }).threadId;
      return stored(id, [{ id: 'm1', content: `hello ${id}` }]);
    });
  }

  it('opens the thread in a new split pane from the first accented menu item', async () => {
    seed();
    scriptLoads();

    const instance = await mountChat();
    await republish([meta('t-a', 1), meta('t-b', 1)]);

    contextMenu(row('t-a'));
    const menu = document.body.querySelector('[data-testid="thread-context-menu"]');
    expect(menu).not.toBeNull();
    // First item, accented, no NEW badge (owner follow-up: badge dropped).
    const first = menu?.firstElementChild as HTMLElement;
    expect(first.getAttribute('data-testid')).toBe('thread-split-action');
    expect(first.classList.contains('is-new')).toBe(true);
    expect(first.textContent?.trim()).toBe('Open in split view');
    expect(first.querySelector('.badge-new')).toBeNull();

    menuAction('thread-split-action').click();
    flushSync();
    await vi.waitFor(() => {
      expect(panes()).toHaveLength(2);
      expect(activeThreadId()).toBe('t-a');
    });
    // The menu closed on the click and no dialog blocks the open.
    expect(document.body.querySelector('[data-testid="thread-context-menu"]')).toBeNull();
    expect(document.body.querySelector('[data-testid="confirm-dialog"]')).toBeNull();

    unmount(instance);
  });

  it('shows the limit toast at the pane cap and opens nothing', async () => {
    seed();
    scriptLoads();

    const instance = await mountChat();
    await republish([meta('t-a', 1), meta('t-b', 1), meta('t-c', 1)]);

    await splitOpen('t-a');
    await splitOpen('t-b');
    expect(panes()).toHaveLength(3);

    const loads = mock().invocations.filter((i) => i.cmd === 'thread_load').length;
    contextMenu(row('t-c'));
    menuAction('thread-split-action').click();
    flushSync();
    await vi.waitFor(() => expect(splitToast()).not.toBeNull());
    expect(splitToast()?.textContent).toContain('at most 3 chats');
    // Nothing opened and nothing loaded: the cap stops the open cold.
    expect(panes()).toHaveLength(3);
    expect(mock().invocations.filter((i) => i.cmd === 'thread_load').length).toBe(loads);
    // Non-modal feedback: no ConfirmDialog.
    expect(document.body.querySelector('[data-testid="confirm-dialog"]')).toBeNull();

    unmount(instance);
  });

  it('shows the load toast when the split open fails and keeps one pane', async () => {
    seed();
    mock().respondWith('thread_load', () => {
      throw new Error('no snapshot');
    });

    const instance = await mountChat();
    await republish([meta('t-broken', 1)]);

    contextMenu(row('t-broken'));
    menuAction('thread-split-action').click();
    flushSync();
    await vi.waitFor(() => expect(splitToast()).not.toBeNull());
    expect(splitToast()?.textContent).toContain('Could not open this chat in split view.');
    expect(panes()).toHaveLength(1);

    unmount(instance);
  });

  it('routes row clicks through the active pane and marks pane rows', async () => {
    seed();
    scriptLoads();

    const instance = await mountChat();
    await republish([meta('t-a', 1), meta('t-b', 1)]);

    // A row click opens the thread in the active (single) pane.
    const opens = mock().invocations.filter((i) => i.cmd === 'get_cwd').length;
    row('t-a').click();
    await vi.waitFor(() => {
      expect(mock().invocations.filter((i) => i.cmd === 'get_cwd').length).toBeGreaterThan(opens);
    });
    expect(activeThreadId()).toBe('t-a');
    expect(rowContainer('t-a').classList.contains('active')).toBe(true);

    // Opening t-b in a split pane makes its pane the active one.
    await splitOpen('t-b');
    expect(activeThreadId()).toBe('t-b');
    expect(rowContainer('t-b').classList.contains('active')).toBe(true);
    expect(rowContainer('t-a').classList.contains('active')).toBe(false);
    // t-a is open in a NON-active pane: marked, t-b is not.
    expect(rowContainer('t-a').classList.contains('in-pane')).toBe(true);
    expect(rowContainer('t-b').classList.contains('in-pane')).toBe(false);

    // Clicking the pane-open row again activates its pane, never duplicates:
    // no new pane, no second load of the thread.
    const paneCount = panes().length;
    const loads = mock().invocations.filter((i) => i.cmd === 'thread_load').length;
    row('t-a').click();
    await vi.waitFor(() => expect(activeThreadId()).toBe('t-a'));
    expect(panes().length).toBe(paneCount);
    expect(mock().invocations.filter((i) => i.cmd === 'thread_load').length).toBe(loads);
    expect(rowContainer('t-a').classList.contains('active')).toBe(true);
    expect(rowContainer('t-a').classList.contains('in-pane')).toBe(false);
    expect(rowContainer('t-b').classList.contains('in-pane')).toBe(true);

    unmount(instance);
  });

  it('starts the new chat in the active pane only', async () => {
    seed();
    scriptLoads();

    const instance = await mountChat();
    await republish([meta('t-a', 1)]);
    await splitOpen('t-a');
    expect(activeThreadId()).toBe('t-a');

    menuAction('new-chat').click();
    flushSync();
    // The active pane reset to a blank chat; the other pane keeps its thread.
    expect(splitView.panes).toHaveLength(2);
    expect(activeThreadId()).not.toBe('t-a');
    expect(activePaneMessages()).toBe(0);
    expect(activePaneTitle()).toBe('New chat');
    const other = splitView.panes.find((p) => p.id !== splitView.activePaneId);
    expect(paneThreadId(other)).toBe('');

    unmount(instance);
  });

  it('starts the new chat in the nearest chat pane when a file pane is active', async () => {
    seed();
    scriptLoads();

    const instance = await mountChat();
    await republish([meta('t-a', 1)]);
    await splitOpen('t-a');
    // A file pane opens next to the chat and becomes the active pane.
    const opened = splitView.openFile('/tmp/notes.md');
    expect(opened.ok).toBe(true);
    flushSync();
    expect(splitView.activePane?.kind).toBe('file');

    menuAction('new-chat').click();
    flushSync();
    // The new chat landed in the nearest chat pane (the left neighbour), not
    // in the file pane.
    expect(splitView.panes).toHaveLength(3);
    expect(splitView.paneOfThread('t-a')).toBeNull();
    expect(splitView.chatPanes().some((pane) => pane.chat.threadId !== 't-a')).toBe(true);

    unmount(instance);
  });

  it('renames a pane thread through that pane chat, not the background path', async () => {
    seed();
    scriptLoads();
    mock().respond('rename_thread', { requestId: 'rt-pane' });

    const instance = await mountChat();
    await republish([meta('t-a', 1), meta('t-b', 1)]);
    await splitOpen('t-a');
    await splitOpen('t-b');
    // panes: [blank, t-a, t-b]; t-a's pane is NOT the active one.
    expect(splitView.paneOfThread('t-a')?.id).not.toBe(splitView.activePaneId);

    // The invocations log is a file-wide singleton: assert against a baseline.
    const renamesBefore = mock().invocations.filter((i) => i.cmd === 'rename_thread').length;
    const loadsBefore = mock().invocations.filter((i) => i.cmd === 'thread_load').length;
    contextMenu(row('t-a'));
    menuAction('thread-rename-action').click();
    flushSync();
    const input = document.body.querySelector(
      '[data-testid="thread-rename-input"]',
    ) as HTMLInputElement;
    input.value = 'Renamed in pane';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    flushSync();

    await vi.waitFor(() =>
      expect(mock().invocations.filter((i) => i.cmd === 'rename_thread').length).toBe(
        renamesBefore + 1,
      ),
    );
    const call = mock().invocations.filter((i) => i.cmd === 'rename_thread')[renamesBefore];
    expect(call?.args).toEqual({ threadId: 't-a', name: 'Renamed in pane' });
    // The live pane path never reloads the snapshot behind the pane.
    expect(mock().invocations.filter((i) => i.cmd === 'thread_load').length).toBe(loadsBefore);
    expect(document.body.textContent).toContain('Renamed in pane');

    unmount(instance);
  });

  it('forks a pane thread inside that pane', async () => {
    seed();
    scriptLoads();

    const instance = await mountChat();
    await republish([meta('t-a', 1), meta('t-b', 1)]);
    await splitOpen('t-a');
    await splitOpen('t-b');
    const paneA = splitView.paneOfThread('t-a');
    expect(paneA?.id).not.toBe(splitView.activePaneId);

    mock().respond('fork_thread', { requestId: 'f-split', threadId: 'unused' });
    contextMenu(row('t-a'));
    menuAction('thread-fork-action').click();
    flushSync();

    await vi.waitFor(() =>
      expect(mock().invocations.some((i) => i.cmd === 'fork_thread')).toBe(true),
    );
    const forkArgs = mock().invocations.filter((i) => i.cmd === 'fork_thread').pop()?.args as {
      sourceThreadId: string;
      newThreadId: string;
    };
    expect(forkArgs.sourceThreadId).toBe('t-a');

    // The backend's terminal frame completes the fork inside t-a's pane,
    // while the active pane (t-b) stays exactly where it is.
    await new Promise((resolve) => setTimeout(resolve, 0));
    mock().emit('backend://result', {
      requestId: 'f-split',
      threadId: forkArgs.newThreadId,
      content: '✅ Thread cloned: t-a (ID: 42). 1 messages copied.',
    });
    await vi.waitFor(() => expect(paneThreadId(paneA)).toBe(forkArgs.newThreadId));
    expect(activeThreadId()).toBe('t-b');

    unmount(instance);
  });

  it('deleting a pane thread closes its pane and still deletes the thread', async () => {
    seed();
    mock().respond('thread_delete', true);
    // The invocations log is a file-wide singleton: assert against a baseline.
    const delBaseline = mock().invocations.filter((i) => i.cmd === 'thread_delete').length;
    scriptLoads();

    const instance = await mountChat();
    await republish([meta('t-a', 1)]);
    await splitOpen('t-a');
    expect(panes()).toHaveLength(2);

    contextMenu(row('t-a'));
    menuAction('thread-delete-action').click();
    flushSync();
    expect(document.body.querySelector('[data-testid="confirm-dialog"]')).not.toBeNull();

    (document.body.querySelector('[data-testid="confirm-delete"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      const deletes = mock().invocations.filter((i) => i.cmd === 'thread_delete');
      expect(deletes.length).toBe(delBaseline + 1);
      expect((deletes[deletes.length - 1].args as { threadId: string }).threadId).toBe('t-a');
    });
    // The pane showing the deleted thread closed; the shell keeps one pane.
    expect(panes()).toHaveLength(1);
    expect(splitView.paneOfThread('t-a')).toBeNull();

    unmount(instance);
  });

  it('deleting the thread of the last remaining pane starts a new chat there', async () => {
    seed();
    mock().respond('thread_delete', true);
    const delBaseline = mock().invocations.filter((i) => i.cmd === 'thread_delete').length;
    scriptLoads();

    const instance = await mountChat();
    await republish([meta('t-solo', 1)]);
    // The row click opens it in the single (active) pane.
    row('t-solo').click();
    await vi.waitFor(() => expect(activeThreadId()).toBe('t-solo'));

    contextMenu(row('t-solo'));
    menuAction('thread-delete-action').click();
    flushSync();
    (document.body.querySelector('[data-testid="confirm-delete"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(mock().invocations.filter((i) => i.cmd === 'thread_delete').length).toBe(
        delBaseline + 1,
      );
      // closePane is a no-op for the last remaining pane: the pane replaces
      // the deleted conversation with a fresh chat instead.
      expect(activeThreadId()).not.toBe('t-solo');
      expect(activePaneTitle()).toBe('New chat');
    });
    expect(panes()).toHaveLength(1);

    unmount(instance);
  });

  it('routes a collection row click through the active pane, converting the only chat pane in place', async () => {
    seed();
    mock()
      .respond('collection_list', [
        { id: 'col-1', title: 'Reads', createdAt: 10, updatedAt: 20, entryCount: 1 },
      ])
      .respond('collection_load', {
        id: 'col-1',
        title: 'Reads',
        createdAt: 10,
        updatedAt: 20,
        messages: [],
      });

    const instance = await mountChat();
    const collectionRow = document.body.querySelector(
      '[data-testid="collection-item"]',
    ) as HTMLButtonElement;
    expect(collectionRow).not.toBeNull();
    const onlyPaneId = splitView.panes[0].id;
    expect(splitView.panes).toHaveLength(1);

    collectionRow.click();
    flushSync();
    await vi.waitFor(() => {
      expect(
        document.body.querySelector('[data-testid="collection-title"]')?.textContent,
      ).toBe('Reads');
    });

    // The single chat pane became a collection pane: same pane id, same index,
    // no split view, and the sidebar stays rendered.
    expect(splitView.panes).toHaveLength(1);
    expect(splitView.panes[0].id).toBe(onlyPaneId);
    expect(splitView.panes[0].kind).toBe('collection');
    expect(splitView.activePaneId).toBe(onlyPaneId);
    expect(panes()).toHaveLength(0);
    expect(document.body.querySelectorAll('[data-testid="collection-pane"]')).toHaveLength(1);
    expect(document.body.querySelector('[data-testid="pane-divider"]')).toBeNull();
    expect(document.body.querySelector('aside.sidebar')).not.toBeNull();

    unmount(instance);
  });
});
