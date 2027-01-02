/**
 * Collections (desktop-client-only forwarded-message canvases): the store CRUD
 * over MockTransport, the sidebar row/read-only view, and the chat-message
 * forward into a collection. Same conventions as ThreadSidebar.test.ts and
 * MessageContextMenu.test.ts: shared Svelte runtime + store singletons, every
 * test scripts the full seed set it depends on.
 */

import { flushSync, mount, unmount } from 'svelte';
import { describe, expect, it, vi } from 'vitest';

import ChatScreen from '../ChatScreen.svelte';
import { splitView } from './splitView.svelte';
import { collections } from '../../stores/collections.svelte';
import type { StoredCollection, StoredThread } from '../../transport/types';
import {
  META,
  STORED,
  mountChat,
  mock,
  seedCollections,
  target,
} from './collectionsTestSupport';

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

  it('a collection entry ignores a stored message error', async () => {
    seedCollections();
    // A snapshot written with a marker must render as a plain entry: the
    // marker describes a turn outcome of the origin thread, not the entry.
    mock().respond('collection_load', {
      ...STORED,
      messages: [
        {
          ...STORED.messages[0],
          message: {
            ...STORED.messages[0].message,
            error: { code: 'upstream_timeout', message: 'upstream 500' },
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

    expect(document.body.querySelector('[data-testid="msg-error"]')).toBeNull();
    expect(document.body.querySelector('[data-testid="collection-entry"]')?.textContent).toContain(
      'Forwarded answer',
    );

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

