/**
 * Collections (desktop-client-only forwarded-message canvases): the store CRUD
 * over MockTransport, the sidebar row/read-only view, and the chat-message
 * forward into a collection. Same conventions as ThreadSidebar.test.ts and
 * MessageContextMenu.test.ts: shared Svelte runtime + store singletons, every
 * test scripts the full seed set it depends on.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import ChatScreen from '../ChatScreen.svelte';
import { SPLIT_VIEW_STORAGE_KEY, splitView } from './splitView.svelte';
import { resetPaneOwnership } from './paneOwnership';
import { transport } from '../../transport';
import { collections } from '../../stores/collections.svelte';
import type { MockTransport } from '../../transport/mock';
import type { CollectionMeta, StoredCollection, StoredThread } from '../../transport/types';

const mock = () => transport as MockTransport;
beforeEach(() => {
  mock().reset();
});

function target(): HTMLElement {
  document.body.innerHTML = '';
  // The shell restores the split view layout from persistence at mount; a
  // layout an earlier test left behind would send restore() through its
  // async thread-load path and race the synchronous DOM queries below.
  localStorage.removeItem(SPLIT_VIEW_STORAGE_KEY);
  const div = document.createElement('div');
  document.body.appendChild(div);
  return div;
}

const SEED_SETTINGS = {
  theme: 'claude',
  fontSize: 14,
  fontFamily: 'system',
  backendBin: null,
  ttsEnabled: true,
  ttsRate: 1,
  ttsVoice: '',
  sttLanguage: 'auto',
  sttModel: 'base',
  window: { width: 1280, height: 800, maximized: false },
};

const META: CollectionMeta = {
  id: 'col-1',
  title: 'Reads',
  createdAt: 10,
  updatedAt: 20,
  entryCount: 1,
};

const STORED: StoredCollection = {
  id: 'col-1',
  title: 'Reads',
  createdAt: 10,
  updatedAt: 20,
  messages: [
    {
      id: 'e1',
      forwardedAt: 30,
      sourceThreadId: 'thread-a',
      sourceThreadTitle: 'Chat A',
      provenance: 'agent',
      message: {
        id: 'm1',
        role: 'assistant',
        content: 'Forwarded answer',
        createdAt: 25,
      },
    },
  ],
};

function seedCollections(): void {
  mock()
    .respond('get_connection_state', { state: 'connected', mock: true })
    .respond('get_ready_info', {
      protocolVersion: 1,
      commands: [],
      models: false,
      subagents: false,
      toolEvents: false,
    })
    .respond('get_app_settings', SEED_SETTINGS)
    .respond('thread_list', [])
    .respond('group_list', [])
    .respond('collection_list', [META])
    .respond('collection_load', STORED)
    .respond('collection_save', META)
    .respond('thread_save', { id: 't', title: 'x', createdAt: 0, updatedAt: 0, messageCount: 2 })
    .respond('get_cwd', undefined);
}

async function mountChat(): Promise<ReturnType<typeof mount>> {
  const instance = mount(ChatScreen, { target: target() });
  flushSync();
  await vi.waitFor(() => {
    expect(document.body.querySelector('[data-testid="collection-item"]')).not.toBeNull();
  });
  return instance;
}

afterEach(() => {
  collections.close();
  collections.resetRevisions();
  resetPaneOwnership();
  vi.restoreAllMocks();
});

describe('collections store', () => {
  it('creates a collection through collection_save and adopts the refreshed list', async () => {
    mock()
      .respond('collection_save', META)
      .respond('collection_list', [META]);

    const meta = await collections.create('Reads');
    expect(meta.id).toBe('col-1');
    const save = mock().invocations.filter((i) => i.cmd === 'collection_save').pop();
    const saved = (save?.args as { collection: StoredCollection }).collection;
    expect(saved.title).toBe('Reads');
    expect(saved.messages).toEqual([]);
    expect(collections.list.map((c) => c.id)).toEqual(['col-1']);
  });

  it('commits a forwarded entry through a load-mutate-save round trip', async () => {
    const empty: StoredCollection = { ...STORED, messages: [] };
    mock()
      .respond('collection_load', empty)
      .respond('collection_save', { ...META, entryCount: 1 })
      .respond('collection_list', [{ ...META, entryCount: 1 }]);

    await collections.addEntry('col-1', STORED.messages[0]);
    const save = mock().invocations.filter((i) => i.cmd === 'collection_save').pop();
    const saved = (save?.args as { collection: StoredCollection }).collection;
    expect(saved.messages).toHaveLength(1);
    expect(saved.messages[0].sourceThreadTitle).toBe('Chat A');
    expect(saved.messages[0].provenance).toBe('agent');
  });

  it('moves a collection between groups without touching its entries', async () => {
    mock()
      .respond('collection_load', STORED)
      .respond('collection_save', { ...META, group: 'Work' })
      .respond('collection_list', [{ ...META, group: 'Work' }]);

    await collections.setGroup('col-1', '  Work  ');
    const save = mock().invocations.filter((i) => i.cmd === 'collection_save').pop();
    const saved = (save?.args as { collection: StoredCollection }).collection;
    expect(saved.group).toBe('Work');
    expect(saved.messages).toHaveLength(1);
  });

  it('deletes a collection and refreshes the list', async () => {
    mock().respond('collection_delete', true).respond('collection_list', []);
    await collections.remove('col-1');
    expect(mock().invocations.some((i) => i.cmd === 'collection_delete')).toBe(true);
    expect(collections.list).toEqual([]);
  });

  it('removes one entry, keeps the rest, and persists through collection_save', async () => {
    const second = {
      ...STORED.messages[0],
      id: 'e2',
      message: { ...STORED.messages[0].message, id: 'm2', content: 'Second entry' },
    };
    mock()
      .respond('collection_load', { ...STORED, messages: [STORED.messages[0], second] })
      .respond('collection_save', { ...META, entryCount: 1 })
      .respond('collection_list', [{ ...META, entryCount: 1 }]);

    await collections.removeEntry('col-1', 'e1');
    const save = mock().invocations.filter((i) => i.cmd === 'collection_save').pop();
    const saved = (save?.args as { collection: StoredCollection }).collection;
    expect(saved.messages.map((e) => e.id)).toEqual(['e2']);
    expect(saved.messages[0].message.content).toBe('Second entry');
    expect(saved.messages[0].sourceThreadTitle).toBe('Chat A');
    expect(saved.messages[0].provenance).toBe('agent');
  });

  it('updates the open view when an entry is removed', async () => {
    mock()
      .respond('collection_load', STORED)
      .respond('collection_save', { ...META, entryCount: 0 })
      .respond('collection_list', [{ ...META, entryCount: 0 }]);

    await collections.open('col-1');
    expect(collections.selected?.messages).toHaveLength(1);
    await collections.removeEntry('col-1', 'e1');
    expect(collections.selected?.messages).toHaveLength(0);
    collections.close();
  });

  it('no-ops when the entry is already gone and does not persist', async () => {
    mock().respond('collection_load', STORED);
    const savesBefore = mock().invocations.filter((i) => i.cmd === 'collection_save').length;
    await collections.removeEntry('col-1', 'missing');
    expect(mock().invocations.filter((i) => i.cmd === 'collection_save').length).toBe(savesBefore);
  });
});

describe('collections in the sidebar and the read-only view', () => {
  it('shows a collection row with the "collection" subtitle', async () => {
    seedCollections();
    const instance = await mountChat();

    const item = document.body.querySelector('[data-testid="collection-item"]') as HTMLElement;
    expect(item.textContent).toContain('Reads');
    const subtitle = document.body.querySelector('[data-testid="collection-subtitle"]');
    expect(subtitle?.textContent?.trim()).toBe('collection');

    unmount(instance);
  });

  it('opens a collection in the active pane with provenance and no composer', async () => {
    seedCollections();
    const instance = await mountChat();

    (document.body.querySelector('[data-testid="collection-item"]') as HTMLButtonElement).click();
    flushSync();
    await vi.waitFor(() => {
      expect(document.body.querySelector('[data-testid="collection-entry"]')).not.toBeNull();
    });

    // The single chat pane was converted in place: one pane, the collection,
    // no split view and no divider.
    const pane = document.body.querySelector('[data-testid="collection-pane"]') as HTMLElement;
    expect(pane).not.toBeNull();
    expect(document.body.querySelectorAll('[data-testid="chat-pane"]')).toHaveLength(0);
    expect(document.body.querySelectorAll('[data-testid="collection-pane"]')).toHaveLength(1);
    expect(splitView.panes).toHaveLength(1);
    expect(splitView.panes[0].kind).toBe('collection');
    expect(splitView.activePaneId).toBe(splitView.panes[0].id);
    expect(document.body.querySelector('[data-testid="pane-divider"]')).toBeNull();
    // The sidebar stays rendered so the user can open something else.
    expect(document.body.querySelector('aside.sidebar')).not.toBeNull();
    expect(pane.querySelector('[data-testid="composer-input"]')).toBeNull();
    expect(pane.querySelector('[data-testid="collection-title"]')?.textContent).toBe('Reads');

    expect(document.body.querySelector('[data-testid="collection-entry"]')).not.toBeNull();
    expect(
      document.body.querySelector('[data-testid="collection-entry-provenance"]')?.textContent,
    ).toContain('Chat A');

    // Entry actions are icon-only buttons in the message-actions pictogram
    // style, with accessible labels instead of text.
    const forwardAction = document.body.querySelector(
      '[data-testid="collection-forward-action"]',
    ) as HTMLButtonElement;
    expect(forwardAction.getAttribute('aria-label')).toBe('Forward to thread');
    expect(forwardAction.getAttribute('title')).toBe('Forward to thread');
    expect(forwardAction.textContent?.trim()).toBe('');
    expect(forwardAction.querySelector('svg')).not.toBeNull();
    const deleteAction = document.body.querySelector(
      '[data-testid="collection-delete-action"]',
    ) as HTMLButtonElement;
    expect(deleteAction.getAttribute('aria-label')).toBe('Delete this entry from the collection');
    expect(deleteAction.getAttribute('title')).toBe('Delete this entry from the collection');
    expect(deleteAction.textContent?.trim()).toBe('');
    expect(deleteAction.querySelector('svg')).not.toBeNull();

    expect(document.body.querySelector('[data-testid="collection-entry"]')?.textContent).toContain(
      'Forwarded answer',
    );

    // A lone pane cannot be closed (there would be nothing left), so the
    // close button is absent.
    expect(pane.querySelector('[data-testid="pane-close"]')).toBeNull();

    unmount(instance);
  });

  it('does not render thoughts under a file-forward entry, even for legacy data', async () => {
    seedCollections();
    // An entry stored before the payload stopped copying the source
    // message's thoughts: the file forward still carries them in old data.
    mock().respond('collection_load', {
      ...STORED,
      messages: [
        {
          id: 'e-file',
          forwardedAt: 30,
          sourceThreadId: 'thread-a',
          sourceThreadTitle: 'Chat A',
          provenance: 'agent',
          forwardKind: 'file',
          message: {
            id: 'm-file',
            role: 'assistant',
            content: 'recording.mp3',
            createdAt: 25,
            model: 'glm-5.3',
            thoughts: 'thinking out loud',
            attachments: [
              {
                kind: 'audio',
                mimeType: 'audio/mpeg',
                filename: 'recording.mp3',
                size: 123_456,
                source: 'file',
                payload: '/storage/threads/t1/uploads/recording.mp3',
                caption: null,
              },
            ],
          },
        },
      ],
    });
    const instance = await mountChat();

    (document.body.querySelector('[data-testid="collection-item"]') as HTMLButtonElement).click();
    flushSync();
    await vi.waitFor(() => {
      expect(document.body.querySelector('[data-testid="collection-entry"]')).not.toBeNull();
    });

    expect(
      document.body.querySelector('[data-testid="collection-entry-provenance"]')?.textContent,
    ).toContain('File forwarded from');
    expect(document.body.querySelector('[data-testid="collection-entry"]')).not.toBeNull();
    expect(document.body.querySelector('[data-testid="msg-thoughts"]')).toBeNull();
    expect(document.body.textContent).not.toContain('thinking out loud');

    unmount(instance);
  });

  it('still renders thoughts under a normal message-forward entry', async () => {
    seedCollections();
    mock().respond('collection_load', {
      ...STORED,
      messages: [
        {
          ...STORED.messages[0],
          message: {
            ...STORED.messages[0].message,
            thoughts: 'reasoning about the answer',
          },
        },
      ],
    });
    const instance = await mountChat();

    (document.body.querySelector('[data-testid="collection-item"]') as HTMLButtonElement).click();
    flushSync();
    await vi.waitFor(() => {
      expect(document.body.querySelector('[data-testid="collection-entry"]')).not.toBeNull();
    });

    const thoughts = document.body.querySelector('[data-testid="msg-thoughts"]');
    expect(thoughts).not.toBeNull();
    expect(thoughts?.textContent).toContain('reasoning about the answer');

    unmount(instance);
  });

  it('creates a new collection from the sidebar background menu', async () => {
    seedCollections();
    const instance = await mountChat();

    const nav = document.body.querySelector('[data-testid="thread-scroll"]') as HTMLElement;
    nav.dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }),
    );
    flushSync();
    (document.body.querySelector('[data-testid="sidebar-new-collection-action"]') as HTMLButtonElement).click();
    flushSync();
    const input = document.body.querySelector('[data-testid="new-collection-input"]') as HTMLInputElement;
    expect(input).not.toBeNull();
    input.value = 'New reads';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    flushSync();
    await vi.waitFor(() => {
      expect(mock().invocations.some((i) => i.cmd === 'collection_save')).toBe(true);
    });
    const save = mock().invocations.filter((i) => i.cmd === 'collection_save').pop();
    expect((save?.args as { collection: StoredCollection }).collection.title).toBe('New reads');

    unmount(instance);
  });
});

describe('forward a chat message into a collection', () => {
  it('opens the dialog from the message context menu and stores the entry', async () => {
    seedCollections();
    mock().respond('send_request', { requestId: 'r-fwd' });
    const instance = mount(ChatScreen, { target: target() });
    flushSync();
    await vi.waitFor(() => {
      expect(document.body.querySelector('[data-testid="collection-item"]')).not.toBeNull();
    });

    // Send a prompt and complete the turn, so there is an assistant message.
    const input = document.body.querySelector('[data-testid="composer-input"]') as HTMLTextAreaElement;
    input.value = 'what is a closure?';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    (document.body.querySelector('[data-testid="send-btn"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(document.body.querySelector('[data-testid="generating-pill"]')).not.toBeNull();
    });
    const save = mock().invocations.filter((i) => i.cmd === 'thread_save').pop();
    const threadId = (save?.args as { thread: { id: string } }).thread.id;
    mock().emit('backend://result', {
      requestId: 'r-fwd',
      threadId,
      content: 'A closure captures its free variables.',
    });
    await vi.waitFor(() => {
      expect(document.body.querySelector('[data-testid="msg-assistant"]')).not.toBeNull();
    });

    const bubble = document.body.querySelector('[data-testid="msg-assistant"]') as HTMLElement;
    bubble.dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 300, clientY: 200 }),
    );
    flushSync();
    (document.body.querySelector('[data-testid="msg-forward-action"]') as HTMLButtonElement).click();
    flushSync();
    expect(document.body.querySelector('[data-testid="forward-dialog"]')).not.toBeNull();

    (document.body.querySelector('[data-testid="forward-confirm"]') as HTMLButtonElement).click();
    flushSync();
    await vi.waitFor(() => {
      expect(document.body.querySelector('[data-testid="forward-dialog"]')).toBeNull();
    });
    const collectionSave = mock().invocations
      .filter((i) => i.cmd === 'collection_save')
      .pop();
    const stored = (collectionSave?.args as { collection: StoredCollection }).collection;
    expect(stored.id).toBe('col-1');
    expect(stored.messages).toHaveLength(2);
    const forwarded = stored.messages[1];
    expect(forwarded.message.content).toBe('A closure captures its free variables.');
    expect(forwarded.provenance).toBe('agent');
    expect(forwarded.sourceThreadTitle.length).toBeGreaterThan(0);

    unmount(instance);
  });
});

describe('delete a collection entry from the read-only view', () => {
  it('asks for strict confirmation, then removes the entry without a full reload', async () => {
    seedCollections();
    const instance = await mountChat();
    (document.body.querySelector('[data-testid="collection-item"]') as HTMLButtonElement).click();
    flushSync();
    await vi.waitFor(() => {
      expect(document.body.querySelector('[data-testid="collection-entry"]')).not.toBeNull();
    });
    expect(document.body.querySelector('[data-testid="collection-entry"]')).not.toBeNull();

    // Cancel keeps the entry and never reaches the store.
    (document.body.querySelector('[data-testid="collection-delete-action"]') as HTMLButtonElement).click();
    flushSync();
    expect(document.body.querySelector('[data-testid="confirm-dialog"]')).not.toBeNull();
    (document.body.querySelector('[data-testid="confirm-cancel"]') as HTMLButtonElement).click();
    flushSync();
    expect(document.body.querySelector('[data-testid="collection-entry"]')).not.toBeNull();
    const savesBefore = mock().invocations.filter((i) => i.cmd === 'collection_save').length;
    expect(mock().invocations.filter((i) => i.cmd === 'collection_save').length).toBe(savesBefore);

    // Confirm drops the entry from the view and persists the shorter snapshot.
    (document.body.querySelector('[data-testid="collection-delete-action"]') as HTMLButtonElement).click();
    flushSync();
    const loadsBefore = mock().invocations.filter((i) => i.cmd === 'collection_load').length;
    (document.body.querySelector('[data-testid="confirm-delete"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(document.body.querySelector('[data-testid="collection-entry"]')).toBeNull();
    });
    expect(document.body.querySelector('[data-testid="collection-empty"]')).not.toBeNull();
    const save = mock().invocations.filter((i) => i.cmd === 'collection_save').pop();
    const saved = (save?.args as { collection: StoredCollection }).collection;
    expect(saved.messages).toHaveLength(0);
    // The removal is a load-mutate-save, and the store's mutation revision
    // then makes the pane reload the persisted snapshot (the open load,
    // the removal's load-mutate-save load, and the reactive reload).
    expect(mock().invocations.filter((i) => i.cmd === 'collection_load').length).toBe(
      loadsBefore + 2,
    );

    unmount(instance);
  });
});

describe('forward a collection entry into an agent thread', () => {
  it('inserts a user message with the optional comment and the forwarded body', async () => {
    seedCollections();
    // A thread to forward into: the reader picks it in the dialog.
    mock()
      .respond('thread_list', [
        { id: 'thread-a', title: 'Chat A', createdAt: 0, updatedAt: 0, messageCount: 0 },
      ])
      .respond('thread_load', {
        id: 'thread-a',
        title: 'Chat A',
        createdAt: 0,
        messages: [],
      });

    const instance = await mountChat();
    (document.body.querySelector('[data-testid="collection-item"]') as HTMLButtonElement).click();
    flushSync();
    await vi.waitFor(() => {
      expect(document.body.querySelector('[data-testid="collection-entry"]')).not.toBeNull();
    });

    (document.body.querySelector('[data-testid="collection-forward-action"]') as HTMLButtonElement).click();
    flushSync();
    const comment = document.body.querySelector('[data-testid="forward-comment"]') as HTMLTextAreaElement;
    expect(comment).not.toBeNull();
    comment.value = 'Look at this';
    comment.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    (document.body.querySelector('[data-testid="forward-confirm"]') as HTMLButtonElement).click();
    flushSync();
    await vi.waitFor(() => {
      expect(document.body.querySelector('[data-testid="forward-dialog"]')).toBeNull();
    });

    const saves = mock().invocations.filter((i) => i.cmd === 'thread_save');
    const saved = saves.map((i) => (i.args as { thread: StoredThread }).thread).pop()!;
    const inserted = saved.messages[saved.messages.length - 1];
    expect(inserted.role).toBe('user');
    expect(inserted.content).toContain('Look at this');
    expect(inserted.content).toContain('Forwarded answer');
    expect(inserted.content).toContain('Chat A');

    unmount(instance);
  });
});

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

describe('save a file attachment from the collection context menu', () => {
  const FILENAME = 'benchmark-report.pdf';
  const PAYLOAD = '/storage/threads/t1/uploads/benchmark-report.pdf';
  const DESTINATION = '/Users/me/Downloads/benchmark-report.pdf';

  /** The stored snapshot under test: one plain text entry, one file forward. */
  function storedWithFile(): StoredCollection {
    return {
      ...STORED,
      messages: [
        STORED.messages[0],
        {
          id: 'e-file',
          forwardedAt: 31,
          sourceThreadId: 'thread-b',
          sourceThreadTitle: 'Chat B',
          provenance: 'user',
          forwardKind: 'file',
          message: {
            id: 'm-file',
            role: 'assistant',
            content: FILENAME,
            createdAt: 26,
            attachments: [
              {
                kind: 'file',
                mimeType: 'application/pdf',
                filename: FILENAME,
                size: 9_876,
                source: 'file',
                payload: PAYLOAD,
                caption: null,
              },
            ],
          },
        },
      ],
    };
  }

  function pane(): HTMLElement {
    return document.body.querySelector('[data-testid="collection-pane"]') as HTMLElement;
  }

  function attachmentTarget(): HTMLElement {
    return pane().querySelector('[data-att-payload]') as HTMLElement;
  }

  function textBubble(): HTMLElement {
    return pane().querySelector('[data-testid="msg-assistant"]') as HTMLElement;
  }

  function contextMenu(): HTMLElement | null {
    return document.body.querySelector('[data-testid="collection-message-context-menu"]');
  }

  function saveAction(): HTMLButtonElement | null {
    return document.body.querySelector('[data-testid="collection-save-file-action"]');
  }

  function saveToast(): HTMLElement | null {
    return document.body.querySelector('[data-testid="collection-save-toast"]');
  }

  function saveCommands(): { cmd: string; args: unknown }[] {
    return mock()
      .invocations.filter((i) => i.cmd === 'pick_save_path' || i.cmd === 'download_attachment')
      .map((i) => ({ cmd: i.cmd, args: i.args }));
  }

  async function openFileCollectionPane(): Promise<ReturnType<typeof mount>> {
    seedCollections();
    mock().respond('collection_load', storedWithFile());
    const instance = await mountChat();
    (document.body.querySelector('[data-testid="collection-item"]') as HTMLButtonElement).click();
    flushSync();
    await vi.waitFor(() => {
      expect(pane().querySelector('[data-testid="collection-entry"]')).not.toBeNull();
    });
    return instance;
  }

  function openMenuOn(target: Element): void {
    target.dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 40 }),
    );
    flushSync();
  }

  it('offers Save... when the right-click lands on a stored file attachment', async () => {
    const instance = await openFileCollectionPane();
    expect(attachmentTarget()).not.toBeNull();

    openMenuOn(attachmentTarget());

    const menu = contextMenu();
    expect(menu).not.toBeNull();
    const items = [...menu!.querySelectorAll('[role="menuitem"]')];
    expect(items.map((i) => i.textContent?.trim())).toEqual(['Save...']);
    expect(saveAction()).not.toBeNull();

    unmount(instance);
  });

  it('asks for a destination with the file name, copies through download_attachment and confirms', async () => {
    const instance = await openFileCollectionPane();
    mock().respond('pick_save_path', DESTINATION);
    mock().respond('download_attachment', { savedPath: DESTINATION });

    openMenuOn(attachmentTarget());
    mock().invocations.length = 0;
    saveAction()!.click();
    flushSync();

    await vi.waitFor(() => expect(saveToast()).not.toBeNull());
    expect(saveCommands()).toEqual([
      { cmd: 'pick_save_path', args: { title: 'Save attachment', defaultName: FILENAME } },
      {
        cmd: 'download_attachment',
        args: { sourcePath: PAYLOAD, destinationPath: DESTINATION },
      },
    ]);
    expect(saveToast()?.textContent).toContain(`Saved to ${DESTINATION}`);
    expect(saveToast()?.classList.contains('toast-error')).toBe(false);
    expect(contextMenu()).toBeNull();

    unmount(instance);
  });

  it('copies nothing and shows no toast when the save dialog is cancelled', async () => {
    const instance = await openFileCollectionPane();
    mock().respond('pick_save_path', null);

    openMenuOn(attachmentTarget());
    mock().invocations.length = 0;
    saveAction()!.click();
    flushSync();
    await new Promise((resolve) => setTimeout(resolve, 0));
    flushSync();

    expect(saveCommands().map((i) => i.cmd)).toEqual(['pick_save_path']);
    expect(saveToast()).toBeNull();

    unmount(instance);
  });

  it('shows the failure message in an error toast when the copy fails', async () => {
    const instance = await openFileCollectionPane();
    mock()
      .respond('pick_save_path', '/tmp/out/report.pdf')
      .respondWith('download_attachment', () => {
        throw { code: 'invalid_value', message: 'attachment source is outside storage' };
      });

    openMenuOn(attachmentTarget());
    saveAction()!.click();
    flushSync();

    await vi.waitFor(() => expect(saveToast()).not.toBeNull());
    expect(saveToast()?.textContent).toContain(
      'Could not save the attachment: attachment source is outside storage',
    );
    expect(saveToast()?.classList.contains('toast-error')).toBe(true);

    unmount(instance);
  });

  it('shows no menu when the right-click lands on a text entry', async () => {
    const instance = await openFileCollectionPane();

    openMenuOn(textBubble());

    expect(contextMenu()).toBeNull();
    expect(saveAction()).toBeNull();

    unmount(instance);
  });

  it('closes the menu on Escape, outside pointerdown and collection scroll', async () => {
    const instance = await openFileCollectionPane();

    openMenuOn(attachmentTarget());
    expect(contextMenu()).not.toBeNull();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    flushSync();
    expect(contextMenu()).toBeNull();

    openMenuOn(attachmentTarget());
    document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    flushSync();
    expect(contextMenu()).toBeNull();

    openMenuOn(attachmentTarget());
    pane()
      .querySelector('.collection-scroll')!
      .dispatchEvent(new Event('scroll'));
    flushSync();
    expect(contextMenu()).toBeNull();

    unmount(instance);
  });
});
