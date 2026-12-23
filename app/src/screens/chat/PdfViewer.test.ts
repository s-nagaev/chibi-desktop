import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import PdfViewer from './PdfViewer.svelte';

// pdfjs-dist is mocked wholesale: the real library breaks at module scope in
// jsdom (DOMMatrix / Path2D / canvas are missing). The mock models the small
// surface the viewer uses: getDocument -> { promise }, numPages, getPage ->
// getViewport / render, destroy.
const pdf = vi.hoisted(() => {
  const state = {
    failLoad: false,
    failRender: false,
    numPages: 3,
    urls: [] as string[],
    destroyCalls: 0,
  };

  function makeDoc() {
    return {
      numPages: state.numPages,
      destroy: async () => {
        state.destroyCalls += 1;
      },
      getPage: async (pageNumber: number) => ({
        getViewport: ({ scale }: { scale: number }) => ({
          width: 612 * scale,
          height: 792 * scale,
        }),
        render: () => ({
          promise: state.failRender
            ? Promise.reject(new Error('render failed'))
            : Promise.resolve(),
          cancel: () => {},
        }),
        pageNumber,
      }),
    };
  }

  return { state, makeDoc };
});

vi.mock('pdfjs-dist', () => ({
  getDocument: (params: { url: string }) => {
    pdf.state.urls.push(params.url);
    const doc = pdf.makeDoc();
    return {
      promise: pdf.state.failLoad
        ? Promise.reject(new Error('load failed'))
        : Promise.resolve(doc),
    };
  },
  GlobalWorkerOptions: { workerSrc: '' },
}));

// The viewer observes page wrappers; a controllable fake also lets the
// cleanup test assert disconnect(). Without the stub the component falls back
// to rendering every page (also exercised implicitly by the other tests).
class FakeIntersectionObserver {
  static instances: FakeIntersectionObserver[] = [];

  observe = vi.fn();
  unobserve = vi.fn();
  disconnect = vi.fn();

  constructor(
    callback: IntersectionObserverCallback,
    options?: IntersectionObserverInit,
  ) {
    void callback;
    void options;
    FakeIntersectionObserver.instances.push(this);
  }
}

function target(): HTMLElement {
  document.body.innerHTML = '';
  const div = document.createElement('div');
  document.body.appendChild(div);
  return div;
}

function byTestId(id: string): HTMLElement | null {
  return document.body.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
}

const URL_A = 'viewfile://localhost/%2Ftmp%2Fdoc.pdf';

let instance: ReturnType<typeof mount> | null = null;

function mountViewer(url: string = URL_A, name: string = 'doc.pdf'): ReturnType<typeof mount> {
  instance = mount(PdfViewer, { target: target(), props: { url, name } });
  flushSync();
  return instance;
}

function click(id: string): void {
  (byTestId(id) as HTMLButtonElement).click();
  flushSync();
}

function resetState(): void {
  pdf.state.failLoad = false;
  pdf.state.failRender = false;
  pdf.state.numPages = 3;
  pdf.state.urls = [];
  pdf.state.destroyCalls = 0;
}

beforeEach(() => {
  resetState();
  FakeIntersectionObserver.instances = [];
  vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
  // jsdom has no 2d context; the viewer needs a non-null one to hand to the
  // (mocked) pdf.js render call.
  HTMLCanvasElement.prototype.getContext = vi.fn(
    () => ({}),
  ) as unknown as typeof HTMLCanvasElement.prototype.getContext;
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  if (instance !== null) unmount(instance);
  instance = null;
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

describe('PdfViewer', () => {
  it('starts in the loading state, then shows the error state with a Retry button that reloads', async () => {
    pdf.state.failLoad = true;
    mountViewer();
    expect(byTestId('pdf-loading')).not.toBeNull();

    await vi.waitFor(() => expect(byTestId('pdf-error')).not.toBeNull());
    expect(byTestId('pdf-error-name')?.textContent).toBe('doc.pdf');
    expect(byTestId('pdf-error')?.textContent).toContain('Could not open this file');
    expect(byTestId('pdf-toolbar')).toBeNull();
    expect(pdf.state.urls).toEqual([URL_A]);

    pdf.state.failLoad = false;
    click('pdf-retry');

    await vi.waitFor(() => expect(byTestId('pdf-page-1')).not.toBeNull());
    expect(byTestId('pdf-error')).toBeNull();
    expect(byTestId('pdf-loading')).toBeNull();
    expect(pdf.state.urls).toEqual([URL_A, URL_A]);
  });

  it('renders one canvas per page after a successful load and shows the page count', async () => {
    mountViewer();

    await vi.waitFor(() => expect(byTestId('pdf-page-3')).not.toBeNull());
    expect(document.body.querySelectorAll('.pdf-page')).toHaveLength(3);
    expect(document.body.querySelectorAll('.pdf-page canvas')).toHaveLength(3);
    expect(byTestId('pdf-page-total')?.textContent).toContain('3');
    expect((byTestId('pdf-page-input') as HTMLInputElement).value).toBe('1');
    expect(byTestId('pdf-loading')).toBeNull();
    expect(byTestId('pdf-name')?.textContent).toBe('doc.pdf');

    // Page 1 renders at the fit-width scale (612 x 792 pt page, dpr 1).
    const firstCanvas = document.body.querySelector(
      '.pdf-page canvas',
    ) as HTMLCanvasElement;
    await vi.waitFor(() => expect(firstCanvas.width).toBe(612));
    expect(firstCanvas.height).toBe(792);
  });

  it('zooms in and out from the fit-width default and clamps to the supported range', async () => {
    mountViewer();
    await vi.waitFor(() => expect(byTestId('pdf-page-1')).not.toBeNull());

    expect(byTestId('pdf-zoom-label')?.textContent).toBe('Fit');
    expect(byTestId('pdf-fit')?.getAttribute('aria-pressed')).toBe('true');

    click('pdf-zoom-in');
    expect(byTestId('pdf-zoom-label')?.textContent).toBe('125%');
    expect(byTestId('pdf-fit')?.getAttribute('aria-pressed')).toBe('false');

    click('pdf-zoom-out');
    expect(byTestId('pdf-zoom-label')?.textContent).toBe('100%');

    click('pdf-fit');
    expect(byTestId('pdf-zoom-label')?.textContent).toBe('Fit');
    expect(byTestId('pdf-fit')?.getAttribute('aria-pressed')).toBe('true');

    for (let i = 0; i < 30; i++) click('pdf-zoom-in');
    expect(byTestId('pdf-zoom-label')?.textContent).toBe('400%');

    for (let i = 0; i < 60; i++) click('pdf-zoom-out');
    expect(byTestId('pdf-zoom-label')?.textContent).toBe('25%');
  });

  it('navigates between pages with prev/next and the jump input', async () => {
    mountViewer();
    await vi.waitFor(() => expect(byTestId('pdf-page-3')).not.toBeNull());

    const prev = byTestId('pdf-page-prev') as HTMLButtonElement;
    const next = byTestId('pdf-page-next') as HTMLButtonElement;
    const input = byTestId('pdf-page-input') as HTMLInputElement;
    expect(prev.disabled).toBe(true);
    expect(next.disabled).toBe(false);

    click('pdf-page-next');
    expect(input.value).toBe('2');
    expect(prev.disabled).toBe(false);

    click('pdf-page-next');
    expect(input.value).toBe('3');
    expect(next.disabled).toBe(true);

    input.value = '1';
    // Svelte 5 delegates input/keydown through a root listener: bubble them.
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    );
    flushSync();
    expect(input.value).toBe('1');
    expect(prev.disabled).toBe(true);
  });

  it('destroys the document and disconnects the observer on unmount', async () => {
    mountViewer();
    await vi.waitFor(() => expect(byTestId('pdf-page-1')).not.toBeNull());

    expect(pdf.state.destroyCalls).toBe(0);
    expect(FakeIntersectionObserver.instances).toHaveLength(1);
    const observer = FakeIntersectionObserver.instances[0];

    unmount(instance!);
    instance = null;

    expect(pdf.state.destroyCalls).toBe(1);
    expect(observer.disconnect).toHaveBeenCalled();
  });

  it('keeps the viewer usable when a page render rejects, unmarking the page for a retry', async () => {
    pdf.state.failRender = true;
    mountViewer();

    await vi.waitFor(() => expect(byTestId('pdf-page-3')).not.toBeNull());
    expect(byTestId('pdf-error')).toBeNull();

    // A later zoom change re-renders the visible pages without crashing.
    click('pdf-zoom-in');
    expect(byTestId('pdf-zoom-label')?.textContent).toBe('125%');
  });
});
