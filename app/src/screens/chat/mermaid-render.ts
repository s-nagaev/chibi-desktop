/**
 * Post-render Mermaid step (plan task 4).
 *
 * Mermaid cannot be a string plugin: diagrams render to SVG asynchronously and
 * the pipeline is a synchronous string transform that runs per streamed delta.
 * Instead the fence rule leaves a placeholder `<div class="mermaid"
 * data-src="...">` in the sanitised HTML (see markdown.ts), and this module
 * swaps each placeholder for the rendered diagram once the bubble is in the
 * DOM.
 *
 * Rendering is settled-stream only (MessageBubble skips the call while
 * `message.streaming`), so a half-received diagram is never sent to the
 * parser. A module-level cache keyed by the encoded source keeps repeated
 * renders cheap: the same diagram source in two messages, or the same message
 * re-rendered after a delta, resolves without touching the parser again.
 */
import DOMPurify from 'dompurify';

/** Maximum number of rendered diagrams kept in the memo cache. */
const CACHE_LIMIT = 50;

/**
 * Rendered SVG per encoded diagram source (`data-src` value). Insertion order
 * acts as the recency order: reusing an entry refreshes it, inserting past the
 * limit evicts the oldest one.
 */
const cache = new Map<string, string>();

/** Lazily resolved mermaid module, configured once on first use. */
let mermaidPromise: Promise<typeof import('mermaid')['default']> | null = null;

/** Unique-render-id counter; mermaid requires a fresh id per render call. */
let renderId = 0;

function loadMermaid(): Promise<typeof import('mermaid')['default']> {
  mermaidPromise ??= import('mermaid').then((module) => {
    // `htmlLabels: false` (the v12 root-level knob, which takes precedence
    // over the deprecated per-diagram settings) makes diagram labels plain
    // `<text>` instead of html inside `foreignObject`. DOMPurify hard-strips
    // `foreignObject` — it sits in DOMPurify's static svgDisallowed list,
    // outside every USE_PROFILES allowlist — so html labels would be
    // sanitized into nothing; SVG text labels survive.
    module.default.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      htmlLabels: false,
    });
    return module.default;
  });
  return mermaidPromise;
}

function cacheSet(key: string, svg: string): void {
  cache.delete(key);
  cache.set(key, svg);
  if (cache.size > CACHE_LIMIT) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
}

/**
 * Sanitiser for mermaid's SVG output. The svg profile is enough on its own:
 * with `htmlLabels: false` mermaid emits only real SVG elements, so the html
 * profile adds nothing (and could not rescue `foreignObject` anyway — it is
 * in DOMPurify's static svgDisallowed list, stripped under every profile).
 * `image` is forbidden to match the message pipeline's no-remote-resource
 * rule; `<style>` stays, since mermaid's own theming CSS lives there.
 */
function sanitizeDiagramSvg(svg: string): string {
  return DOMPurify.sanitize(svg, {
    USE_PROFILES: { svg: true, svgFilters: true },
    FORBID_TAGS: ['image', 'img'],
    FORBID_ATTR: ['srcdoc'],
  });
}

/**
 * Fallback for a diagram mermaid refuses to parse: a compact error box that
 * still shows the source as escaped text, so the model's intent stays visible
 * instead of vanishing (documented choice from the plan: error box with the
 * source, not a silent placeholder).
 */
function errorFallback(source: string): string {
  return (
    '<div class="mermaid-error"><span>Diagram failed to render</span>' +
    `<pre><code>${escapeText(source)}</code></pre></div>`
  );
}

function escapeText(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/** Percent-decode that never throws, for untrusted `data-src` shown in the
 * error fallback: a malformed value degrades to itself. Mirrors `decodeCode`
 * in markdown.ts. */
function tryDecode(payload: string): string {
  try {
    return decodeURIComponent(payload);
  } catch {
    return payload;
  }
}

/**
 * Replace every unprocessed `.mermaid[data-src]` placeholder under `root`
 * with its rendered SVG (cache hit) or the error fallback (any failure).
 *
 * The whole snapshot is claimed synchronously — every placeholder gets its
 * `data-mermaid-state` marker before the first await — so a pass started
 * while this one is still awaiting its parses cannot pick up a placeholder
 * that is already being rendered, and each diagram parses exactly once.
 */
export async function renderMermaidPlaceholders(root: ParentNode): Promise<void> {
  const placeholders = Array.from(
    root.querySelectorAll<HTMLElement>(
      '.mermaid[data-src]:not([data-mermaid-state])',
    ),
  );
  if (placeholders.length === 0) return;

  for (const placeholder of placeholders) {
    placeholder.setAttribute('data-mermaid-state', 'pending');
  }
  await Promise.all(placeholders.map(renderOne));
}

/**
 * One diagram: cache lookup, parse, sanitize, swap in. Everything runs inside
 * a try/catch, so a failure — a malformed `data-src`, a parse error, anything
 * else — is contained here and leaves the error fallback on that placeholder
 * only; the pass resolves and the bubble effect survives.
 */
async function renderOne(placeholder: HTMLElement): Promise<void> {
  const encoded = placeholder.getAttribute('data-src') ?? '';
  try {
    // `data-src` is untrusted input (a message can hand-write a placeholder),
    // so decoding is inside the try: an undecodable or empty value lands in
    // the error fallback below, never in the parser and never out of this
    // function.
    const source = decodeURIComponent(encoded);

    let svg = cache.get(encoded);
    if (svg === undefined) {
      const mermaid = await loadMermaid();
      const { svg: raw } = await mermaid.render(`mermaid-diagram-${renderId++}`, source);
      svg = sanitizeDiagramSvg(raw);
      cacheSet(encoded, svg);
    }

    placeholder.setAttribute('data-mermaid-state', 'done');
    placeholder.innerHTML = svg;
  } catch {
    placeholder.setAttribute('data-mermaid-state', 'error');
    placeholder.innerHTML = errorFallback(tryDecode(encoded));
  }
}

/** Test hook: clears the memo cache and the lazy mermaid promise. */
export function resetMermaidCache(): void {
  cache.clear();
  mermaidPromise = null;
}
