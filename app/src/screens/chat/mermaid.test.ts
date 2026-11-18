import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import MessageBubble from './MessageBubble.svelte';
import { renderMarkdown } from './markdown';
import { renderMermaidPlaceholders, resetMermaidCache } from './mermaid-render';
import type { ChatMessage } from './state.svelte';

const { renderMock, initializeMock } = vi.hoisted(() => ({
  renderMock: vi.fn(),
  initializeMock: vi.fn(),
}));

// The helper lazy-imports mermaid; the mock intercepts the dynamic import, so
// the diagram parser never actually runs in jsdom (it cannot render real SVG
// there anyway) while the resolve/reject paths stay fully exercised.
vi.mock('mermaid', () => ({
  default: { initialize: initializeMock, render: renderMock },
}));

const DIAGRAM = 'flowchart TD\n  A --> B';

function dom(html: string): HTMLElement {
  const host = document.createElement('div');
  host.innerHTML = html;
  return host;
}

function message(overrides: Partial<ChatMessage> = {}): ChatMessage {
  return { id: 'm1', role: 'assistant', content: '', createdAt: 0, streaming: false, lost: false, ...overrides };
}

beforeEach(() => {
  resetMermaidCache();
  renderMock.mockReset();
  initializeMock.mockReset();
});

afterEach(() => {
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('mermaid fence', () => {
  it('renders a placeholder div with the percent-encoded source as data-src', () => {
    const host = dom(renderMarkdown('```mermaid\n' + DIAGRAM + '\n```'));

    const placeholder = host.querySelector('div.mermaid');
    expect(placeholder).not.toBeNull();
    expect(placeholder!.getAttribute('data-src')).toBe(encodeURIComponent(DIAGRAM + '\n'));
    expect(placeholder!.innerHTML).toBe('');
  });

  it('does not go through the hljs code-block path', () => {
    const host = dom(renderMarkdown('```mermaid\n' + DIAGRAM + '\n```'));

    expect(host.querySelector('.code-head')).toBeNull();
    expect(host.querySelector('.code-copy')).toBeNull();
    expect(host.querySelector('pre')).toBeNull();
    expect(host.querySelector('code')).toBeNull();
  });

  it('keeps the data-src attribute through the sanitizer', () => {
    // DOMPurify allows `data-*` by default; the placeholder is worthless
    // without it, so this pins the contract the post-render step relies on.
    const host = dom(renderMarkdown('```mermaid\nA --> B\n```'));

    expect(host.querySelector('div.mermaid[data-src]')).not.toBeNull();
  });

  it('leaves ordinary fenced code on the code-block path', () => {
    const host = dom(renderMarkdown('```mermaid-ish\nnot a diagram\n```'));

    // A language that merely contains "mermaid" is not mermaid.
    expect(host.querySelector('div.mermaid')).toBeNull();
    expect(host.querySelector('.code-copy')).not.toBeNull();
  });
});

describe('renderMermaidPlaceholders', () => {
  it('replaces the placeholder with the sanitized SVG', async () => {
    renderMock.mockResolvedValue({
      svg: '<svg viewBox="0 0 10 10"><text>ok</text><script>alert(1)</script></svg>',
    });

    const host = dom(renderMarkdown('```mermaid\n' + DIAGRAM + '\n```'));
    await renderMermaidPlaceholders(host);

    expect(renderMock).toHaveBeenCalledTimes(1);
    expect(renderMock).toHaveBeenCalledWith(expect.any(String), DIAGRAM + '\n');
    // Mermaid was configured for the strict, no-autostart mode with SVG text
    // labels (html labels would be stripped by DOMPurify with the diagram).
    expect(initializeMock).toHaveBeenCalledWith({
      startOnLoad: false,
      securityLevel: 'strict',
      htmlLabels: false,
    });

    const svg = host.querySelector('.mermaid svg');
    expect(svg).not.toBeNull();
    // The sanitizer profile drops scripts even inside the parser's output.
    expect(host.querySelector('.mermaid script')).toBeNull();
    expect(host.querySelector('.mermaid')?.getAttribute('data-mermaid-state')).toBe('done');
  });

  it('serves the second identical diagram from the cache without a new parse', async () => {
    renderMock.mockResolvedValue({ svg: '<svg><text>ok</text></svg>' });

    const first = dom(renderMarkdown('```mermaid\n' + DIAGRAM + '\n```'));
    const second = dom(renderMarkdown('```mermaid\n' + DIAGRAM + '\n```'));
    await renderMermaidPlaceholders(first);
    await renderMermaidPlaceholders(second);

    expect(renderMock).toHaveBeenCalledTimes(1);
    expect(second.querySelector('.mermaid svg')).not.toBeNull();
    expect(second.querySelector('.mermaid')?.innerHTML).toBe(first.querySelector('.mermaid')?.innerHTML);
  });

  it('skips placeholders already processed, so re-running never loops', async () => {
    renderMock.mockResolvedValue({ svg: '<svg><text>ok</text></svg>' });

    const host = dom(renderMarkdown('```mermaid\n' + DIAGRAM + '\n```'));
    await renderMermaidPlaceholders(host);
    await renderMermaidPlaceholders(host);
    await renderMermaidPlaceholders(host);

    expect(renderMock).toHaveBeenCalledTimes(1);
  });

  it('renders the error fallback with the escaped source for an invalid diagram', async () => {
    renderMock.mockRejectedValue(new Error('Parse error on line 2'));

    const source = 'flowchart TD\n  A ->> {broken';
    const host = dom(renderMarkdown('```mermaid\n' + source + '\n```'));
    await renderMermaidPlaceholders(host);

    expect(host.querySelector('.mermaid svg')).toBeNull();
    const fallback = host.querySelector('.mermaid-error');
    expect(fallback).not.toBeNull();
    // The source stays visible as escaped text, not as live markup.
    expect(fallback!.querySelector('pre > code')?.textContent).toBe(source + '\n');
    expect(fallback!.querySelector('pre > code')?.querySelector('*')).toBeNull();
    expect(host.querySelector('.mermaid')?.getAttribute('data-mermaid-state')).toBe('error');
  });

  it('keeps rendering later diagrams after an earlier one failed', async () => {
    renderMock
      .mockRejectedValueOnce(new Error('bad'))
      .mockResolvedValue({ svg: '<svg><text>ok</text></svg>' });

    const host = dom(
      renderMarkdown('```mermaid\nbad -> source\n```\n\n```mermaid\n' + DIAGRAM + '\n```'),
    );
    await renderMermaidPlaceholders(host);

    expect(renderMock).toHaveBeenCalledTimes(2);
    expect(host.querySelector('.mermaid-error')).not.toBeNull();
    expect(host.querySelector('.mermaid svg')).not.toBeNull();
  });

  it('contains a malformed data-src instead of aborting the pass', async () => {
    renderMock.mockResolvedValue({ svg: '<svg><text>ok</text></svg>' });

    // A message can hand-write a placeholder (html: true), so `data-src` is
    // untrusted input; `%zz` is not decodable. The bad placeholder degrades
    // to the error fallback and the valid diagram after it still renders —
    // the pass resolves instead of throwing out of the bubble effect.
    const host = dom(
      renderMarkdown('<div class="mermaid" data-src="%zz">forged</div>\n\n```mermaid\n' + DIAGRAM + '\n```'),
    );
    await expect(renderMermaidPlaceholders(host)).resolves.toBeUndefined();

    expect(renderMock).toHaveBeenCalledTimes(1);
    const broken = host.querySelector('.mermaid[data-src="%zz"]');
    expect(broken?.getAttribute('data-mermaid-state')).toBe('error');
    expect(broken?.querySelector('.mermaid-error')).not.toBeNull();
    expect(host.querySelectorAll('.mermaid svg')).toHaveLength(1);
  });

  it('renders each placeholder exactly once under concurrent passes', async () => {
    renderMock.mockResolvedValue({ svg: '<svg><text>ok</text></svg>' });

    const host = dom(renderMarkdown('```mermaid\nA --> B\n```\n\n```mermaid\nC --> D\n```'));

    // Both passes see the DOM while the first is still awaiting its parses;
    // the synchronous claim loop must make the second one a no-op.
    await Promise.all([renderMermaidPlaceholders(host), renderMermaidPlaceholders(host)]);

    expect(renderMock).toHaveBeenCalledTimes(2);
    expect(host.querySelectorAll('.mermaid[data-mermaid-state="done"]')).toHaveLength(2);
    expect(host.querySelectorAll('.mermaid svg')).toHaveLength(2);
  });
});

describe('bubble integration', () => {
  it('renders the diagram after the message settles', async () => {
    renderMock.mockResolvedValue({ svg: '<svg><text>ok</text></svg>' });

    const target = document.createElement('div');
    document.body.appendChild(target);
    const instance = mount(MessageBubble, {
      target,
      props: { message: message({ content: '```mermaid\n' + DIAGRAM + '\n```' }) },
    });
    flushSync();

    // The effect fires synchronously but the render is async; one macrotask
    // flushes the awaited mock chain.
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(target.querySelector('.mermaid')?.getAttribute('data-mermaid-state')).toBe('done');
    expect(target.querySelector('.mermaid svg')).not.toBeNull();

    unmount(instance);
  });

  it('does not render while the message is still streaming', async () => {
    renderMock.mockResolvedValue({ svg: '<svg><text>ok</text></svg>' });

    const target = document.createElement('div');
    document.body.appendChild(target);
    const instance = mount(MessageBubble, {
      target,
      props: { message: message({ content: '```mermaid\n' + DIAGRAM + '\n```', streaming: true }) },
    });
    flushSync();

    // The placeholder sits empty until the stream settles; no parse attempt.
    expect(renderMock).not.toHaveBeenCalled();
    expect(target.querySelector('.mermaid')?.getAttribute('data-mermaid-state')).toBeNull();

    unmount(instance);
  });
});

describe('bubble integration: user messages', () => {
  it('renders the diagram in a user message once the message is settled', async () => {
    renderMock.mockResolvedValue({ svg: '<svg><text>ok</text></svg>' });

    const target = document.createElement('div');
    document.body.appendChild(target);
    const instance = mount(MessageBubble, {
      target,
      props: {
        message: message({
          role: 'user',
          content: 'diagram please:\n```mermaid\n' + DIAGRAM + '\n```',
        }),
      },
    });
    flushSync();

    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(target.querySelector('.mermaid')?.getAttribute('data-mermaid-state')).toBe('done');
    expect(target.querySelector('.mermaid svg')).not.toBeNull();

    unmount(instance);
  });
});
