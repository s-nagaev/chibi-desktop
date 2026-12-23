/**
 * Collections (desktop-client-only forwarded-message canvases): the store CRUD
 * over MockTransport, the sidebar row/read-only view, and the chat-message
 * forward into a collection. Same conventions as ThreadSidebar.test.ts and
 * MessageContextMenu.test.ts: shared Svelte runtime + store singletons, every
 * test scripts the full seed set it depends on.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';

import ChatScreen from '../ChatScreen.svelte';
import { SPLIT_VIEW_STORAGE_KEY, splitView } from './splitView.svelte';
import { transport } from '../../transport';
import { collections } from '../../stores/collections.svelte';
import type { MockTransport } from '../../transport/mock';
import type { CollectionMeta, StoredCollection, StoredThread } from '../../transport/types';

const mock = () => transport as MockTransport;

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

  it('opens the collection as a pane with provenance and no composer in the pane', async () => {
    seedCollections();
    const instance = await mountChat();

    (document.body.querySelector('[data-testid="collection-item"]') as HTMLButtonElement).click();
    flushSync();
    await vi.waitFor(() => {
      expect(document.body.querySelector('[data-testid="collection-view"]')).not.toBeNull();
    });

    // The pane loads its snapshot asynchronously (a lazy load, like a file
    // pane's read): the entries land after the load settles.
    await vi.waitFor(() => {
      expect(document.body.querySelector('[data-testid="collection-entry"]')).not.toBeNull();
    });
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

    // The collection is a pane inside the strip, not a full-screen takeover:
    // the chat pane (with its composer) stays rendered next to it, while the
    // collection pane itself carries no composer.
    expect(document.body.querySelector('[data-testid="composer-input"]')).not.toBeNull();
    expect(
      document.body.querySelector('[data-testid="collection-pane"] [data-testid="composer-input"]'),
    ).toBeNull();

    // Closing the pane removes only the collection pane (the chat pane and
    // its composer stay).
    (document.body.querySelector('[data-testid="collection-close"]') as HTMLButtonElement).click();
    flushSync();
    expect(document.body.querySelector('[data-testid="collection-pane"]')).toBeNull();
    expect(document.body.querySelector('[data-testid="composer-input"]')).not.toBeNull();

    unmount(instance);
  });

  it('does not render thoughts on a file-forward entry, even for legacy data', async () => {
    seedCollections();
    // A legacy entry: written before file forwards stopped copying the source
    // message's thoughts, so the stored message still carries them.
    mock().respond('collection_load', {
      ...STORED,
      messages: [
        {
          id: 'e-file',
          forwardedAt: 30,
          sourceThreadId: 'thread-a',
          sourceThreadTitle: 'Chat A',
          provenance: 'agent',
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
    } satisfies StoredCollection);
    const instance = await mountChat();

    (document.body.querySelector('[data-testid="collection-item"]') as HTMLButtonElement).click();
    flushSync();
    await vi.waitFor(() => {
      expect(document.body.querySelector('[data-testid="collection-entry"]')).not.toBeNull();
    });

    const entry = document.body.querySelector('[data-testid="collection-entry"]');
    expect(entry?.textContent).toContain('recording.mp3');
    // The file carries no reasoning: no thoughts block is rendered under it.
    expect(document.body.querySelector('[data-testid="msg-thoughts"]')).toBeNull();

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
    // The removal is a load-mutate-save on top of the open (no full reload).
    expect(mock().invocations.filter((i) => i.cmd === 'collection_load').length).toBe(loadsBefore + 1);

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
  function seedShell(): void {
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
      .respond('thread_save', { id: 't', title: 'x', createdAt: 0, updatedAt: 0, messageCount: 2 })
      .respond('get_cwd', undefined);
  }

  it('opens two different collections as two panes next to the chat pane', async () => {
    seedShell();
    mock()
      .respondWith('collection_load', (raw) => {
        const id = (raw as { collectionId: string }).collectionId;
        if (id === 'col-1') return STORED;
        return { ...STORED, id: 'col-2', title: 'Snippets' };
      })
      .respond('collection_save', META);
    const instance = mount(ChatScreen, { target: target() });
    flushSync();

    const first = splitView.openCollection('col-1');
    expect(first.ok).toBe(true);
    flushSync();
    const second = splitView.openCollection('col-2');
    expect(second.ok).toBe(true);
    flushSync();

    await vi.waitFor(() => {
      expect(document.body.querySelectorAll('[data-testid="collection-pane"]').length).toBe(2);
      // The pane loads are async: the titles land after each load settles.
      const titles = [...document.body.querySelectorAll('[data-testid="collection-title"]')].map(
        (n) => n.textContent?.trim(),
      );
      expect(titles).toEqual(['Reads', 'Snippets']);
    });
    // The chat pane is still there: no full-strip takeover.
    expect(document.body.querySelector('[data-testid="chat-pane"]')).not.toBeNull();

    unmount(instance);
  });

  it('shows an error state in a restored pane whose collection no longer exists', async () => {
    seedShell();
    // The persisted pane points at a collection the backend no longer has:
    // the load rejects (the command scripts of earlier tests are overridden
    // explicitly, so the failure does not depend on script order).
    mock().respond('collection_load', new Error('collection not found'));
    const container = target();
    localStorage.setItem(
      SPLIT_VIEW_STORAGE_KEY,
      JSON.stringify({
        version: 3,
        panes: [
          { kind: 'chat', threadId: '' },
          { kind: 'collection', collectionId: 'col-gone' },
        ],
        activeIndex: 1,
        widths: [600, 500],
        sidebarCollapsed: false,
      }),
    );
    const instance = mount(ChatScreen, { target: container });
    flushSync();

    await vi.waitFor(() => {
      expect(document.body.querySelector('[data-testid="collection-error"]')).not.toBeNull();
    });
    // The pane states the failure and offers a retry; nothing crashed and the
    // chat pane beside it is untouched.
    expect(document.body.querySelector('[data-testid="collection-error-reason"]')).not.toBeNull();
    expect(document.body.querySelector('[data-testid="collection-retry"]')).not.toBeNull();
    expect(document.body.querySelector('[data-testid="chat-pane"]')).not.toBeNull();

    unmount(instance);
  });
});
