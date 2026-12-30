/**
 * Saving a file attachment out of a collection pane through the collection
 * context menu: the menu offering Save..., the destination dialog, the copy
 * through download_attachment with its toast, the cancel and failure paths,
 * and the menu closing rules. UI-level over MockTransport.
 */

import { flushSync, mount, unmount } from 'svelte';
import { describe, expect, it, vi } from 'vitest';

import type { StoredCollection } from '../../transport/types';
import { STORED, mountChat, mock, seedCollections } from './collectionsTestSupport';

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
