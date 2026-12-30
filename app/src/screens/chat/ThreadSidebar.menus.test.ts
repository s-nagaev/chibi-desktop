/**
 * Sidebar context menu flows: deletion happens only after the confirm dialog
 * and inline rename persists to the store and the backend. UI-level over
 * MockTransport, same conventions as ChatScreen.test.ts: shared Svelte
 * runtime + store singletons, every test scripts the full seed set it
 * depends on.
 */

import { flushSync, unmount } from 'svelte';
import { describe, expect, it, vi } from 'vitest';

import {
  meta,
  mock,
  mountChat,
  openThread,
  republish,
  row,
  seed,
  stored,
} from './threadSidebarTestSupport';

describe('ThreadSidebar deletion via the context menu', () => {
  function contextMenu(rowEl: Element): void {
    rowEl.dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 12, clientY: 30 }),
    );
    flushSync();
  }

  it('renders no delete button on the rows in any state', async () => {
    seed();

    const instance = await mountChat();
    await republish([meta('t-no-del', 2), meta('t-still', 1)]);

    expect(document.body.querySelector('[data-testid="thread-delete"]')).toBeNull();
    expect(document.body.querySelector('.thread-delete')).toBeNull();
    // Hover styles are gone too: no rule steps the flags aside for a button
    // that no longer exists.
    const styles = [...document.styleSheets].flatMap((sheet) => {
      try {
        return [...(sheet.cssRules as CSSRuleList)];
      } catch {
        return [];
      }
    });
    expect(styles.some((r) => r.cssText.includes('.thread-delete'))).toBe(false);

    unmount(instance);
  });

  it('deletes a thread from the context menu only after the confirm click', async () => {
    seed();
    mock().respond('thread_delete', true);
    // The invocations log is a file-wide singleton: assert against a baseline.
    const delBaseline = mock().invocations.filter((i) => i.cmd === 'thread_delete').length;

    const instance = await mountChat();
    await republish([meta('t-menu-del', 2)]);

    contextMenu(row('t-menu-del'));
    const menu = document.body.querySelector('[data-testid="thread-context-menu"]');
    expect(menu).not.toBeNull();
    (
      document.body.querySelector('[data-testid="thread-delete-action"]') as HTMLButtonElement
    ).click();
    flushSync();

    // The first click only opens the confirmation dialog.
    expect(mock().invocations.filter((i) => i.cmd === 'thread_delete')).toHaveLength(delBaseline);
    expect(document.body.querySelector('[data-testid="confirm-dialog"]')).not.toBeNull();

    // After the delete the store refreshes thread_list; script it empty so
    // the sidebar update is observable.
    mock().respond('thread_list', []);
    (document.body.querySelector('[data-testid="confirm-delete"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      const deletes = mock().invocations.filter((i) => i.cmd === 'thread_delete');
      expect(deletes.length).toBe(delBaseline + 1);
      expect((deletes[deletes.length - 1].args as { threadId: string }).threadId).toBe(
        't-menu-del',
      );
      expect(document.body.querySelector('[data-testid="thread-item"]')).toBeNull();
    });

    unmount(instance);
  });

  it('cancels the context-menu delete and keeps the thread', async () => {
    seed();
    // The invocations log is a file-wide singleton: assert against a baseline.
    const delBaseline = mock().invocations.filter((i) => i.cmd === 'thread_delete').length;

    const instance = await mountChat();
    await republish([meta('t-menu-keep', 1)]);

    contextMenu(row('t-menu-keep'));
    (
      document.body.querySelector('[data-testid="thread-delete-action"]') as HTMLButtonElement
    ).click();
    flushSync();
    expect(document.body.querySelector('[data-testid="confirm-dialog"]')).not.toBeNull();

    (document.body.querySelector('[data-testid="confirm-cancel"]') as HTMLButtonElement).click();
    flushSync();
    expect(document.body.querySelector('[data-testid="confirm-dialog"]')).toBeNull();
    expect(row('t-menu-keep')).toBeDefined();
    expect(mock().invocations.filter((i) => i.cmd === 'thread_delete')).toHaveLength(delBaseline);

    unmount(instance);
  });
});

describe('ThreadSidebar inline rename', () => {
  function contextMenu(rowEl: Element): void {
    rowEl.dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 12, clientY: 30 }),
    );
    flushSync();
  }

  it('persists a background rename to the store and the backend', async () => {
    seed();
    const instance = await mountChat();
    // Rows identify by title in the DOM helpers, so the titles carry the ids.
    await republish([meta('t-open', 0), meta('t-bg', 1)]);
    await openThread('t-open', stored('t-open', [{ id: 'm1', content: 'hi' }]));
    mock()
      .respond('thread_load', stored('t-bg', []))
      .respond('thread_save', {
        id: 't-bg', title: 'Renamed', createdAt: 1, updatedAt: 1, messageCount: 0,
      })
      .respond('rename_thread', { requestId: 'rt-bg' });

    // Context menu on the background row, then Rename, then commit.
    contextMenu(row('t-bg'));
    (
      document.body.querySelector('[data-testid="thread-rename-action"]') as HTMLButtonElement
    ).click();
    flushSync();
    const input = document.body.querySelector(
      '[data-testid="thread-rename-input"]',
    ) as HTMLInputElement;
    input.value = 'Renamed';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    flushSync();

    await vi.waitFor(() =>
      expect(mock().invocations.some((i) => i.cmd === 'rename_thread')).toBe(true),
    );
    const call = mock().invocations.filter((i) => i.cmd === 'rename_thread').pop();
    expect(call?.args).toEqual({ threadId: 't-bg', name: 'Renamed' });

    unmount(instance);
  });

  it('sends the backend rename for the open thread through chat.rename', async () => {
    // The invocation log is a file-wide singleton: assert on deltas.
    const renamesBefore = mock().invocations.filter((i) => i.cmd === 'rename_thread').length;
    seed();
    const instance = await mountChat();
    await republish([meta('t-open', 0)]);
    await openThread('t-open', stored('t-open', [{ id: 'm1', content: 'hi' }]));
    mock()
      .respond('thread_save', {
        id: 't-open', title: 'Renamed open', createdAt: 0, updatedAt: 0, messageCount: 1,
      })
      .respond('thread_list', [])
      .respond('rename_thread', { requestId: 'rt-open' });

    contextMenu(row('t-open'));
    (
      document.body.querySelector('[data-testid="thread-rename-action"]') as HTMLButtonElement
    ).click();
    flushSync();
    const input = document.body.querySelector(
      '[data-testid="thread-rename-input"]',
    ) as HTMLInputElement;
    input.value = 'Renamed open';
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
    expect(call?.args).toEqual({ threadId: 't-open', name: 'Renamed open' });

    unmount(instance);
  });
});
