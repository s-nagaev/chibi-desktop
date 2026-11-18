import { beforeAll, describe, expect, it } from 'vitest';

import { renderMarkdown } from './markdown';
import { renderMermaidPlaceholders } from './mermaid-render';

/**
 * Regression suite for the real (unmocked) mermaid pipeline.
 *
 * The mocked suite in mermaid.test.ts exercises the resolve/reject plumbing,
 * but it cannot see what mermaid actually emits — which is exactly where the
 * one blocker lived: with default settings mermaid 12 puts diagram labels
 * into `<foreignObject>` as html, and DOMPurify hard-strips `foreignObject`
 * (static `svgDisallowed` list, outside every USE_PROFILES allowlist), so
 * sanitized diagrams lost all their text. The `htmlLabels: false` config in
 * mermaid-render.ts makes labels plain `<text>`, and these tests pin that
 * end to end: real parser → real SVG → sanitizer → insertion.
 *
 * jsdom has no SVG layout engine, so the geometry calls the renderer measures
 * text with are stubbed; parsing, serialization and sanitization stay real.
 */
beforeAll(() => {
  const bbox = () => ({ x: 0, y: 0, width: 120, height: 24 });
  const ctm = {
    a: 1,
    b: 0,
    c: 0,
    d: 1,
    e: 0,
    f: 0,
    inverse: () => ({ ...ctm }),
    multiply: () => ({ ...ctm }),
  };
  Object.assign(SVGElement.prototype, {
    getBBox: bbox,
    getComputedTextLength: () => 60,
    getScreenCTM: () => ({ ...ctm, inverse: () => ({ ...ctm }), multiply: () => ({ ...ctm }) }),
    getCTM: () => ({ ...ctm, inverse: () => ({ ...ctm }), multiply: () => ({ ...ctm }) }),
  });
  Element.prototype.getBoundingClientRect = () =>
    ({
      x: 0,
      y: 0,
      width: 800,
      height: 600,
      top: 0,
      left: 0,
      right: 800,
      bottom: 600,
      toJSON: () => ({}),
    }) as DOMRect;
});

// Diagram types whose default output uses html labels (verified against
// mermaid 12.3.0); each must keep its label text after sanitization.
const CASES: Array<[string, string, string[]]> = [
  ['flowchart', 'flowchart TD\n  Start --> End', ['Start', 'End']],
  ['classDiagram', 'classDiagram\n  Animal : +String name', ['Animal']],
  [
    'stateDiagram-v2',
    'stateDiagram-v2\n  [*] --> Idle\n  Idle --> Running',
    ['Idle', 'Running'],
  ],
  ['erDiagram', 'erDiagram\n  CUSTOMER ||--o{ ORDER : places', ['CUSTOMER', 'ORDER']],
  ['journey', 'journey\n  title Day\n  section Work\n    Make tea: 5: Me', ['Make tea']],
];

describe('real mermaid render → sanitize → insert', () => {
  it.each(CASES)('%s labels survive the full pipeline', async (_name, source, labels) => {
    const host = document.createElement('div');
    host.innerHTML = renderMarkdown('```mermaid\n' + source + '\n```');
    await renderMermaidPlaceholders(host);

    expect(host.querySelector('.mermaid-error')).toBeNull();
    const svg = host.querySelector('.mermaid svg');
    expect(svg).not.toBeNull();
    expect(host.querySelector('.mermaid')?.getAttribute('data-mermaid-state')).toBe('done');

    // The regression this pins: html labels are not an option, because
    // DOMPurify removes foreignObject element and contents wholesale.
    expect(svg!.querySelector('foreignObject')).toBeNull();

    const text = svg!.textContent ?? '';
    for (const label of labels) {
      expect(text).toContain(label);
    }
  });

  it('keeps diagram structure (shapes, styles) while dropping nothing visual', async () => {
    const host = document.createElement('div');
    host.innerHTML = renderMarkdown('```mermaid\nflowchart TD\n  Start --> End\n```');
    await renderMermaidPlaceholders(host);

    const svg = host.querySelector('.mermaid svg');
    expect(svg).not.toBeNull();
    // Shapes and the mermaid theming stylesheet survive the svg profile.
    expect(svg!.querySelectorAll('path').length).toBeGreaterThan(0);
    expect(svg!.querySelector('style')).not.toBeNull();
    // Remote-resource tags are forbidden, matching the message pipeline.
    expect(svg!.querySelector('image')).toBeNull();
  });
});
