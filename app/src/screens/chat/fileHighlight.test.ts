import { describe, expect, it } from 'vitest';

import { AUTO_DETECT_LIMIT_CHARS, highlightSource, lineCount } from './fileHighlight';

const XSS = 'const s = "<script>alert(1)</script>";\n// <img onerror="x"> & more\n';

/** Parses the highlight HTML and reports any element the source could inject. */
function hasInjectedElement(html: string): boolean {
  const host = document.createElement('div');
  host.innerHTML = html;
  return host.querySelector('script, img, a, iframe, svg') !== null;
}

describe('highlightSource', () => {
  it('highlights a known language with hljs token spans', () => {
    const html = highlightSource('const answer = 42;', 'javascript');
    expect(html).toContain('hljs-');
    expect(html).toContain('hljs-keyword');
    expect(html).toContain('42');
  });

  it('falls back to auto-detection for a small unknown-language file', () => {
    const source = 'fn main() {\n    println!("hi");\n}\n';
    const html = highlightSource(source, null);
    expect(html).toContain('hljs-');
    expect(html).toContain('main');
  });

  it('keeps an unregistered language on the auto-detect fallback', () => {
    const source = 'fn main() {\n    println!("hi");\n}\n';
    const html = highlightSource(source, 'not-a-registered-language');
    expect(html).toContain('hljs-');
    expect(html).toContain('main');
  });

  it('leaves a large unknown-language file as escaped plain text', () => {
    const source = '<b>bold</b> plain\n'.repeat(8000);
    expect(source.length).toBeGreaterThan(AUTO_DETECT_LIMIT_CHARS);
    const html = highlightSource(source, null);
    expect(html).not.toContain('hljs-');
    expect(html).toContain('&lt;b&gt;bold&lt;/b&gt; plain');
    expect(html).not.toContain('<b>');
  });

  it('escapes markup in a known-language file', () => {
    const html = highlightSource(XSS, 'javascript');
    expect(html).not.toContain('<script');
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;');
    expect(html).toContain('&amp;');
    expect(hasInjectedElement(html)).toBe(false);
  });

  it('escapes markup on the plain fallback path', () => {
    const html = highlightSource(XSS, null);
    expect(html).not.toContain('<script');
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;');
    expect(html).toContain('&amp;');
    expect(hasInjectedElement(html)).toBe(false);
  });

  it('escapes markup for a large unknown-language file', () => {
    const source = `${'plain line\n'.repeat(12000)}<script>alert(1)</script> & <img onerror="x">`;
    expect(source.length).toBeGreaterThan(AUTO_DETECT_LIMIT_CHARS);
    const html = highlightSource(source, null);
    expect(html).not.toContain('<script');
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('&amp;');
    expect(hasInjectedElement(html)).toBe(false);
  });
});

describe('lineCount', () => {
  it('counts lines without adding an extra line for a trailing newline', () => {
    expect(lineCount('a\n')).toBe(1);
    expect(lineCount('a\nb')).toBe(2);
    expect(lineCount('a\nb\n')).toBe(2);
    expect(lineCount('')).toBe(1);
    expect(lineCount('one line')).toBe(1);
  });
});
