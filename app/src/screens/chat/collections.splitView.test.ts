/**
 * Collection panes in the split view, driven through the collections sidebar:
 * opening a collection in the active pane, switching, dedupe, the pane cap,
 * pane close, the error state for a deleted collection, the reload after a
 * forward lands, the renamed pane title, and the lone collection pane
 * recovery paths. UI-level over MockTransport.
 */

import { flushSync, mount, unmount } from 'svelte';
import { describe, expect, it, vi } from 'vitest';

import ChatScreen from '../ChatScreen.svelte';
import { SPLIT_VIEW_STORAGE_KEY, splitView } from './splitView.svelte';
import { collections } from '../../stores/collections.svelte';
import type { CollectionMeta, StoredCollection } from '../../transport/types';
import {
  META,
  STORED,
  mountChat,
  mock,
  seedCollections,
} from './collectionsTestSupport';

describe('collection panes in the split view', () => {
  const SECOND_META: CollectionMeta = {
    id: 'col-2',
    title: 'Notes',
    createdAt: 11,
    updatedAt: 21,
    entryCount: 1,
  };

  const THIRD_META: CollectionMeta = {
    id: 'col-3',
    title: 'Third',
    createdAt: 12,
    updatedAt: 22,
    entryCount: 1,
  };

  const FOURTH_META: CollectionMeta = {
    id: 'col-4',
    title: 'Fourth',
    createdAt: 13,
    updatedAt: 23,
    entryCount: 1,
  };

  function secondStored(): StoredCollection {
    return {
      ...STORED,
      id: 'col-2',
      title: 'Notes',
      messages: [
        {
          ...STORED.messages[0],
          id: 'e2',
          message: { ...STORED.messages[0].message, id: 'm2', content: 'Second answer' },
        },
      ],
    };
  }

  function collectionPanes(): HTMLElement[] {
    return [...document.body.querySelectorAll('[data-testid="collection-pane"]')] as HTMLElement[];
  }

  function collectionTitles(): string[] {
    return collectionPanes().map(
      (pane) => pane.querySelector('[data-testid="collection-title"]')?.textContent ?? '',
    );
  }

  /** The sidebar row of a collection by its title. */
  function rowFor(title: string): HTMLButtonElement {
    const rows = [...document.body.querySelectorAll('[data-testid="collection-item"]')] as HTMLButtonElement[];
    const row = rows.find((r) => r.querySelector('.t-title')?.textContent === title);
    if (!row) throw new Error(`no collection row titled "${title}"`);
    return row;
  }

  /** Script collection_list for every fixture and collection_load per id. */
  function scriptCollections(): void {
    const metas = [META, SECOND_META, THIRD_META, FOURTH_META];
    mock()
      .respond('collection_list', metas)
      .respondWith('collection_load', (raw) => {
        const id = (raw as { collectionId: string }).collectionId;
        if (id === 'col-2') return secondStored();
        const meta = metas.find((m) => m.id === id);
        return { ...STORED, id, title: meta?.title ?? id };
      });
  }

  it('opens a collection in the existing chat pane when no collection pane exists', async () => {
    seedCollections();
    scriptCollections();
    const instance = await mountChat();
    expect(document.body.querySelectorAll('[data-testid="chat-pane"]')).toHaveLength(1);

    rowFor('Reads').click();
    flushSync();
    await vi.waitFor(() => {
      expect(collectionPanes()).toHaveLength(1);
      expect(collectionPanes()[0].querySelector('[data-testid="collection-entry"]')).not.toBeNull();
    });

    // The chat pane was converted in place: no split view, no divider, the
    // sidebar is still there.
    expect(splitView.panes).toHaveLength(1);
    expect(splitView.panes[0].kind).toBe('collection');
    expect(splitView.activePane?.id).toBe(splitView.panes[0].id);
    expect(splitView.activePane?.kind).toBe('collection');
    expect(document.body.querySelectorAll('[data-testid="chat-pane"]')).toHaveLength(0);
    expect(document.body.querySelector('[data-testid="pane-divider"]')).toBeNull();
    expect(document.body.querySelector('aside.sidebar')).not.toBeNull();
    expect(collectionTitles()).toEqual(['Reads']);
    expect(rowFor('Reads').closest('.thread')?.classList.contains('active')).toBe(true);

    unmount(instance);
  });

  it('switches the active collection pane to another collection clicked in the sidebar', async () => {
    seedCollections();
    scriptCollections();
    const instance = await mountChat();

    rowFor('Reads').click();
    flushSync();
    await vi.waitFor(() => {
      expect(collectionPanes()).toHaveLength(1);
      expect(collectionPanes()[0].querySelector('[data-testid="collection-entry"]')).not.toBeNull();
    });
    const pane = collectionPanes()[0];
    rowFor('Notes').click();
    flushSync();
    await vi.waitFor(() => {
      expect(collectionTitles()).toEqual(['Notes']);
      expect(pane.textContent).toContain('Second answer');
    });

    // A collection opens like a chat: the active collection pane shows the
    // clicked collection in place, with no extra pane.
    expect(collectionPanes()).toHaveLength(1);
    expect(collectionPanes()[0]).toBe(pane);
    expect(splitView.panes).toHaveLength(1);
    expect(document.body.querySelectorAll('[data-testid="chat-pane"]')).toHaveLength(0);
    // The sidebar highlights the collection the pane now shows.
    expect(rowFor('Notes').closest('.thread')?.classList.contains('active')).toBe(true);
    expect(rowFor('Reads').closest('.thread')?.classList.contains('active')).toBe(false);

    unmount(instance);
  });

  it('opens a collection in a new split pane from the collection context menu', async () => {
    seedCollections();
    scriptCollections();
    const instance = await mountChat();

    rowFor('Reads').dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 12, clientY: 30 }),
    );
    flushSync();
    const menu = document.body.querySelector('[data-testid="collection-context-menu"]');
    expect(menu).not.toBeNull();
    // First item, accented, above the separator before Rename / Move / Delete.
    const first = menu?.firstElementChild as HTMLElement;
    expect(first.getAttribute('data-testid')).toBe('collection-split-action');
    expect(first.classList.contains('is-new')).toBe(true);
    expect(first.textContent?.trim()).toBe('Open in split view');

    (document.body.querySelector('[data-testid="collection-split-action"]') as HTMLButtonElement).click();
    flushSync();
    await vi.waitFor(() => {
      expect(collectionPanes()).toHaveLength(1);
      expect(collectionPanes()[0].querySelector('[data-testid="collection-entry"]')).not.toBeNull();
    });
    // The action inserts a new collection pane right of the active (chat)
    // pane, activates it, and the menu closed on the click.
    expect(document.body.querySelector('[data-testid="collection-context-menu"]')).toBeNull();
    expect(splitView.panes).toHaveLength(2);
    expect(splitView.panes.map((p) => p.kind)).toEqual(['chat', 'collection']);
    expect(splitView.activePane?.kind).toBe('collection');
    expect(splitView.activePaneId).toBe(splitView.panes[1].id);
    expect(collectionTitles()).toEqual(['Reads']);
    expect(document.body.querySelectorAll('[data-testid="chat-pane"]')).toHaveLength(1);
    expect(rowFor('Reads').closest('.thread')?.classList.contains('active')).toBe(true);

    unmount(instance);
  });

  it('dedupes a collection already open in a pane by activating it', async () => {
    seedCollections();
    scriptCollections();
    const instance = await mountChat();

    rowFor('Reads').click();
    flushSync();
    await vi.waitFor(() => {
      expect(collectionPanes()).toHaveLength(1);
    });
    expect(splitView.panes).toHaveLength(1);
    const paneId = splitView.panes[0].id;

    rowFor('Reads').click();
    flushSync();
    await vi.waitFor(() => {
      expect(collectionPanes()).toHaveLength(1);
    });
    expect(splitView.panes).toHaveLength(1);
    expect(splitView.activePane?.kind).toBe('collection');

    // Put a second collection in a split pane through the context menu: now
    // two collection panes exist, and clicking the background one activates it
    // instead of creating another.
    rowFor('Notes').dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 12, clientY: 30 }),
    );
    flushSync();
    (document.body.querySelector('[data-testid="collection-split-action"]') as HTMLButtonElement).click();
    flushSync();
    await vi.waitFor(() => {
      expect(collectionPanes()).toHaveLength(2);
      expect(collectionTitles()).toEqual(['Reads', 'Notes']);
    });
    expect(splitView.panes).toHaveLength(2);
    expect(splitView.activePane?.kind).toBe('collection');

    const loadsBefore = mock().invocations.filter((i) => i.cmd === 'collection_load').length;
    rowFor('Reads').click();
    flushSync();
    await vi.waitFor(() => {
      expect(splitView.activePaneId).toBe(paneId);
    });
    // The existing pane activated: no new pane and no reload of either.
    expect(collectionPanes()).toHaveLength(2);
    expect(splitView.panes).toHaveLength(2);
    expect(mock().invocations.filter((i) => i.cmd === 'collection_load').length).toBe(loadsBefore);

    unmount(instance);
  });

  /** Open a collection in a new pane through its context menu action. */
  function openInSplit(row: HTMLButtonElement): void {
    row.dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 12, clientY: 30 }),
    );
    flushSync();
    (document.body.querySelector('[data-testid="collection-split-action"]') as HTMLButtonElement).click();
    flushSync();
  }

  it('reports the pane cap in the toast and adds no collection pane beyond it', async () => {
    seedCollections();
    scriptCollections();
    const instance = await mountChat();

    // Start with a single chat pane: split views bring the layout to the cap.
    rowFor('Reads').click();
    flushSync();
    await vi.waitFor(() => expect(collectionPanes()).toHaveLength(1));
    openInSplit(rowFor('Notes'));
    await vi.waitFor(() => expect(collectionPanes()).toHaveLength(2));
    openInSplit(rowFor('Third'));
    await vi.waitFor(() => {
      expect(collectionPanes()).toHaveLength(3);
      expect(collectionTitles()).toEqual(['Reads', 'Notes', 'Third']);
    });
    expect(splitView.panes).toHaveLength(3);

    // A fourth pane is refused by the cap, reported in the toast.
    openInSplit(rowFor('Fourth'));
    await vi.waitFor(() => {
      expect(document.body.querySelector('[data-testid="split-toast"]')?.textContent).toBe(
        'Split view holds at most 3 panes. Close a pane first.',
      );
    });
    expect(collectionPanes()).toHaveLength(3);
    expect(splitView.panes).toHaveLength(3);

    unmount(instance);
  });

  it('closes one collection pane without affecting the other panes', async () => {
    seedCollections();
    scriptCollections();
    const instance = await mountChat();

    rowFor('Reads').click();
    flushSync();
    await vi.waitFor(() => expect(collectionPanes()).toHaveLength(1));
    openInSplit(rowFor('Notes'));
    await vi.waitFor(() => {
      expect(collectionPanes()).toHaveLength(2);
      expect(collectionPanes()[1].querySelector('[data-testid="collection-entry"]')).not.toBeNull();
    });
    expect(splitView.panes.map((p) => p.kind)).toEqual(['collection', 'collection']);

    const close = collectionPanes()[0].querySelector('[data-testid="pane-close"]') as HTMLButtonElement;
    expect(close).not.toBeNull();
    close.click();
    flushSync();

    expect(collectionPanes()).toHaveLength(1);
    expect(collectionTitles()).toEqual(['Notes']);
    expect(splitView.panes).toHaveLength(1);
    expect(document.body.querySelectorAll('[data-testid="chat-pane"]')).toHaveLength(0);

    unmount(instance);
  });

  it('shows a clear error state when a restored collection no longer exists', async () => {
    seedCollections();
    // A v3 layout whose collection is gone: collection_load rejects with the
    // backend's NOT_FOUND command error.
    localStorage.setItem(
      SPLIT_VIEW_STORAGE_KEY,
      JSON.stringify({
        version: 3,
        panes: [{ kind: 'chat', threadId: '' }, { kind: 'collection', collectionId: 'col-gone' }],
        activeIndex: 1,
        widths: [600, 600],
        sidebarCollapsed: false,
      }),
    );
    mock().respondWith('collection_load', () => {
      throw { code: 'not_found', message: 'collection not found: col-gone' };
    });
    const container = document.createElement('div');
    document.body.innerHTML = '';
    document.body.appendChild(container);
    const instance = mount(ChatScreen, { target: container });
    flushSync();
    await vi.waitFor(() => {
      expect(document.body.querySelector('[data-testid="collection-error"]')).not.toBeNull();
    });

    expect(document.body.querySelector('[data-testid="collection-error-reason"]')?.textContent).toBe(
      'collection not found: col-gone',
    );
    expect(
      document.body.querySelector('[data-testid="collection-error-hint"]')?.textContent,
    ).toContain('deleted');
    // The chat pane survived and the pane has a Retry.
    expect(document.body.querySelectorAll('[data-testid="chat-pane"]')).toHaveLength(1);
    expect(document.body.querySelector('[data-testid="collection-retry"]')).not.toBeNull();

    unmount(instance);
  });

  it('reloads the pane snapshot when a forward lands in the shown collection', async () => {
    seedCollections();
    let stored = STORED;
    mock()
      .respondWith('collection_load', () => stored)
      .respondWith('collection_save', (raw) => {
        const args = raw as { collection: StoredCollection };
        stored = args.collection;
        return { ...META, entryCount: stored.messages.length };
      });
    const instance = await mountChat();

    rowFor('Reads').click();
    flushSync();
    await vi.waitFor(() => expect(collectionPanes()).toHaveLength(1));
    await vi.waitFor(() =>
      expect(
        collectionPanes()[0].querySelectorAll('[data-testid="collection-entry"]'),
      ).toHaveLength(1),
    );

    await collections.addEntry('col-1', {
      ...STORED.messages[0],
      id: 'e2',
      message: { ...STORED.messages[0].message, id: 'm2', content: 'Fresh forward' },
    });
    flushSync();

    await vi.waitFor(() =>
      expect(
        collectionPanes()[0].querySelectorAll('[data-testid="collection-entry"]'),
      ).toHaveLength(2),
    );
    expect(collectionPanes()[0].textContent).toContain('Fresh forward');
    expect(splitView.panes).toHaveLength(1);

    unmount(instance);
  });

  it('updates the pane title when the collection is renamed', async () => {
    let stored = STORED;
    seedCollections();
    mock()
      .respondWith('collection_load', () => stored)
      .respondWith('collection_save', (raw) => {
        const args = raw as { collection: StoredCollection };
        stored = args.collection;
        return { ...META, title: stored.title };
      });
    const instance = await mountChat();

    rowFor('Reads').click();
    flushSync();
    await vi.waitFor(() => {
      expect(collectionPanes()).toHaveLength(1);
      expect(collectionPanes()[0].querySelector('[data-testid="collection-entry"]')).not.toBeNull();
    });
    expect(collectionTitles()).toEqual(['Reads']);

    await collections.rename('col-1', 'Renamed');
    flushSync();

    await vi.waitFor(() => expect(collectionTitles()).toEqual(['Renamed']));
    expect(splitView.panes).toHaveLength(1);

    unmount(instance);
  });

  it('restores a lone collection pane without a chat pane and keeps the sidebar usable', async () => {
    seedCollections();
    scriptCollections();
    mock().respond('thread_list', [
      { id: 'thread-a', title: 'Chat A', createdAt: 0, updatedAt: 0, messageCount: 0 },
    ]);
    mock().respond('thread_load', {
      id: 'thread-a',
      title: 'Chat A',
      createdAt: 0,
      messages: [],
      lastModel: null,
    });
    // The layout a click on a collection leaves behind: one collection pane,
    // no chat pane.
    localStorage.setItem(
      SPLIT_VIEW_STORAGE_KEY,
      JSON.stringify({
        version: 3,
        panes: [{ kind: 'collection', collectionId: 'col-1' }],
        activeIndex: 0,
        widths: [900],
        sidebarCollapsed: false,
      }),
    );
    const container = document.createElement('div');
    document.body.innerHTML = '';
    document.body.appendChild(container);
    const instance = mount(ChatScreen, { target: container });
    flushSync();
    await vi.waitFor(() => {
      expect(collectionPanes()).toHaveLength(1);
      expect(collectionPanes()[0].querySelector('[data-testid="collection-entry"]')).not.toBeNull();
    });
    // Still a single collection pane: the restore appended no chat pane.
    expect(splitView.panes).toHaveLength(1);
    expect(splitView.chatPanes()).toHaveLength(0);
    // The sidebar is rendered from a stand-in chat and lists the thread.
    expect(document.body.querySelector('aside.sidebar')).not.toBeNull();
    const threadRow = document.body.querySelector('[data-testid="thread-item"]') as HTMLButtonElement;
    expect(threadRow).not.toBeNull();
    expect(threadRow.textContent).toContain('Chat A');

    // Clicking the thread opens it in a new chat pane (the layout had none):
    // the collection stays and the sidebar stays usable.
    threadRow.click();
    flushSync();
    await vi.waitFor(() => {
      expect(document.body.querySelectorAll('[data-testid="chat-pane"]')).toHaveLength(1);
    });
    expect(splitView.panes.map((p) => p.kind)).toEqual(['collection', 'chat']);
    expect(document.body.querySelector('aside.sidebar')).not.toBeNull();

    unmount(instance);
  });

  it('opens a thread from the sidebar search when the only pane is a collection', async () => {
    seedCollections();
    scriptCollections();
    mock().respond('thread_list', [
      { id: 'thread-a', title: 'Chat A', createdAt: 0, updatedAt: 0, messageCount: 0 },
    ]);
    mock().respond('thread_load', {
      id: 'thread-a',
      title: 'Chat A',
      createdAt: 0,
      messages: [],
      lastModel: null,
    });
    const container = document.createElement('div');
    document.body.innerHTML = '';
    document.body.appendChild(container);
    const instance = mount(ChatScreen, { target: container });
    flushSync();
    await vi.waitFor(() => {
      expect(document.body.querySelector('aside.sidebar')).not.toBeNull();
      expect(document.body.querySelector('[data-testid="collection-item"]')).not.toBeNull();
    });
    // Convert the single chat pane into a collection pane: no chat pane left.
    rowFor('Reads').click();
    flushSync();
    await vi.waitFor(() => expect(collectionPanes()).toHaveLength(1));
    expect(splitView.chatPanes()).toHaveLength(0);

    (document.body.querySelector('[data-testid="search-threads"]') as HTMLButtonElement).click();
    flushSync();
    const result = document.body.querySelector('[data-testid="search-result"]') as HTMLButtonElement;
    expect(result).not.toBeNull();
    expect(result.textContent).toContain('Chat A');
    result.click();
    flushSync();
    await vi.waitFor(() => {
      expect(document.body.querySelectorAll('[data-testid="chat-pane"]')).toHaveLength(1);
      expect(splitView.activePane?.kind).toBe('chat');
    });
    // The thread opened in a new chat pane through the split view.
    expect(splitView.panes.map((p) => p.kind)).toEqual(['collection', 'chat']);

    unmount(instance);
  });

  it('starts a new chat from the sidebar when the only pane is a collection', async () => {
    seedCollections();
    const instance = await mountChat();

    rowFor('Reads').click();
    flushSync();
    await vi.waitFor(() => expect(collectionPanes()).toHaveLength(1));
    expect(splitView.chatPanes()).toHaveLength(0);

    (document.body.querySelector('[data-testid="new-chat"]') as HTMLButtonElement).click();
    flushSync();

    // No chat pane existed, so a fresh chat pane joins the layout and becomes
    // the active one; the collection stays visible.
    expect(splitView.panes.map((p) => p.kind)).toEqual(['collection', 'chat']);
    expect(splitView.activePane?.kind).toBe('chat');
    expect(document.body.querySelectorAll('[data-testid="chat-pane"]')).toHaveLength(1);
    expect(collectionPanes()).toHaveLength(1);

    unmount(instance);
  });

  it('turns a lone collection pane of a deleted collection back into a chat pane', async () => {
    seedCollections();
    const instance = await mountChat();

    rowFor('Reads').click();
    flushSync();
    await vi.waitFor(() => expect(collectionPanes()).toHaveLength(1));
    // The single chat pane was converted: one collection pane, no chat.
    expect(splitView.panes).toHaveLength(1);
    expect(splitView.chatPanes()).toHaveLength(0);

    mock().respond('collection_delete', true);
    await collections.remove('col-1');
    flushSync();

    // A lone pane cannot be closed (the close button is hidden): it becomes a
    // fresh blank chat pane instead of staying a dead end.
    expect(collectionPanes()).toHaveLength(0);
    expect(splitView.paneOfCollection('col-1')).toBeNull();
    expect(splitView.panes).toHaveLength(1);
    expect(splitView.panes[0].kind).toBe('chat');
    expect(document.body.querySelectorAll('[data-testid="chat-pane"]')).toHaveLength(1);
    // The sidebar is still usable.
    expect(document.body.querySelector('aside.sidebar')).not.toBeNull();

    unmount(instance);
  });
});

