import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';

import MessageBubble from './MessageBubble.svelte';
import MessageBubbleSource from './MessageBubble.svelte?raw';
import { handleCodeCopyClick, renderMarkdown, renderUserMarkdown, sanitizeHtml } from './markdown';
import type { ChatMessage } from './state.svelte';
import globalStyles from '../../../styles.css?raw';

/**
 * Body of the first rule for `selector` in `css`. jsdom applies no stylesheet,
 * so the user bubble's layout contract is pinned against the style sources
 * (same approach as the layout-containment guard).
 */
function cssRule(css: string, selector: string): string {
  const start = css.indexOf(selector);
  if (start === -1) throw new Error(`No rule found for selector "${selector}"`);
  const open = css.indexOf('{', start);
  const close = css.indexOf('}', open);
  return css.slice(open + 1, close);
}

/** Parse rendered HTML the way the bubble consumes it (`{@html}` on a div). */
function dom(html: string): HTMLElement {
  const host = document.createElement('div');
  host.innerHTML = html;
  return host;
}

function message(overrides: Partial<ChatMessage> = {}): ChatMessage {
  return { id: 'm1', role: 'assistant', content: '', createdAt: 0, streaming: false, lost: false, ...overrides };
}

afterEach(() => {
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('renderMarkdown: blocks', () => {
  it('renders a markdown table as a real table', () => {
    const host = dom(
      renderMarkdown('| name | qty |\n| --- | --- |\n| bolts | 4 |\n| nuts | 12 |'),
    );

    const wrap = host.querySelector('.table-wrap');
    expect(wrap).not.toBeNull();
    const table = wrap?.querySelector('table');
    expect(table).not.toBeNull();
    expect([...table!.querySelectorAll('th')].map((th) => th.textContent)).toEqual([
      'name',
      'qty',
    ]);
    expect(
      [...table!.querySelectorAll('tbody tr')].map((tr) =>
        [...tr.querySelectorAll('td')].map((td) => td.textContent?.trim()).join('/'),
      ),
    ).toEqual(['bolts/4', 'nuts/12']);
  });

  it('renders paragraphs, headings, lists, quotes and rules', () => {
    const host = dom(renderMarkdown('# Title\n\nIntro\n\n- one\n- two\n\n1. first\n2. second\n\n> quoted\n\n---'));

    expect(host.querySelector('h1')?.textContent).toBe('Title');
    expect(host.querySelector('p')?.textContent).toBe('Intro');
    expect([...host.querySelectorAll('ul li')].map((li) => li.textContent)).toEqual(['one', 'two']);
    expect([...host.querySelectorAll('ol li')].map((li) => li.textContent)).toEqual(['first', 'second']);
    expect(host.querySelector('blockquote')?.textContent).toContain('quoted');
    expect(host.querySelector('hr')).not.toBeNull();
  });

  it('renders inline formatting and safe links', () => {
    const host = dom(renderMarkdown('**bold** and *italic* and `cargo **test**` and [docs](https://example.com)'));

    expect(host.querySelector('strong')?.textContent).toBe('bold');
    expect(host.querySelector('em')?.textContent).toBe('italic');
    // Inline code keeps its content verbatim, unformatted.
    expect(host.querySelector('p > code')?.textContent).toBe('cargo **test**');
    expect(host.querySelector('p > code strong')).toBeNull();

    const link = host.querySelector('a');
    expect(link?.getAttribute('href')).toBe('https://example.com');
    expect(link?.getAttribute('target')).toBe('_blank');
    expect(link?.getAttribute('rel')).toBe('noopener noreferrer');
  });

  it('linkifies bare urls', () => {
    const host = dom(renderMarkdown('see https://example.com/docs for details'));
    expect(host.querySelector('a')?.getAttribute('href')).toBe('https://example.com/docs');
  });
});

describe('renderMarkdown: github alerts', () => {
  const CASES = [
    ['NOTE', 'markdown-alert-note', 'Note'],
    ['TIP', 'markdown-alert-tip', 'Tip'],
    ['IMPORTANT', 'markdown-alert-important', 'Important'],
    ['WARNING', 'markdown-alert-warning', 'Warning'],
    ['CAUTION', 'markdown-alert-caution', 'Caution'],
  ] as const;

  it('renders each of the five alert types with its class and title', () => {
    for (const [marker, cls, title] of CASES) {
      const host = dom(renderMarkdown(`> [!${marker}]\n> mind the gap`));
      const alert = host.querySelector(`.markdown-alert.${cls}`);
      expect(alert, marker).not.toBeNull();
      expect(alert!.querySelector('.markdown-alert-title')?.textContent).toBe(title);
      // Icons are text-only markers: no inline svg survives the pipeline.
      expect(alert!.querySelector('svg')).toBeNull();
      expect(alert!.textContent).toContain('mind the gap');
    }
  });

  it('renders nested markdown inside an alert', () => {
    const host = dom(renderMarkdown('> [!NOTE]\n> **bold** and:\n>\n> - one\n> - two'));

    const alert = host.querySelector('.markdown-alert');
    expect(alert).not.toBeNull();
    expect(alert!.querySelector('strong')?.textContent).toBe('bold');
    expect([...alert!.querySelectorAll('li')].map((li) => li.textContent)).toEqual(['one', 'two']);
  });

  it('leaves a plain blockquote as a blockquote', () => {
    const host = dom(renderMarkdown('> just a quote'));

    expect(host.querySelector('.markdown-alert')).toBeNull();
    expect(host.querySelector('blockquote')?.textContent).toContain('just a quote');
  });
});

describe('renderMarkdown: footnotes', () => {
  const FOOTNOTES = 'Here is a ref[^1].\n\n[^1]: the footnote body';

  it('renders the reference with its anchor', () => {
    const host = dom(renderMarkdown(FOOTNOTES));

    const ref = host.querySelector('sup.footnote-ref a');
    expect(ref).not.toBeNull();
    expect(ref!.getAttribute('href')).toBe('#fn1');
    expect(ref!.getAttribute('id')).toBe('fnref1');
    expect(ref!.textContent).toBe('[1]');
  });

  it('renders the footnotes section, item and backref', () => {
    const host = dom(renderMarkdown(FOOTNOTES));

    const section = host.querySelector('section.footnotes');
    expect(section).not.toBeNull();
    expect(section!.querySelector('ol.footnotes-list')).not.toBeNull();

    const item = section!.querySelector('li.footnote-item');
    expect(item?.id).toBe('fn1');
    expect(item!.textContent).toContain('the footnote body');

    const backref = item!.querySelector('a.footnote-backref');
    expect(backref).not.toBeNull();
    expect(backref!.getAttribute('href')).toBe('#fnref1');
  });
});

describe('renderMarkdown: fenced code', () => {
  const RUST = '```rust\nfn main() {\n    let x: u32 = 1; // hi\n}\n```';

  it('highlights the code with theme token classes', () => {
    const host = dom(renderMarkdown(RUST));

    const code = host.querySelector('pre > code.hljs.language-rust');
    expect(code).not.toBeNull();
    expect(code!.querySelector('.hljs-keyword')?.textContent).toBe('fn');
    expect(code!.querySelector('.hljs-comment')?.textContent).toBe('// hi');
    expect(code!.textContent).toContain('let x: u32 = 1;');
  });

  it('labels the block and exposes the raw source to the copy button', () => {
    const host = dom(renderMarkdown(RUST));

    expect(host.querySelector('.code-lang')?.textContent).toBe('rust');
    const button = host.querySelector<HTMLButtonElement>('.code-copy');
    expect(button?.textContent).toBe('Copy');
    // The payload is the unhighlighted source, not the highlighted markup.
    expect(decodeURIComponent(button!.dataset.code!)).toBe('fn main() {\n    let x: u32 = 1; // hi\n}\n');
  });

  it('falls back to escaped text without a language', () => {
    const host = dom(renderMarkdown('```\n<script>alert(1)</script>\n```'));

    expect(host.querySelector('script')).toBeNull();
    const code = host.querySelector('pre > code');
    expect(code?.textContent?.trim()).toBe('<script>alert(1)</script>');
    expect(host.querySelector('.hljs-keyword')).toBeNull();
    expect(host.querySelector('.code-lang')?.textContent).toBe('text');
  });

  it('degrades to plain text for a language outside the bundle', () => {
    const host = dom(renderMarkdown('```fortran\nprogram x\nend\n```'));

    const code = host.querySelector('pre > code');
    expect(code?.querySelector('span')).toBeNull();
    expect(code?.textContent).toContain('program x');
    expect(host.querySelector('.code-lang')?.textContent).toBe('fortran');
  });

  it('covers the languages the backend emits', () => {
    for (const [lang, src] of [
      ['python', 'def f(x):\n    return x + 1'],
      ['typescript', 'const a: string = "x";'],
      ['json', '{"a": 1}'],
      ['bash', 'echo "$HOME"'],
    ] as const) {
      const host = dom(renderMarkdown('```' + lang + '\n' + src + '\n```'));
      const code = host.querySelector('pre > code.hljs');
      expect(code?.querySelector('span[class^="hljs-"]'), lang).not.toBeNull();
    }
  });
});

describe('sanitization', () => {
  it('strips scripts, frames and event handlers', () => {
    const cleaned = sanitizeHtml(
      '<p onclick="alert(1)">ok</p><script>alert(1)</script><iframe src="https://evil.test"></iframe>',
    );

    const host = dom(cleaned);
    expect(host.querySelector('script')).toBeNull();
    expect(host.querySelector('iframe')).toBeNull();
    expect(host.querySelector('p')?.getAttribute('onclick')).toBeNull();
    expect(host.querySelector('p')?.textContent).toBe('ok');
  });

  it('keeps the markup the pipeline produces (token classes, copy payload)', () => {
    const host = dom(renderMarkdown('```rust\nfn main() {}\n```'));

    expect(host.querySelector('.hljs-keyword')).not.toBeNull();
    expect(host.querySelector('.code-copy')?.getAttribute('data-code')).not.toBeNull();
  });

  it('never renders images: a message does not fetch remote resources', () => {
    const host = dom(renderMarkdown('![alt](https://evil.test/x.png)'));

    expect(host.querySelector('img')).toBeNull();
    expect(host.querySelector('pre, table')).toBeNull();
  });
});

describe('renderMarkdown: raw html', () => {
  it('renders details/summary as real elements, open and closed', () => {
    const openHost = dom(
      renderMarkdown('<details open><summary>Expand me</summary>Hidden body</details>'),
    );
    expect(openHost.querySelector('details[open]')).not.toBeNull();
    expect(openHost.querySelector('summary')?.textContent).toBe('Expand me');
    expect(openHost.querySelector('details')?.textContent).toContain('Hidden body');

    const closedHost = dom(
      renderMarkdown('<details><summary>Expand me</summary>Hidden body</details>'),
    );
    expect(closedHost.querySelector('details')).not.toBeNull();
    expect(closedHost.querySelector('details[open]')).toBeNull();
    expect(closedHost.querySelector('summary')?.textContent).toBe('Expand me');
  });

  it('removes html comments silently', () => {
    const host = dom(renderMarkdown('text <!-- hidden --> more'));

    expect(host.innerHTML).not.toContain('<!--');
    expect(host.innerHTML).not.toContain('hidden');
    expect(host.textContent).not.toContain('hidden');
  });

  it('strips script tags with their content', () => {
    const host = dom(renderMarkdown('<script>alert(1)</script>'));

    expect(host.querySelector('script')).toBeNull();
    expect(host.textContent).not.toContain('alert(1)');
  });

  it('strips img tags and event-handler attributes', () => {
    const host = dom(renderMarkdown('before <img src=x onerror="alert(1)"> after'));

    expect(host.querySelector('img')).toBeNull();
    expect(host.innerHTML).not.toContain('onerror');
    expect(host.textContent).toContain('before');
    expect(host.textContent).toContain('after');
  });

  it('keeps harmless inline html', () => {
    const host = dom(renderMarkdown('plain <b>bold</b> <em>italic</em>'));

    expect(host.querySelector('b')?.textContent).toBe('bold');
    expect(host.querySelector('em')?.textContent).toBe('italic');
  });
});

describe('renderMarkdown: math (katex)', () => {
  const MATH_CASES = [
    ['inline dollars', 'energy is $E=mc^2$ in physics', '.katex'],
    ['inline brackets', 'energy is \\(E=mc^2\\) in physics', '.katex'],
    ['display dollars', '$$\\int_0^1 x \\, dx$$', '.katex-display'],
    ['display brackets', '\\[\\int_0^1 x \\, dx\\]', '.katex-display'],
  ] as const;

  it('renders katex markup for all four delimiter forms', () => {
    for (const [name, src, cls] of MATH_CASES) {
      const host = dom(renderMarkdown(src));
      expect(host.querySelector(cls), name).not.toBeNull();
      // `output: 'html'` only: MathML would be stripped by the sanitizer.
      expect(host.querySelector('math'), name).toBeNull();
    }
  });

  it('keeps katex spans with class and inline style through the sanitizer', () => {
    const host = dom(renderMarkdown('$\\alpha\\beta$'));

    const katexRoot = host.querySelector('.katex')!;
    expect(katexRoot.querySelector('.katex-html')).not.toBeNull();
    // KaTeX positions glyphs with inline `style` attributes; the denylist
    // sanitizer keeps them, otherwise formulas collapse into mush.
    expect(katexRoot.querySelector('[style]')).not.toBeNull();
  });

  it('wraps display math in a section the sanitizer keeps', () => {
    const host = dom(renderMarkdown('$$E=mc^2$$'));

    const section = host.querySelector('section');
    expect(section).not.toBeNull();
    expect(section!.querySelector('.katex-display')).not.toBeNull();
  });

  it('renders malformed formulas as degraded markup without throwing', () => {
    const src = 'broken: $\\frac{1}{2$ and \\(\\sqrt{\\) end';

    expect(() => dom(renderMarkdown(src))).not.toThrow();
    const host = dom(renderMarkdown(src));
    // KaTeX's throwOnError:false path emits `katex-error` spans carrying the
    // source in red instead of raising, so one bad formula cannot take the
    // whole bubble down.
    const errors = host.querySelectorAll('.katex-error');
    expect(errors.length).toBe(2);
    expect(errors[0]!.getAttribute('style')).toContain('#cc0000');
    expect(errors[0]!.textContent).toContain('\\frac{1}{2');
    expect(host.textContent).toContain('broken:');
    expect(host.textContent).toContain('end');
  });

  it('does not swallow currency-like text as math', () => {
    const host = dom(renderMarkdown('$100 and $200'));

    // texmath's dollars rule requires a non-space character right after the
    // opening `$` and before the closing one, so prices stay text.
    expect(host.querySelector('.katex')).toBeNull();
    expect(host.textContent).toContain('$100 and $200');
  });

  it('does not turn a lone dollar sign into math', () => {
    const host = dom(renderMarkdown('that costs $5, give me $2'));

    expect(host.querySelector('.katex')).toBeNull();
    expect(host.textContent).toContain('$5, give me $2');
  });
});

describe('code copy integration', () => {
  it('copies the clicked block and flips its label', () => {
    const host = dom(renderMarkdown('```rust\nfn main() {}\n```'));
    const button = host.querySelector<HTMLButtonElement>('.code-copy')!;
    const write = vi.fn();

    expect(handleCodeCopyClick(button, write)).toBe(true);
    expect(write).toHaveBeenCalledWith('fn main() {}\n');
    expect(button.textContent).toBe('Copied');
  });

  it('ignores clicks outside a copy button', () => {
    const host = dom(renderMarkdown('```rust\nfn main() {}\n```'));
    const write = vi.fn();

    expect(handleCodeCopyClick(host.querySelector('code'), write)).toBe(false);
    expect(handleCodeCopyClick(null, write)).toBe(false);
    expect(write).not.toHaveBeenCalled();
  });

  it('copies from the bubble through the delegated listener', () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });

    const target = document.createElement('div');
    document.body.appendChild(target);
    const instance = mount(MessageBubble, {
      target,
      props: { message: message({ content: '```bash\necho "$HOME"\n```' }) },
    });
    flushSync();

    const button = target.querySelector<HTMLButtonElement>('.code-copy')!;
    expect(button).not.toBeNull();
    button.click();

    expect(writeText).toHaveBeenCalledWith('echo "$HOME"\n');
    expect(button.textContent).toBe('Copied');

    unmount(instance);
  });
});

describe('user message rendering', () => {
  it('renders markdown in a user message through the full pipeline', () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });

    const target = document.createElement('div');
    document.body.appendChild(target);
    const instance = mount(MessageBubble, {
      target,
      props: {
        message: message({
          role: 'user',
          content: '| name | qty |\n| --- | --- |\n| bolts | 4 |\n\n- one\n- two',
        }),
      },
    });
    flushSync();

    const bubble = target.querySelector<HTMLElement>('.bubble')!;
    expect(bubble.classList.contains('md')).toBe(true);
    expect(bubble.querySelector('.table-wrap table')).not.toBeNull();
    expect(bubble.querySelectorAll('li')).toHaveLength(2);

    unmount(instance);
  });

  it('sanitizes a user message: script, on* handlers and img are stripped', () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });

    const target = document.createElement('div');
    document.body.appendChild(target);
    const instance = mount(MessageBubble, {
      target,
      props: {
        message: message({
          role: 'user',
          content:
            'hello <script>alert(1)</script><img src="https://evil.example/x.png" onerror="alert(1)"><b onclick="alert(1)">bold</b>',
        }),
      },
    });
    flushSync();

    const bubble = target.querySelector<HTMLElement>('.bubble')!;
    expect(bubble.querySelector('script')).toBeNull();
    expect(bubble.querySelector('img')).toBeNull();
    expect(bubble.querySelector('[onclick]')).toBeNull();
    expect(bubble.querySelector('b')?.textContent).toBe('bold');
    expect(bubble.textContent).toContain('hello');

    unmount(instance);
  });

  it('renders a working copy button for code blocks in user messages', () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });

    const target = document.createElement('div');
    document.body.appendChild(target);
    const instance = mount(MessageBubble, {
      target,
      props: { message: message({ role: 'user', content: '```bash\necho "$HOME"\n```' }) },
    });
    flushSync();

    const button = target.querySelector<HTMLButtonElement>('.code-copy')!;
    expect(button).not.toBeNull();
    button.click();

    expect(writeText).toHaveBeenCalledWith('echo "$HOME"\n');
    expect(button.textContent).toBe('Copied');

    unmount(instance);
  });
});

describe('renderUserMarkdown: line breaks', () => {
  it('turns a single newline into a hard line break', () => {
    const host = dom(renderUserMarkdown('first line\nsecond line'));

    const p = host.querySelector('p')!;
    expect(p.querySelector('br')).not.toBeNull();
    expect(p.innerHTML).toMatch(/first line<br>\s*second line/);
    expect(host.textContent).toContain('first line');
    expect(host.textContent).toContain('second line');
  });

  it('leaves the assistant pipeline without a break for the same input', () => {
    const host = dom(renderMarkdown('first line\nsecond line'));

    expect(host.querySelector('p')!.querySelector('br')).toBeNull();
    expect(host.querySelector('p')!.textContent).toBe('first line\nsecond line');
  });

  it('renders a one-line user message as a single paragraph with no stray break', () => {
    const host = dom(renderUserMarkdown('hello world'));

    const paragraphs = host.querySelectorAll('p');
    expect(paragraphs).toHaveLength(1);
    expect(paragraphs[0]!.textContent).toBe('hello world');
    expect(host.querySelector('br')).toBeNull();
  });

  it('keeps block markdown working in user mode', () => {
    const host = dom(renderUserMarkdown('- one\n- two\n\nparagraph after the list'));

    expect([...host.querySelectorAll('li')].map((li) => li.textContent)).toEqual(['one', 'two']);
    expect(host.querySelector('p')?.textContent).toBe('paragraph after the list');
  });
});

describe('user bubble layout contract', () => {
  it('does not re-space user text with white-space: pre-wrap', () => {
    const userBubble = cssRule(MessageBubbleSource, '.msg.user .bubble');

    expect(userBubble).toMatch(/padding:/);
    expect(userBubble).not.toMatch(/white-space:\s*pre-wrap/);
  });

  it('collapses paragraph margins inside the user bubble', () => {
    expect(cssRule(globalStyles, '.msg.user .bubble p')).toMatch(/margin:\s*0/);
  });
});
