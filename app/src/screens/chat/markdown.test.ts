import { describe, expect, it } from 'vitest';

import { parseMarkdown, renderInline } from './markdown';

describe('renderInline', () => {
  it('escapes HTML before applying markup', () => {
    expect(renderInline('<script>alert(1)</script>')).toBe(
      '&lt;script&gt;alert(1)&lt;/script&gt;',
    );
  });

  it('renders inline code and shields it from other rules', () => {
    expect(renderInline('run `cargo **test**` now')).toBe(
      'run <code>cargo **test**</code> now',
    );
  });

  it('renders bold and italic', () => {
    expect(renderInline('**bold** and *italic* and _also_')).toBe(
      '<strong>bold</strong> and <em>italic</em> and <em>also</em>',
    );
  });

  it('renders only safe links', () => {
    expect(renderInline('[docs](https://example.com)')).toBe(
      '<a href="https://example.com" target="_blank" rel="noopener noreferrer">docs</a>',
    );
    expect(renderInline('[x](javascript:alert(1))')).toBe('[x](javascript:alert(1))');
  });
});

describe('parseMarkdown', () => {
  it('parses paragraphs, headings and lists', () => {
    const blocks = parseMarkdown('# Title\n\nIntro text\n\n- one\n- two\n\n1. first\n2. second');
    expect(blocks).toEqual([
      { type: 'h1', text: 'Title' },
      { type: 'p', text: 'Intro text' },
      { type: 'ul', items: ['one', 'two'] },
      { type: 'ol', items: ['first', 'second'] },
    ]);
  });

  it('parses fenced code blocks with their language', () => {
    const blocks = parseMarkdown('```rust\nfn main() {}\n```');
    expect(blocks).toEqual([{ type: 'code', lang: 'rust', code: 'fn main() {}' }]);
  });

  it('treats an unclosed fence as code to the end', () => {
    const blocks = parseMarkdown('text\n\n```\ncode line');
    expect(blocks).toEqual([
      { type: 'p', text: 'text' },
      { type: 'code', lang: '', code: 'code line' },
    ]);
  });

  it('caps heading depth at h3 and supports blockquotes and rules', () => {
    const blocks = parseMarkdown('#### deep\n> quoted\n---');
    expect(blocks.map((b) => b.type)).toEqual(['h3', 'blockquote', 'hr']);
  });

  it('escapes html inside code fences at render time (raw text kept)', () => {
    const blocks = parseMarkdown('```\n<script>x</script>\n```');
    expect(blocks[0]).toMatchObject({ type: 'code', code: '<script>x</script>' });
  });
});
