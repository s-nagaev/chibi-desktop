/**
 * File-pane markdown pipeline: a document the user opened on purpose, rendered
 * read-only into the file pane.
 *
 * It cannot reuse the chat pipeline. Chat text is model output, so
 * `markdown.ts` disables the `image` rule outright and forbids `img` in its
 * sanitizer profile: a message has no business fetching remote resources. A
 * document is a different case, and the only copy of the pipeline that would
 * honour that is a second configured instance, because `disable('image')` is
 * per instance and irreversible.
 *
 * Everything else is deliberately identical to chat: same markdown-it options
 * and plugins, the same fenced-block markup (`renderCodeBlock`), the same
 * copy-button handler, the same DOMPurify profile. The one addition is the
 * post-sanitise image allowlist below. Nothing here touches the DOM outside a
 * detached `<template>`; the caller injects the string with `{@html}`.
 */
import DOMPurify from 'dompurify';
import katex from 'katex';
import MarkdownIt, { type MarkdownIt as MarkdownItInstance } from 'markdown-it';
import footnote from 'markdown-it-footnote';
import githubAlerts from 'markdown-it-github-alerts';
import texmath from 'markdown-it-texmath';
import {
  FORBIDDEN_ATTRS,
  FORBIDDEN_TAGS,
  languageOf,
  renderCodeBlock,
} from './markdown';

/**
 * The chat denylist minus `img`: a document may show pictures, and the
 * allowlist below decides which sources survive. Everything that could
 * execute, navigate, or replace the document (`script`, `iframe`, `object`,
 * `embed`, `link`, `meta`, `base`, form controls) stays forbidden.
 */
const VIEWER_FORBIDDEN_TAGS = FORBIDDEN_TAGS.filter((tag) => tag !== 'img');

/**
 * One configured markdown-it instance for file bodies. Mirrors
 * `createRenderer` in `markdown.ts` rule for rule, with the image rule left
 * enabled (`breaks: false`, like assistant prose: a document is not a poem).
 */
function createViewerRenderer(): MarkdownItInstance {
  const instance = new MarkdownIt({
    // Raw HTML in a document becomes real markup; the sanitizer is the
    // security boundary, markdown-it only turns it on.
    html: true,
    linkify: true,
    breaks: false,
  });

  // Wide tables scroll on their own instead of stretching the pane.
  instance.renderer.rules.table_open = () => '<div class="table-wrap"><table>\n';
  instance.renderer.rules.table_close = () => '</table></div>\n';

  // External links leave through the OS browser, never inside the app webview.
  instance.renderer.rules.link_open = (tokens, idx, options) => {
    tokens[idx].attrSet('target', '_blank');
    tokens[idx].attrSet('rel', 'noopener noreferrer');
    return instance.renderer.renderToken(tokens, idx, options);
  };

  // Same plugin set and settings as chat: footnotes, GitHub alerts without
  // icons (the sanitizer would strip their inline SVGs), KaTeX as HTML only.
  instance.use(footnote);
  instance.use(githubAlerts, {
    icons: { note: '', tip: '', important: '', warning: '', caution: '' },
  });
  instance.use(texmath, {
    engine: katex,
    delimiters: ['dollars', 'brackets'],
    katexOptions: { output: 'html', throwOnError: false, trust: false },
  });

  // Mermaid fences bypass the code-block path and leave a placeholder the
  // viewer swaps for a rendered diagram after mount, exactly as in chat.
  instance.renderer.rules.fence = (tokens, idx) => {
    const token = tokens[idx];
    if (languageOf(token.info) === 'mermaid') {
      return `<div class="mermaid" data-src="${encodeURIComponent(token.content)}"></div>\n`;
    }
    return renderCodeBlock(token.content, languageOf(token.info));
  };

  return instance;
}

const mdFile = createViewerRenderer();

/**
 * Absolute `http:`/`https:` source, checked on the raw attribute value.
 *
 * `new URL` without a base rejects relative and protocol-relative (`//host`)
 * references by throwing, so only fully qualified URLs reach the protocol
 * test; `file:`, `javascript:` and `data:` fail it.
 */
function isHttpSource(src: string): boolean {
  try {
    const url = new URL(src);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

/** Split a `srcset` value into candidates, descriptors kept as written. */
function srcsetCandidates(value: string): string[] {
  const candidates: string[] = [];
  let index = 0;
  while (index < value.length) {
    // A candidate starts after the whitespace or separators left by the last one.
    while (index < value.length && (value[index] === ',' || /\s/.test(value[index]))) {
      index += 1;
    }
    const start = index;
    while (index < value.length && value[index] !== ',') index += 1;
    const candidate = value.slice(start, index).trim();
    if (candidate !== '') candidates.push(candidate);
  }
  return candidates;
}

/** A `srcset` width or density descriptor, the only shape allowed after a URL. */
const SRCSET_DESCRIPTOR = /^\d+(\.\d+)?[wx]$/;

/**
 * One `srcset` candidate, accepted only if its URL is http(s) and every token
 * after it is a real width or density descriptor. The descriptor check matters
 * for malformed input such as `"https://ok/a.png 1x file:///etc/passwd 2x"`,
 * which has no comma between its two URLs: the first token passes the source
 * test and the second one would otherwise stay in the attribute untouched.
 */
function isHttpCandidate(candidate: string): boolean {
  const [url, ...descriptors] = candidate.split(/\s+/);
  if (!isHttpSource(url.replace(/,+$/, ''))) return false;
  return descriptors.every((descriptor) => SRCSET_DESCRIPTOR.test(descriptor));
}

/**
 * Keep only http(s) candidates in a `srcset`, dropping the attribute when none
 * survive. Candidate by candidate validation is what makes the allowlist hold:
 * DOMPurify tests a URL attribute as a whole, so a list whose first entry is
 * http(s) otherwise carries every later entry through untouched.
 */
function pruneSrcset(element: Element): void {
  const value = element.getAttribute('srcset');
  if (value === null) return;
  const candidates = srcsetCandidates(value);
  const kept = candidates.filter(isHttpCandidate);
  if (kept.length === 0) element.removeAttribute('srcset');
  else if (kept.length !== candidates.length) element.setAttribute('srcset', kept.join(', '));
}

/** Attributes through which an element names something to load. */
const SOURCE_ATTRS = ['src', 'poster'];

/**
 * Source allowlist, applied after sanitising so nothing can reassemble a
 * dropped source afterwards. A `<template>` keeps the parse inert: no request
 * is issued while the document is inspected.
 *
 * Every element in the result may load from http(s) only: `src` and `poster`
 * (an `<img>`, a `<picture>` child `<source>`, but also `<video>`, `<audio>`
 * and `<track>`, which the html profile lets through) and every `srcset`
 * candidate, since a single bad entry would otherwise ride along with a good
 * first one. Local relative images are not previewed here, because the binary
 * read path does not exist yet (it arrives with the media protocol task); a
 * relative source is removed like any other, and an element left without a
 * single usable source goes with it, alt text included.
 */
function dropNonHttpSources(html: string): string {
  const template = document.createElement('template');
  template.innerHTML = html;
  for (const element of Array.from(template.content.querySelectorAll('*'))) {
    pruneSrcset(element);
    for (const attr of SOURCE_ATTRS) {
      const value = element.getAttribute(attr);
      if (value !== null && !isHttpSource(value)) element.removeAttribute(attr);
    }
  }
  // Nothing left to load: an element whose every source was dropped points
  // nowhere, so it does not stay behind as an empty placeholder.
  for (const element of Array.from(template.content.querySelectorAll('img, source'))) {
    if (element.getAttribute('src') === null && element.getAttribute('srcset') === null) {
      element.remove();
    }
  }
  return template.innerHTML;
}

/** Render one file body to sanitised HTML for `{@html}`. */
export function renderFileMarkdown(src: string): string {
  const html = DOMPurify.sanitize(mdFile.render(src), {
    USE_PROFILES: { html: true },
    FORBID_TAGS: VIEWER_FORBIDDEN_TAGS,
    FORBID_ATTR: FORBIDDEN_ATTRS,
    ADD_ATTR: ['target', 'rel', 'data-code'],
  });
  return dropNonHttpSources(html);
}
