import { afterEach, describe, expect, it } from 'vitest';

import { renderFileMarkdown } from './fileMarkdown';

/** Parse rendered HTML the way the viewer consumes it (`{@html}` on a div). */
function dom(html: string): HTMLElement {
  const host = document.createElement('div');
  host.innerHTML = html;
  return host;
}

afterEach(() => {
  document.body.innerHTML = '';
});

describe('renderFileMarkdown: blocks', () => {
  it('renders headings, lists and tables with the shared prose markup', () => {
    const host = dom(
      renderFileMarkdown(
        '# Title\n\n- one\n- two\n\n| name | qty |\n| --- | --- |\n| bolts | 4 |',
      ),
    );

    expect(host.querySelector('h1')?.textContent).toBe('Title');
    expect([...host.querySelectorAll('li')].map((li) => li.textContent)).toEqual(['one', 'two']);

    const wrap = host.querySelector('.table-wrap');
    expect(wrap).not.toBeNull();
    expect(wrap?.querySelector('table')).not.toBeNull();
  });

  it('renders a fenced block with the code header and highlighted body', () => {
    const host = dom(renderFileMarkdown('```js\nconst n = 1;\n```'));

    const head = host.querySelector('.code-head');
    expect(head?.querySelector('.code-lang')?.textContent).toBe('js');
    expect(head?.querySelector('.code-copy')).not.toBeNull();
    const code = host.querySelector('pre code.hljs');
    expect(code).not.toBeNull();
    expect(code!.textContent).toContain('const n = 1;');
  });

  it('emits a mermaid placeholder instead of a code block for a mermaid fence', () => {
    const host = dom(renderFileMarkdown('```mermaid\ngraph TD;\nA-->B;\n```'));

    const placeholder = host.querySelector('div.mermaid');
    expect(placeholder).not.toBeNull();
    expect(decodeURIComponent(placeholder!.getAttribute('data-src') ?? '')).toContain('A-->B');
    expect(host.querySelector('.code-head')).toBeNull();
  });

  it('renders katex markup for inline math', () => {
    const host = dom(renderFileMarkdown('value is $x$'));

    expect(host.querySelector('.katex')).not.toBeNull();
  });
});

describe('renderFileMarkdown: images', () => {
  it('keeps an http and an https image', () => {
    const host = dom(
      renderFileMarkdown('![a](http://example.com/a.png)\n\n![b](https://example.com/b.png)'),
    );

    const sources = [...host.querySelectorAll('img')].map((img) => img.getAttribute('src'));
    expect(sources).toEqual(['http://example.com/a.png', 'https://example.com/b.png']);
  });

  it('drops file, javascript, data and relative images', () => {
    const html = renderFileMarkdown(
      [
        '![f](file:///etc/passwd)',
        '![j](javascript:alert(1))',
        '![d](data:image/png;base64,AAAA)',
        '![r](./local.png)',
        '![p](/absolute.png)',
        '![s](//cdn.example.com/x.png)',
      ].join('\n\n'),
    );

    // markdown-it refuses some schemes outright and leaves their source as
    // text; the others arrive as `<img>` and the allowlist removes them, alt
    // text included. Either way no image element survives.
    expect(dom(html).querySelectorAll('img')).toHaveLength(0);
    expect(html).not.toContain('<img');
  });

  it('keeps only the http candidates of a mixed srcset', () => {
    const host = dom(
      renderFileMarkdown(
        '<img src="https://ok.example/a.png" srcset="https://ok.example/a.png 1x, file:///etc/passwd 2x">',
      ),
    );

    const img = host.querySelector('img');
    expect(img).not.toBeNull();
    expect(img!.getAttribute('src')).toBe('https://ok.example/a.png');

    const srcset = img!.getAttribute('srcset') ?? '';
    expect(srcset).toBe('https://ok.example/a.png 1x');
    expect(srcset).not.toContain('file:');
  });

  it('drops relative, protocol-relative and data srcset candidates', () => {
    const html = renderFileMarkdown(
      [
        '<img src="https://ok.example/a.png" srcset="./secret.png 2x">',
        '<img src="https://ok.example/b.png" srcset="//evil.example/x.png 2x">',
        '<img src="https://ok.example/c.png" srcset="data:image/png;base64,AAAA 2x">',
      ].join('\\n\\n'),
    );

    const images = [...dom(html).querySelectorAll('img')];
    expect(images.map((img) => img.getAttribute('srcset'))).toEqual([null, null, null]);
    expect(html).not.toContain('secret.png');
    expect(html).not.toContain('evil.example');
    expect(html).not.toContain('base64');
  });

  it('drops a malformed srcset that hides a second url without a separator', () => {
    const html = renderFileMarkdown(
      '<img src="https://ok.example/a.png" srcset="https://ok.example/a.png 1x file:///etc/passwd 2x">',
    );
    const host = dom(html);

    expect(host.querySelector('img')?.hasAttribute('srcset')).toBe(false);
    expect(html).not.toContain('passwd');
  });

  it('validates the source elements of a picture', () => {
    const html = renderFileMarkdown(
      '<picture><source srcset="https://ok.example/b.png 1x, file:///etc/passwd 2x"><img src="https://ok.example/a.png"></picture>',
    );
    const host = dom(html);

    const source = host.querySelector('picture > source');
    expect(source?.getAttribute('srcset')).toBe('https://ok.example/b.png 1x');
    expect(host.querySelector('picture > img')?.getAttribute('src')).toBe(
      'https://ok.example/a.png',
    );
    expect(html).not.toContain('passwd');
  });

  it('keeps the same rule for media elements the profile allows', () => {
    const html = renderFileMarkdown(
      '<video src="./clip.mp4" poster="https://ok.example/p.png"></video><audio src="local.mp3"></audio>',
    );
    const host = dom(html);

    expect(host.querySelector('video')?.hasAttribute('src')).toBe(false);
    expect(host.querySelector('video')?.getAttribute('poster')).toBe('https://ok.example/p.png');
    expect(host.querySelector('audio')?.hasAttribute('src')).toBe(false);
    expect(html).not.toContain('clip.mp4');
    expect(html).not.toContain('local.mp3');
  });

  it('removes a picture source left without a usable candidate', () => {
    const html = renderFileMarkdown(
      '<picture><source srcset="./local.png 2x"><img src="https://ok.example/a.png"></picture>',
    );
    const host = dom(html);

    expect(host.querySelector('source')).toBeNull();
    expect(host.querySelector('picture > img')).not.toBeNull();
    expect(html).not.toContain('local.png');
  });
});

describe('renderFileMarkdown: sanitising', () => {
  it('strips script, iframe and inline svg', () => {
    const html = renderFileMarkdown(
      '<script>alert(1)</script>\n\n<iframe src="https://example.com"></iframe>\n\n<svg onload="alert(1)"><foreignObject><p>x</p></foreignObject></svg>',
    );

    const host = dom(html);
    expect(host.querySelector('script')).toBeNull();
    expect(host.querySelector('iframe')).toBeNull();
    expect(host.querySelector('svg')).toBeNull();
    expect(host.querySelector('foreignObject')).toBeNull();
  });

  it('strips event handler attributes from markup it keeps', () => {
    const html = renderFileMarkdown('<p onerror="alert(1)" onclick="alert(2)">text</p>');

    const paragraph = dom(html).querySelector('p');
    expect(paragraph?.textContent).toBe('text');
    expect(paragraph?.hasAttribute('onerror')).toBe(false);
    expect(paragraph?.hasAttribute('onclick')).toBe(false);
  });

  it('keeps the copy payload while forbidding the srcdoc escape hatch', () => {
    const html = renderFileMarkdown('```text\nraw source\n```');

    const button = dom(html).querySelector('.code-copy') as HTMLButtonElement | null;
    expect(decodeURIComponent(button?.dataset.code ?? '')).toBe('raw source\n');
    expect(html).not.toContain('srcdoc');
  });
});
