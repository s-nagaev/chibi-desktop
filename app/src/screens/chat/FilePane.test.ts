import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import FilePane from './FilePane.svelte';
import FilePaneHarness, { setHarnessPath } from './FilePaneHarness.svelte';
import { transport } from '../../transport';
import type { MockTransport } from '../../transport/mock';
import type { ViewFileRead } from '../../transport/types';
import type { FilePaneView } from './splitView.svelte';
import { splitView } from './splitView.svelte';
import globalStyles from '../../../styles.css?raw';
// pdfjs-dist breaks at module scope in jsdom (DOMMatrix / Path2D / canvas are
// missing), and FilePane now transitively imports it through PdfViewer: mock
// it wholesale for these pane-level tests. The real viewer behavior is
// exercised in the PdfViewer tests, not here.
vi.mock('pdfjs-dist', () => ({
  getDocument: vi.fn(),
  GlobalWorkerOptions: { workerSrc: '' },
}));


const mock = () => transport as MockTransport;
beforeEach(() => {
  mock().reset();
});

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

function codeViewer(): HTMLElement | null {
  return byId('code-viewer');
}

function codeBody(): HTMLElement | null {
  return document.body.querySelector('[data-testid="code-viewer"] pre.code-body');
}

function codeEl(): HTMLElement | null {
  return document.body.querySelector('[data-testid="code-viewer"] code.hljs');
}

function gutter(): HTMLElement | null {
  return document.body.querySelector('[data-testid="code-viewer"] .gutter');
}

function textViewer(): HTMLElement | null {
  return byId('text-viewer');
}

function wrapToggle(): HTMLButtonElement | null {
  return byId('wrap-toggle') as HTMLButtonElement | null;
}

/**
 * Adds the global stylesheet to the document for one assertion: the app
 * ships `pre code { white-space: pre }`, which lands on the inner code
 * element itself and would otherwise defeat a wrap rule set on the pre.
 */
function withGlobalStyles<T>(run: () => T): T {
  const style = document.createElement('style');
  style.textContent = globalStyles;
  document.head.appendChild(style);
  try {
    return run();
  } finally {
    style.remove();
  }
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
    expect(byId('file-view')).toBeNull();

    resolveRead(textRead('const answer = 42;'));
    await vi.waitFor(() => expect(codeViewer()).not.toBeNull());
    flushSync();
    expect(codeEl()?.textContent).toBe('const answer = 42;');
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
      expect(textViewer()?.textContent).toBe('content of /tmp/first.txt'),
    );

    setHarnessPath('/tmp/second.ts');
    flushSync();
    await vi.waitFor(() =>
      expect(codeEl()?.textContent).toBe('content of /tmp/second.ts'),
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
    await vi.waitFor(() => expect(textViewer()).not.toBeNull());
    expect(textViewer()?.textContent).toBe('recovered');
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
    mountPane('/tmp/archive.bin');
    await vi.waitFor(() => expect(byId('file-binary')).not.toBeNull());
    expect(byId('file-binary')?.textContent).toContain('Unsupported preview');
    expect(byId('file-binary-name')?.textContent).toBe('archive.bin');
    expect(byId('file-view')).toBeNull();
  });

  it('shows the truncation banner above the content of a truncated read', async () => {
    mock().respond(
      'read_text_file',
      textRead('first chunk', { truncated: true, size: 5 * 1024 * 1024 }),
    );
    mountPane('/tmp/big.log');
    await vi.waitFor(() => expect(textViewer()).not.toBeNull());
    const banner = byId('file-truncated-banner');
    expect(banner).not.toBeNull();
    expect(banner?.textContent).toContain('Showing first');
    expect(banner?.textContent).toContain('2.0 MB');
    expect(banner?.textContent).toContain('5.0 MB');
    expect(textViewer()?.textContent).toBe('first chunk');
  });

  it('does not show the truncation banner for a complete read', async () => {
    mock().respond('read_text_file', textRead('whole file'));
    mountPane('/tmp/small.txt');
    await vi.waitFor(() => expect(textViewer()).not.toBeNull());
    expect(byId('file-truncated-banner')).toBeNull();
  });
});

describe('FilePane code and text viewers', () => {
  it('renders a code file with hljs tokens and a line-number gutter', async () => {
    mock().respond('read_text_file', textRead('const answer = 42;\n// note\nfn tail() {}\n'));
    mountPane('/tmp/sample.ts');
    await vi.waitFor(() => expect(codeViewer()).not.toBeNull());

    const code = codeEl();
    expect(code).not.toBeNull();
    expect(code!.querySelector('span[class^="hljs-"]')).not.toBeNull();
    expect(code!.textContent).toBe('const answer = 42;\n// note\nfn tail() {}\n');

    const numbers = Array.from(gutter()!.querySelectorAll('span')).map((span) => span.textContent);
    expect(numbers).toEqual(['1', '2', '3']);
    expect(gutter()!.getAttribute('aria-hidden')).toBe('true');
  });

  it('renders a txt file with the text viewer and no gutter', async () => {
    mock().respond('read_text_file', textRead('plain notes\nsecond line'));
    mountPane('/tmp/notes.txt');
    await vi.waitFor(() => expect(textViewer()).not.toBeNull());

    expect(textViewer()!.tagName).toBe('PRE');
    expect(textViewer()!.textContent).toBe('plain notes\nsecond line');
    expect(gutter()).toBeNull();
    expect(codeEl()).toBeNull();
    expect(textViewer()!.innerHTML).not.toContain('<span');
  });

  it('renders an md file with the markdown viewer and no wrap toggle', async () => {
    mock().respond('read_text_file', textRead('# Heading\n\n- one\n- two'));
    mountPane('/tmp/notes.md');
    await vi.waitFor(() => expect(byId('md-viewer')).not.toBeNull());

    const viewer = byId('md-viewer')!;
    const body = viewer.querySelector('.md')!;
    expect(body.querySelector('h1')?.textContent).toBe('Heading');
    expect([...body.querySelectorAll('li')].map((li) => li.textContent)).toEqual(['one', 'two']);
    // Real markup, not the raw source in a plain pre body.
    expect(viewer.querySelector('pre')).toBeNull();
    expect(byId('file-content')).toBeNull();
    expect(wrapToggle()).toBeNull();
    expect(codeViewer()).toBeNull();
    expect(textViewer()).toBeNull();
  });

  it('renders an md table inside the shared table wrapper', async () => {
    mock().respond('read_text_file', textRead('| a | b |\n| --- | --- |\n| 1 | 2 |'));
    mountPane('/tmp/readme.md');
    await vi.waitFor(() => expect(byId('md-viewer')).not.toBeNull());

    expect(byId('md-viewer')!.querySelector('.table-wrap table')).not.toBeNull();
  });

  it('copies a fenced block of an md file through the delegated handler', async () => {
    mock().respond('read_text_file', textRead('```bash\necho "$HOME"\n```'));
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    mountPane('/tmp/notes.md');
    await vi.waitFor(() => expect(byId('md-viewer')).not.toBeNull());

    const button = byId('md-viewer')!.querySelector('.code-copy') as HTMLButtonElement;
    button.click();
    expect(writeText).toHaveBeenCalledWith('echo "$HOME"\n');
    expect(button.textContent).toBe('Copied');
  });

  it('toggles wrap on the code body and reflects it in aria-pressed', async () => {
    mock().respond('read_text_file', textRead('const line = 1;\nconst next = 2;'));
    mountPane('/tmp/sample.ts');
    await vi.waitFor(() => expect(codeViewer()).not.toBeNull());

    const toggle = wrapToggle()!;
    expect(toggle).not.toBeNull();
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    expect(toggle.classList.contains('on')).toBe(false);
    expect(codeBody()!.classList.contains('wrap')).toBe(false);
    expect(gutter()).not.toBeNull();

    toggle.click();
    flushSync();

    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    expect(toggle.classList.contains('on')).toBe(true);
    expect(codeBody()!.classList.contains('wrap')).toBe(true);
    expect(gutter()).toBeNull();

    toggle.click();
    flushSync();

    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    expect(codeBody()!.classList.contains('wrap')).toBe(false);
    expect(gutter()).not.toBeNull();
  });

  it('wraps the code element itself, not only the pre, when wrap is on', async () => {
    mock().respond('read_text_file', textRead('const line = 1;\nconst next = 2;'));
    mountPane('/tmp/sample.ts');
    await vi.waitFor(() => expect(codeViewer()).not.toBeNull());

    // The global `pre code { white-space: pre }` rule sets white-space on the
    // inner code element, so the wrap mode has to reach that element.
    const whiteSpace = () =>
      withGlobalStyles(() => getComputedStyle(codeEl()!).whiteSpace);

    expect(whiteSpace()).toBe('pre');

    wrapToggle()!.click();
    flushSync();

    expect(codeEl()!.classList.contains('wrap')).toBe(true);
    expect(whiteSpace()).toBe('pre-wrap');

    wrapToggle()!.click();
    flushSync();

    expect(codeEl()!.classList.contains('wrap')).toBe(false);
    expect(whiteSpace()).toBe('pre');
  });

  it('toggles wrap on the text viewer body', async () => {
    mock().respond('read_text_file', textRead('a long plain text line'));
    mountPane('/tmp/notes.txt');
    await vi.waitFor(() => expect(textViewer()).not.toBeNull());

    const toggle = wrapToggle()!;
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    expect(textViewer()!.classList.contains('wrap')).toBe(false);

    toggle.click();
    flushSync();

    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    expect(textViewer()!.classList.contains('wrap')).toBe(true);

    toggle.click();
    flushSync();
    expect(textViewer()!.classList.contains('wrap')).toBe(false);
  });

  it('places the wrap toggle before the close button in the topbar right group', async () => {
    mock().respond('read_text_file', textRead('const a = 1;'));
    mountPane('/tmp/sample.ts');
    await vi.waitFor(() => expect(codeViewer()).not.toBeNull());

    const toggle = wrapToggle()!;
    const close = byId('pane-close')!;
    expect(toggle.compareDocumentPosition(close) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('shows no wrap toggle in the error state', async () => {
    mock().respondWith('read_text_file', () => Promise.reject(new Error('gone')));
    mountPane('/tmp/sample.ts');
    await vi.waitFor(() => expect(byId('file-error')).not.toBeNull());
    expect(wrapToggle()).toBeNull();
  });

  it('shows no wrap toggle in the binary state', async () => {
    mock().respond('read_text_file', { kind: 'binary' });
    mountPane('/tmp/picture.ts');
    await vi.waitFor(() => expect(byId('file-binary')).not.toBeNull());
    expect(wrapToggle()).toBeNull();
  });

  it('omits the gutter for a file over 5000 lines and keeps the content', async () => {
    const content = Array.from({ length: 5001 }, (_, index) => `line ${index}`).join('\n');
    mock().respond('read_text_file', textRead(content));
    mountPane('/tmp/long.ts');
    await vi.waitFor(() => expect(codeViewer()).not.toBeNull());

    expect(gutter()).toBeNull();
    expect(codeEl()!.textContent).toContain('line 5000');
  });

  it('resets wrap to off when the pane path changes', async () => {
    mock().respondWith('read_text_file', (args) => {
      const path = (args as { path: string }).path;
      return textRead(`content of ${path}\nmore`);
    });
    mount(FilePaneHarness, { target: target() });
    setHarnessPath('/tmp/first.ts');
    flushSync();
    await vi.waitFor(() => expect(codeViewer()).not.toBeNull());

    wrapToggle()!.click();
    flushSync();
    expect(wrapToggle()!.getAttribute('aria-pressed')).toBe('true');

    setHarnessPath('/tmp/second.ts');
    flushSync();
    await vi.waitFor(() => expect(codeEl()?.textContent).toBe('content of /tmp/second.ts\nmore'));
    expect(wrapToggle()!.getAttribute('aria-pressed')).toBe('false');
    expect(codeBody()!.classList.contains('wrap')).toBe(false);
  });
});

describe('FilePane image and video viewers', () => {
  it('dispatches an image to the image viewer over the viewfile protocol without read_text_file', async () => {
    mock().invocations.length = 0;
    mountPane('/tmp/work/photo.png');
    await vi.waitFor(() => expect(byId('image-viewer')).not.toBeNull());

    expect(mock().invocations.filter((i) => i.cmd === 'read_text_file')).toHaveLength(0);
    expect(byId('file-view')?.getAttribute('data-viewer')).toBe('image');
    const img = byId('image-el') as HTMLImageElement;
    expect(img.tagName).toBe('IMG');
    expect(img.getAttribute('src')).toBe(
      'viewfile://localhost/%2Ftmp%2Fwork%2Fphoto.png',
    );
    expect(byId('image-name')?.textContent).toBe('photo.png');
    expect(byId('file-loading')).toBeNull();
    expect(byId('file-error')).toBeNull();
  });

  it('dispatches a video to the video viewer over the viewfile protocol without read_text_file', async () => {
    mock().invocations.length = 0;
    mountPane('/tmp/work/clip.mp4');
    await vi.waitFor(() => expect(byId('video-viewer')).not.toBeNull());

    expect(mock().invocations.filter((i) => i.cmd === 'read_text_file')).toHaveLength(0);
    expect(byId('file-view')?.getAttribute('data-viewer')).toBe('video');
    const video = byId('video-el') as HTMLVideoElement;
    expect(video.tagName).toBe('VIDEO');
    expect(video.getAttribute('src')).toBe(
      'viewfile://localhost/%2Ftmp%2Fwork%2Fclip.mp4',
    );
    expect(video.hasAttribute('controls')).toBe(true);
    expect(video.getAttribute('preload')).toBe('metadata');
  });
  it('dispatches a pdf to the pdf viewer over the viewfile protocol without read_text_file', async () => {
    mock().invocations.length = 0;
    mountPane('/tmp/work/report.pdf');
    await vi.waitFor(() => expect(byId('pdf-viewer')).not.toBeNull());

    expect(mock().invocations.filter((i) => i.cmd === 'read_text_file')).toHaveLength(0);
    expect(byId('file-view')?.getAttribute('data-viewer')).toBe('pdf');
    expect(byId('pdf-viewer')).not.toBeNull();
    expect(byId('file-pane-title')?.textContent).toBe('report.pdf');
  });


  it('percent-encodes spaces and non-ASCII characters in the protocol URL', async () => {
    mountPane('/tmp/my folder/世界 (1).png');
    await vi.waitFor(() => expect(byId('image-el')).not.toBeNull());
    expect(byId('image-el')?.getAttribute('src')).toBe(
      'viewfile://localhost/%2Ftmp%2Fmy%20folder%2F%E4%B8%96%E7%95%8C%20(1).png',
    );
  });

  it('shows no wrap toggle for image and video viewers', async () => {
    mountPane('/tmp/photo.jpg');
    await vi.waitFor(() => expect(byId('image-viewer')).not.toBeNull());
    expect(wrapToggle()).toBeNull();

    unmount(instance!);
    instance = null;
    mountPane('/tmp/clip.webm');
    await vi.waitFor(() => expect(byId('video-viewer')).not.toBeNull());
    expect(wrapToggle()).toBeNull();
  });

  it('re-reads a media path change from the protocol and never calls read_text_file', async () => {
    mock().invocations.length = 0;
    mount(FilePaneHarness, { target: target() });
    setHarnessPath('/tmp/first.png');
    flushSync();
    await vi.waitFor(() =>
      expect(byId('image-el')?.getAttribute('src')).toBe(
        'viewfile://localhost/%2Ftmp%2Ffirst.png',
      ),
    );

    setHarnessPath('/tmp/second.mp4');
    flushSync();
    await vi.waitFor(() =>
      expect(byId('video-el')?.getAttribute('src')).toBe(
        'viewfile://localhost/%2Ftmp%2Fsecond.mp4',
      ),
    );
    expect(byId('file-pane-title')?.textContent).toBe('second.mp4');
    expect(byId('image-viewer')).toBeNull();
    expect(mock().invocations.filter((i) => i.cmd === 'read_text_file')).toHaveLength(0);
  });

  it('shows the generic error state when the image fails to load, never a blank pane', async () => {
    mock().invocations.length = 0;
    mountPane('/tmp/photo.png');
    await vi.waitFor(() => expect(byId('image-el')).not.toBeNull());

    byId('image-el')!.dispatchEvent(new Event('error'));
    flushSync();

    expect(byId('image-error')).not.toBeNull();
    expect(byId('image-error')?.textContent).toContain('Could not open this file');
    expect(byId('image-error-name')?.textContent).toBe('photo.png');
    expect(byId('file-view')?.getAttribute('data-viewer')).toBe('image');
    expect(mock().invocations.filter((i) => i.cmd === 'read_text_file')).toHaveLength(0);
  });

  it('shows the generic error state when the video fails to load, never a blank pane', async () => {
    mock().invocations.length = 0;
    mountPane('/tmp/clip.mp4');
    await vi.waitFor(() => expect(byId('video-el')).not.toBeNull());

    byId('video-el')!.dispatchEvent(new Event('error'));
    flushSync();

    expect(byId('video-error')).not.toBeNull();
    expect(byId('video-error')?.textContent).toContain('Could not open this file');
    expect(byId('video-error-name')?.textContent).toBe('clip.mp4');
    expect(byId('file-view')?.getAttribute('data-viewer')).toBe('video');
    expect(mock().invocations.filter((i) => i.cmd === 'read_text_file')).toHaveLength(0);
  });

  it('still reads a text pane sibling through read_text_file', async () => {
    mock().invocations.length = 0;
    mock().respond('read_text_file', textRead('plain text'));
    mountPane('/tmp/notes.txt');
    await vi.waitFor(() => expect(textViewer()).not.toBeNull());
    expect(mock().invocations.filter((i) => i.cmd === 'read_text_file')).toHaveLength(1);
  });
});

describe('FilePane file context menu (Save...)', () => {
  function openMenu(el: Element): void {
    el.dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }),
    );
    flushSync();
  }

  function saveAction(): HTMLButtonElement | null {
    return byId('file-save-action') as HTMLButtonElement | null;
  }

  function saveToast(): HTMLElement | null {
    return byId('file-save-toast');
  }

  function commandsRun(): string[] {
    return mock()
      .invocations.filter(
        (i) => i.cmd === 'pick_save_view_file_path' || i.cmd === 'save_view_file',
      )
      .map((i) => i.cmd);
  }

  async function mountTextPane(path = '/tmp/work/notes.txt'): Promise<void> {
    mock().respond('read_text_file', textRead('hello'));
    mountPane(path);
    await vi.waitFor(() => expect(textViewer()).not.toBeNull());
  }

  it('shows a Save... item when the content area is right-clicked', async () => {
    await mountTextPane();
    expect(byId('file-context-menu')).toBeNull();

    openMenu(byId('file-pane-body')!);
    const menu = byId('file-context-menu');
    expect(menu).not.toBeNull();
    expect(menu!.getAttribute('role')).toBe('menu');
    expect(saveAction()?.textContent?.trim()).toBe('Save...');
    expect(saveAction()?.getAttribute('role')).toBe('menuitem');
  });

  it('also opens the menu on a right-click over the pane header', async () => {
    await mountTextPane();
    openMenu(byId('file-pane-title')!);
    expect(saveAction()).not.toBeNull();
  });

  it('yields to a text selection inside the body so the native menu can show', async () => {
    await mountTextPane();
    const body = byId('file-pane-body')!;
    const selection = window.getSelection()!;
    const range = document.createRange();
    range.selectNodeContents(textViewer()!);
    selection.removeAllRanges();
    selection.addRange(range);

    // No preventDefault: the webview's own Copy menu stays available.
    const delivered = body.dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }),
    );
    flushSync();
    expect(delivered).toBe(true);
    expect(byId('file-context-menu')).toBeNull();

    selection.removeAllRanges();
  });

  it('still opens the Save menu on a right-click with no selection', async () => {
    await mountTextPane();
    window.getSelection()?.removeAllRanges();
    openMenu(byId('file-pane-body')!);
    expect(saveAction()).not.toBeNull();
  });

  it('offers the save action on a media (image) pane body too', async () => {
    mountPane('/tmp/work/photo.png');
    await vi.waitFor(() => expect(byId('image-viewer')).not.toBeNull());
    openMenu(byId('image-viewer')!);
    expect(saveAction()).not.toBeNull();
  });

  it('asks for a destination with the file name, then copies through save_view_file', async () => {
    mock().respond('pick_save_view_file_path', '/Users/me/Downloads/notes.txt');
    mock().respond('save_view_file', { savedPath: '/Users/me/Downloads/notes.txt' });
    await mountTextPane();

    openMenu(byId('file-pane-body')!);
    mock().invocations.length = 0;
    saveAction()!.click();
    flushSync();

    await vi.waitFor(() => expect(saveToast()).not.toBeNull());
    expect(commandsRun()).toEqual(['pick_save_view_file_path', 'save_view_file']);
    expect(mock().invocations.filter((i) => i.cmd === 'pick_save_view_file_path')).toEqual([
      { cmd: 'pick_save_view_file_path', args: { name: 'notes.txt' } },
    ]);
    expect(mock().invocations.filter((i) => i.cmd === 'save_view_file')).toEqual([
      {
        cmd: 'save_view_file',
        args: {
          sourcePath: '/tmp/work/notes.txt',
          destinationPath: '/Users/me/Downloads/notes.txt',
        },
      },
    ]);
    expect(saveToast()?.textContent).toContain('Saved to /Users/me/Downloads/notes.txt');
    expect(byId('file-context-menu')).toBeNull();
  });

  it('copies nothing and shows no feedback when the dialog is cancelled', async () => {
    mock().respond('pick_save_view_file_path', null);
    await mountTextPane();

    openMenu(byId('file-pane-body')!);
    mock().invocations.length = 0;
    saveAction()!.click();
    flushSync();
    await new Promise((resolve) => setTimeout(resolve, 0));
    flushSync();

    expect(commandsRun()).toEqual(['pick_save_view_file_path']);
    expect(saveToast()).toBeNull();
  });

  it('shows the backend failure message when the copy fails', async () => {
    mock().respond('pick_save_view_file_path', '/tmp/out/notes.md');
    mock().respondWith('save_view_file', () => {
      throw { code: 'invalid_value', message: 'source and destination are the same file' };
    });
    await mountTextPane();

    openMenu(byId('file-pane-body')!);
    saveAction()!.click();
    flushSync();

    await vi.waitFor(() => expect(saveToast()).not.toBeNull());
    expect(saveToast()?.textContent).toContain(
      'Could not save the file: source and destination are the same file',
    );
    expect(saveToast()?.classList.contains('toast-error')).toBe(true);
  });

  it('shows feedback when the save dialog command fails', async () => {
    mock().respond('pick_save_view_file_path', new Error('save picker was dropped'));
    await mountTextPane();

    openMenu(byId('file-pane-body')!);
    mock().invocations.length = 0;
    saveAction()!.click();
    flushSync();

    await vi.waitFor(() => expect(saveToast()).not.toBeNull());
    expect(saveToast()?.textContent).toContain('Could not save the file: save picker was dropped');
    expect(commandsRun()).toEqual(['pick_save_view_file_path']);
  });

  it('closes the menu on Escape and on an outside pointerdown', async () => {
    await mountTextPane();

    openMenu(byId('file-pane-body')!);
    expect(byId('file-context-menu')).not.toBeNull();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    flushSync();
    expect(byId('file-context-menu')).toBeNull();

    openMenu(byId('file-pane-body')!);
    expect(byId('file-context-menu')).not.toBeNull();
    document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    flushSync();
    expect(byId('file-context-menu')).toBeNull();
  });

  it('auto-dismisses the save toast after a few seconds', async () => {
    mock().respond('pick_save_view_file_path', '/tmp/out/notes.md');
    mock().respond('save_view_file', { savedPath: '/tmp/out/notes.md' });
    await mountTextPane();

    vi.useFakeTimers();
    try {
      openMenu(byId('file-pane-body')!);
      saveAction()!.click();
      flushSync();
      for (let i = 0; i < 5; i += 1) await Promise.resolve();
      flushSync();
      expect(saveToast()).not.toBeNull();

      vi.advanceTimersByTime(4000);
      flushSync();
      expect(saveToast()).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('resolves an extension-less pane path from the file bytes before the save dialog', async () => {
    const hash = 'b4c3a2e1d0f9a8b7c6d5e4f3a2b1c0d9';
    const path = `/tmp/work/${hash}`;
    mock().respond('pick_save_view_file_path', `/Users/me/Downloads/${hash}.jpg`);
    mock().respond('save_view_file', { savedPath: `/Users/me/Downloads/${hash}.jpg` });
    mock().respond('resolve_attachment_filename', `${hash}.jpg`);
    await mountTextPane(path);

    openMenu(byId('file-pane-body')!);
    mock().invocations.length = 0;
    saveAction()!.click();
    flushSync();

    await vi.waitFor(() => expect(saveToast()).not.toBeNull());
    expect(mock().invocations).toContainEqual({
      cmd: 'resolve_attachment_filename',
      args: { sourcePath: path, filename: hash },
    });
    expect(mock().invocations.filter((i) => i.cmd === 'pick_save_view_file_path')).toEqual([
      { cmd: 'pick_save_view_file_path', args: { name: `${hash}.jpg` } },
    ]);
  });

  it('keeps the pane title as the proposed name when the resolution fails', async () => {
    const hash = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
    const path = `/tmp/work/${hash}`;
    mock().respond('pick_save_view_file_path', `/Users/me/Downloads/${hash}`);
    mock().respond('save_view_file', { savedPath: `/Users/me/Downloads/${hash}` });
    mock().respondWith('resolve_attachment_filename', () => {
      throw { code: 'not_found', message: 'file not found' };
    });
    await mountTextPane(path);

    openMenu(byId('file-pane-body')!);
    mock().invocations.length = 0;
    saveAction()!.click();
    flushSync();

    await vi.waitFor(() => expect(saveToast()).not.toBeNull());
    expect(mock().invocations.filter((i) => i.cmd === 'pick_save_view_file_path')).toEqual([
      { cmd: 'pick_save_view_file_path', args: { name: hash } },
    ]);
  });
});
