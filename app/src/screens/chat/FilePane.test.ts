import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';

import FilePane from './FilePane.svelte';
import FilePaneHarness, { setHarnessPath } from './FilePaneHarness.svelte';
import { transport } from '../../transport';
import type { MockTransport } from '../../transport/mock';
import type { ViewFileRead } from '../../transport/types';
import type { FilePaneView } from './splitView.svelte';
import { splitView } from './splitView.svelte';

const mock = () => transport as MockTransport;

function target(): HTMLElement {
  document.body.innerHTML = '';
  const div = document.createElement('div');
  document.body.appendChild(div);
  return div;
}

interface Handlers {
  onActivate?: () => void;
  onRestoreSidebar?: () => void;
  active?: boolean;
  canClose?: boolean;
  restoreSidebar?: boolean;
  width?: number;
}

let instance: ReturnType<typeof mount> | null = null;

function pane(path: string): FilePaneView {
  return { kind: 'file', id: 'pane-1', path };
}

function mountPane(path: string, handlers: Handlers = {}): ReturnType<typeof mount> {
  const props = {
    pane: pane(path),
    active: handlers.active ?? true,
    canClose: handlers.canClose ?? true,
    width: handlers.width ?? 500,
    restoreSidebar: handlers.restoreSidebar ?? false,
    onRestoreSidebar: handlers.onRestoreSidebar ?? (() => {}),
    onActivate: handlers.onActivate ?? (() => {}),
  };
  instance = mount(FilePane, { target: target(), props });
  flushSync();
  return instance;
}

function byId(id: string): HTMLElement | null {
  return document.body.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
}

function textRead(content: string, extra: Partial<Extract<ViewFileRead, { kind: 'text' }>> = {}): ViewFileRead {
  return {
    kind: 'text',
    content,
    truncated: false,
    size: content.length,
    mtime: null,
    ...extra,
  };
}

afterEach(() => {
  if (instance !== null) unmount(instance);
  instance = null;
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

describe('FilePane inside the split view store', () => {
  it('uses splitView.closePane when the close button is clicked', () => {
    mock().respond('read_text_file', textRead('hello'));
    const closeSpy = vi.spyOn(splitView, 'closePane').mockImplementation(() => {});
    mountPane('/tmp/work/notes.md');

    const close = byId('pane-close') as HTMLButtonElement;
    expect(close).not.toBeNull();
    close.click();
    flushSync();

    expect(closeSpy).toHaveBeenCalledWith('pane-1');
  });

  it('leaves the close button out when the pane cannot be closed', () => {
    mock().respond('read_text_file', textRead('hello'));
    mountPane('/tmp/work/notes.md', { canClose: false });
    expect(byId('pane-close')).toBeNull();
  });

  it('calls onActivate on a pointerdown anywhere in the pane', () => {
    mock().respond('read_text_file', textRead('hello'));
    const onActivate = vi.fn();
    mountPane('/tmp/work/notes.md', { onActivate });
    flushSync();
    onActivate.mockClear();

    byId('file-pane')!.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    flushSync();
    expect(onActivate).toHaveBeenCalledTimes(1);
  });
});

describe('FilePane topbar', () => {
  it('shows the basename as the title and the parent directory as the chip', () => {
    mock().respond('read_text_file', textRead('hello'));
    mountPane('/Users/sergio/Develop/notes.md');
    expect(byId('file-pane-title')?.textContent).toBe('notes.md');
    const chip = byId('file-pane-chip');
    expect(chip?.textContent).toContain('/Users/sergio/Develop');
  });

  it('reflects active styling through the class and the data attribute', () => {
    mock().respond('read_text_file', textRead('hello'));
    mountPane('/tmp/notes.md', { active: false });
    const section = byId('file-pane')!;
    expect(section.classList.contains('active')).toBe(false);
    expect(section.getAttribute('data-pane-active')).toBe('false');
    expect(section.style.flex).toBe('0 0 500px');
  });

  it('renders the sidebar restore button before the title only when asked', () => {
    mock().respond('read_text_file', textRead('hello'));
    const onRestoreSidebar = vi.fn();
    mountPane('/tmp/notes.md', { restoreSidebar: true, onRestoreSidebar });
    const restore = byId('sidebar-restore') as HTMLButtonElement;
    expect(restore).not.toBeNull();
    const title = byId('file-pane-title')!;
    expect(restore!.compareDocumentPosition(title) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    restore.click();
    flushSync();
    expect(onRestoreSidebar).toHaveBeenCalledTimes(1);

    unmount(instance!);
    instance = null;
    mountPane('/tmp/notes.md', { restoreSidebar: false });
    expect(byId('sidebar-restore')).toBeNull();
  });
});

describe('FilePane read states', () => {
  it('shows loading until the read resolves, then renders the text body', async () => {
    let resolveRead: (value: ViewFileRead) => void = () => {};
    mock().respondWith(
      'read_text_file',
      () => new Promise<ViewFileRead>((resolve) => (resolveRead = resolve)),
    );
    mountPane('/tmp/notes.ts');
    expect(byId('file-loading')).not.toBeNull();
    expect(byId('file-content')).toBeNull();

    resolveRead(textRead('const answer = 42;'));
    await vi.waitFor(() => expect(byId('file-content')).not.toBeNull());
    flushSync();
    expect(byId('file-content')?.textContent).toBe('const answer = 42;');
    expect(byId('file-loading')).toBeNull();
  });

  it('re-reads the file when the pane path changes', async () => {
    mock().respondWith('read_text_file', (args) => {
      const path = (args as { path: string }).path;
      return textRead(`content of ${path}`);
    });
    mount(FilePaneHarness, { target: target() });
    setHarnessPath('/tmp/first.txt');
    flushSync();
    await vi.waitFor(() =>
      expect(byId('file-content')?.textContent).toBe('content of /tmp/first.txt'),
    );

    setHarnessPath('/tmp/second.ts');
    flushSync();
    await vi.waitFor(() =>
      expect(byId('file-content')?.textContent).toBe('content of /tmp/second.ts'),
    );
    expect(byId('file-pane-title')?.textContent).toBe('second.ts');
    // The viewer kind followed the extension: the code dispatch point is what
    // later tasks swap renderers behind.
    expect(byId('file-view')?.getAttribute('data-viewer')).toBe('code');
  });

  it('shows the error message with a Retry button that re-invokes the read', async () => {
    let calls = 0;
    mock().respondWith('read_text_file', () => {
      calls++;
      if (calls === 1) return Promise.reject(new Error('file not found: the file is gone'));
      return textRead('recovered');
    });
    mountPane('/tmp/vanished.txt');
    await vi.waitFor(() => expect(byId('file-error')).not.toBeNull());
    expect(byId('file-error-reason')?.textContent).toContain('file not found');

    const retry = byId('file-retry') as HTMLButtonElement;
    expect(retry).not.toBeNull();
    retry.click();
    await vi.waitFor(() => expect(byId('file-content')).not.toBeNull());
    expect(byId('file-content')?.textContent).toBe('recovered');
    expect(calls).toBe(2);
  });

  it('turns an in-band error answer into the error state', async () => {
    mock().respond('read_text_file', { kind: 'error', reason: 'access denied' } as unknown as ViewFileRead);
    mountPane('/tmp/notes.txt');
    await vi.waitFor(() => expect(byId('file-error')).not.toBeNull());
    expect(byId('file-error-reason')?.textContent).toBe('access denied');
  });

  it('shows the unsupported preview placeholder for a binary answer', async () => {
    mock().respond('read_text_file', { kind: 'binary' });
    mountPane('/tmp/picture.png');
    await vi.waitFor(() => expect(byId('file-binary')).not.toBeNull());
    expect(byId('file-binary')?.textContent).toContain('Unsupported preview');
    expect(byId('file-binary-name')?.textContent).toBe('picture.png');
    expect(byId('file-content')).toBeNull();
  });

  it('shows the truncation banner above the content of a truncated read', async () => {
    mock().respond(
      'read_text_file',
      textRead('first chunk', { truncated: true, size: 5 * 1024 * 1024 }),
    );
    mountPane('/tmp/big.log');
    await vi.waitFor(() => expect(byId('file-content')).not.toBeNull());
    const banner = byId('file-truncated-banner');
    expect(banner).not.toBeNull();
    expect(banner?.textContent).toContain('Showing first');
    expect(banner?.textContent).toContain('2.0 MB');
    expect(banner?.textContent).toContain('5.0 MB');
    expect(byId('file-content')?.textContent).toBe('first chunk');
  });

  it('does not show the truncation banner for a complete read', async () => {
    mock().respond('read_text_file', textRead('whole file'));
    mountPane('/tmp/small.txt');
    await vi.waitFor(() => expect(byId('file-content')).not.toBeNull());
    expect(byId('file-truncated-banner')).toBeNull();
  });
});
