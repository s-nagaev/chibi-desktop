import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import ChatScreen from '../ChatScreen.svelte';
import { transport } from '../../transport';
import type { MockTransport } from '../../transport/mock';
import { attachFileDrop, dropHitsComposer, handleDropEvent, openDroppedPaths } from './fileDrop';
import { SPLIT_VIEW_STORAGE_KEY, splitView } from './splitView.svelte';
import { resetPaneOwnership } from './paneOwnership';

const mock = () => transport as MockTransport;

const { getCurrentWebviewMock, onDragDropMock, unlistenMock } = vi.hoisted(() => {
  const unlistenMock = vi.fn();
  const onDragDropMock = vi.fn(async (_handler: (event: { payload: unknown }) => void) => unlistenMock);
  const getCurrentWebviewMock = vi.fn(() => ({ onDragDropEvent: onDragDropMock }));
  return { getCurrentWebviewMock, onDragDropMock, unlistenMock };
});

vi.mock('@tauri-apps/api/webview', () => ({ getCurrentWebview: getCurrentWebviewMock }));

/** Canonical paths of the store's file panes, in pane order. */
function filePaths(): string[] {
  return splitView.panes.flatMap((pane) => (pane.kind === 'file' ? [pane.path] : []));
}

/** The paths passed to `approve_view_file`, in invocation order. */
function approvedPaths(): string[] {
  return mock()
    .invocations.filter((i) => i.cmd === 'approve_view_file')
    .map((i) => (i.args as { path: string }).path);
}

beforeEach(async () => {
  localStorage.removeItem(SPLIT_VIEW_STORAGE_KEY);
  splitView.teardown();
  resetPaneOwnership();
  await splitView.restore();
  mock().invocations.length = 0;
  getCurrentWebviewMock.mockClear();
  onDragDropMock.mockClear();
  unlistenMock.mockClear();
});

describe('openDroppedPaths', () => {
  it('approves every path before opening any pane, in input order', async () => {
    let releaseSecond!: () => void;
    const secondGate = new Promise<void>((resolve) => (releaseSecond = resolve));
    mock().respondWith('approve_view_file', async (raw) => {
      const path = (raw as { path: string }).path;
      if (path === '/tmp/b.md') await secondGate;
      return `/real${path}`;
    });
    const notify = vi.fn();

    const pending = openDroppedPaths(['/tmp/a.ts', '/tmp/b.md'], notify);
    await vi.waitFor(() =>
      expect(approvedPaths()).toEqual(['/tmp/a.ts', '/tmp/b.md']),
    );
    // The second approval is still pending: nothing has been opened yet.
    expect(filePaths()).toEqual([]);

    releaseSecond();
    await expect(pending).resolves.toEqual({
      opened: ['/real/tmp/a.ts', '/real/tmp/b.md'],
      skipped: 0,
    });
    expect(filePaths()).toEqual(['/real/tmp/a.ts', '/real/tmp/b.md']);
    expect(notify).not.toHaveBeenCalled();
  });

  it('opens the survivor and counts a rejected approval as skipped', async () => {
    mock().respondWith('approve_view_file', (raw) => {
      const path = (raw as { path: string }).path;
      if (path === '/tmp/missing.md') throw new Error('not found');
      return path;
    });
    const notify = vi.fn();

    const result = await openDroppedPaths(['/tmp/a.ts', '/tmp/missing.md', '/tmp/b.md'], notify);

    expect(approvedPaths()).toEqual(['/tmp/a.ts', '/tmp/missing.md', '/tmp/b.md']);
    expect(result).toEqual({ opened: ['/tmp/a.ts', '/tmp/b.md'], skipped: 1 });
    expect(filePaths()).toEqual(['/tmp/a.ts', '/tmp/b.md']);
    expect(notify).not.toHaveBeenCalled();
  });

  it('reports the failure and opens nothing when every approval is rejected', async () => {
    mock().respondWith('approve_view_file', () => {
      throw new Error('denied');
    });
    const notify = vi.fn();

    const result = await openDroppedPaths(['/tmp/a.md', '/tmp/b.md'], notify);

    expect(result).toEqual({ opened: [], skipped: 2 });
    expect(filePaths()).toEqual([]);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith('Could not open the dropped files.');
  });

  it('does nothing at all for an empty path list', async () => {
    const notify = vi.fn();
    const before = splitView.panes.length;

    const result = await openDroppedPaths([], notify);

    expect(result).toEqual({ opened: [], skipped: 0 });
    expect(approvedPaths()).toEqual([]);
    expect(splitView.panes).toHaveLength(before);
    expect(notify).not.toHaveBeenCalled();
  });

  it('stops at the pane cap and reports it in the toast', async () => {
    mock().respondWith('approve_view_file', (raw) => (raw as { path: string }).path);
    const notify = vi.fn();
    const paths = ['/tmp/a.ts', '/tmp/b.md', '/tmp/c.rs', '/tmp/d.txt'];

    const result = await openDroppedPaths(paths, notify);

    expect(approvedPaths()).toEqual(paths);
    expect(splitView.panes).toHaveLength(3);
    expect(filePaths()).toEqual(['/tmp/a.ts', '/tmp/b.md']);
    expect(result).toEqual({ opened: ['/tmp/a.ts', '/tmp/b.md'], skipped: 0 });
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith('Split view holds at most 3 panes. Close a pane first.');
  });
});

describe('dropHitsComposer', () => {
  it('is true when the element or an ancestor is the composer wrap', () => {
    const stub = {
      closest: (selector: string) => (selector === '.composer-wrap' ? ({} as Element) : null),
    } as unknown as Element;
    expect(dropHitsComposer(10, 20, () => stub)).toBe(true);
  });

  it('is false when nothing is under the point or closest finds no composer', () => {
    const stub = { closest: () => null } as unknown as Element;
    expect(dropHitsComposer(10, 20, () => null)).toBe(false);
    expect(dropHitsComposer(10, 20, () => stub)).toBe(false);
  });
});

describe('handleDropEvent', () => {
  it('ignores enter, over and leave payloads', async () => {
    const notify = vi.fn();
    const elementAt = vi.fn(() => null);
    const opts = { dpr: 1, elementAt };

    await handleDropEvent({ type: 'enter', paths: ['/tmp/a.md'], position: { x: 1, y: 1 } }, notify, opts);
    await handleDropEvent({ type: 'over', position: { x: 1, y: 1 } }, notify, opts);
    await handleDropEvent({ type: 'leave' }, notify, opts);

    expect(elementAt).not.toHaveBeenCalled();
    expect(approvedPaths()).toEqual([]);
    expect(filePaths()).toEqual([]);
    expect(notify).not.toHaveBeenCalled();
  });

  it('ignores a drop that carries no paths', async () => {
    const notify = vi.fn();
    const elementAt = vi.fn(() => null);
    const opts = { dpr: 1, elementAt };

    await handleDropEvent({ type: 'drop', position: { x: 1, y: 1 } }, notify, opts);
    await handleDropEvent({ type: 'drop', paths: [], position: { x: 1, y: 1 } }, notify, opts);

    expect(elementAt).not.toHaveBeenCalled();
    expect(approvedPaths()).toEqual([]);
    expect(filePaths()).toEqual([]);
    expect(notify).not.toHaveBeenCalled();
  });

  it('is a no-op when the drop lands on the composer area', async () => {
    const notify = vi.fn();
    const composer = {
      closest: (selector: string) => (selector === '.composer-wrap' ? ({} as Element) : null),
    } as unknown as Element;
    const elementAt = vi.fn(() => composer);

    await handleDropEvent(
      { type: 'drop', paths: ['/tmp/a.md'], position: { x: 10, y: 10 } },
      notify,
      { dpr: 1, elementAt },
    );

    expect(elementAt).toHaveBeenCalledWith(10, 10);
    expect(approvedPaths()).toEqual([]);
    expect(filePaths()).toEqual([]);
    expect(notify).not.toHaveBeenCalled();
  });

  it('converts physical pixels to CSS pixels with the dpr before the hit test', async () => {
    mock().respondWith('approve_view_file', (raw) => (raw as { path: string }).path);
    const notify = vi.fn();
    const elementAt = vi.fn(() => null);

    await handleDropEvent(
      { type: 'drop', paths: ['/tmp/a.md'], position: { x: 200, y: 100 } },
      notify,
      { dpr: 2, elementAt },
    );

    expect(elementAt).toHaveBeenCalledWith(100, 50);
    expect(filePaths()).toEqual(['/tmp/a.md']);
  });
});

describe('attachFileDrop', () => {
  it('resolves to a no-op outside Tauri and subscribes to nothing', async () => {
    expect('__TAURI_INTERNALS__' in window).toBe(false);
    const notify = vi.fn();

    const off = await attachFileDrop(notify);

    expect(typeof off).toBe('function');
    expect(getCurrentWebviewMock).not.toHaveBeenCalled();
    expect(onDragDropMock).not.toHaveBeenCalled();
    expect(() => off()).not.toThrow();
  });

  describe('inside Tauri', () => {
    beforeEach(() => {
      (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    });

    afterEach(() => {
      delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    });

    it('subscribes once, forwards drops to the opener and unlistens on request', async () => {
      const notify = vi.fn();

      const off = await attachFileDrop(notify);

      expect(getCurrentWebviewMock).toHaveBeenCalledTimes(1);
      expect(onDragDropMock).toHaveBeenCalledTimes(1);
      const handler = onDragDropMock.mock.calls[0][0];
      handler({ payload: { type: 'drop', paths: ['/tmp/a.md'] } });
      await vi.waitFor(() => expect(filePaths()).toEqual(['/tmp/a.md']));
      off();
      expect(unlistenMock).toHaveBeenCalledTimes(1);
    });

    it('resolves to a no-op when the subscription fails', async () => {
      onDragDropMock.mockRejectedValueOnce(new Error('no webview'));

      const off = await attachFileDrop(vi.fn());

      expect(typeof off).toBe('function');
      expect(() => off()).not.toThrow();
    });

    it('is attached once by the shell, drives the drop toast and unlistens on unmount', async () => {
      // jsdom ships no document.elementFromPoint: stub the hit test as "not
      // over the composer" so the drop goes through the ordinary open path.
      const elementFromPoint = vi.fn(() => null);
      (document as unknown as { elementFromPoint: unknown }).elementFromPoint = elementFromPoint;
      try {
        await mountShellDropTest();
      } finally {
        delete (document as unknown as { elementFromPoint?: unknown }).elementFromPoint;
      }
      expect(elementFromPoint).toHaveBeenCalledWith(10, 10);
    });

    async function mountShellDropTest(): Promise<void> {
      mock()
        .respond('get_connection_state', { state: 'connected', mock: true })
        .respond('get_ready_info', {
          protocolVersion: 1,
          commands: [],
          models: false,
          subagents: false,
          toolEvents: false,
        })
        .respond('get_app_settings', {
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
        })
        .respond('thread_list', [])
        .respond('thread_save', {
          id: 't',
          title: 't',
          createdAt: 0,
          updatedAt: 0,
          messageCount: 0,
        })
        .respond('get_cwd', undefined);

      const host = document.createElement('div');
      document.body.appendChild(host);
      const instance = mount(ChatScreen, { target: host });
      flushSync();
      await new Promise((resolve) => setTimeout(resolve, 0));
      flushSync();

      expect(getCurrentWebviewMock).toHaveBeenCalledTimes(1);
      expect(onDragDropMock).toHaveBeenCalledTimes(1);
      const handler = onDragDropMock.mock.calls[0][0];
      handler({
        payload: {
          type: 'drop',
          paths: ['/tmp/a.ts', '/tmp/b.md', '/tmp/c.rs', '/tmp/d.txt'],
          position: { x: 10, y: 10 },
        },
      });
      await vi.waitFor(() =>
        expect(
          document.body.querySelector('[data-testid="drop-toast"]')?.textContent,
        ).toBe('Split view holds at most 3 panes. Close a pane first.'),
      );

      unmount(instance);
      expect(unlistenMock).toHaveBeenCalledTimes(1);
    }
  });
});
