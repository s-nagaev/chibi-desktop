/**
 * Chat-message markdown pipeline (design-doc §4 and §7).
 *
 * markdown-it renders the message body (paragraphs, headings, lists, quotes,
 * tables, links, fences); highlight.js colours fenced code with semantic token
 * classes that the active theme turns into colours through the `--syn-*`
 * tokens, so code restyles with the chrome in every palette; DOMPurify is the
 * last stage, because message text is model output and therefore untrusted.
 *
 * Nothing here touches the DOM: the caller injects the sanitised string with
 * `{@html}`.
 */
import DOMPurify from 'dompurify';
import katex from 'katex';
import hljs from 'highlight.js/lib/common';
import MarkdownIt, { type MarkdownIt as MarkdownItInstance } from 'markdown-it';
import footnote from 'markdown-it-footnote';
import githubAlerts from 'markdown-it-github-alerts';
import texmath from 'markdown-it-texmath';
import 'katex/dist/katex.min.css';

/** Fenced block with no usable info string falls back to this label. */
const PLAIN_TEXT = 'text';

/** How long the copy button reads "Copied" before it flips back. */
const COPIED_LABEL_MS = 1200;

const ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

function escapeHtml(src: string): string {
  return src.replace(/[&<>"']/g, (ch) => ESCAPES[ch]);
}

/**
 * One configured markdown-it instance. Both chat roles share every rule and
 * plugin; the only knob is `breaks`, so a single factory keeps the assistant
 * and user pipelines from drifting apart.
 *
 * `breaks: false` for assistant prose: model output is not a poem, a stray
 * newline inside a paragraph is a soft wrap. `breaks: true` for user input,
 * where a single newline is a deliberate line break the bubble has to show
 * (the user bubble does not rely on `white-space: pre-wrap`).
 */
function createRenderer(breaks: boolean): MarkdownItInstance {
  const instance = new MarkdownIt({
    // Raw HTML in a message becomes real markup; the sanitizer below is the
    // security boundary, markdown-it only turns it on.
    html: true,
    // Bare URLs become links, as in every chat client.
    linkify: true,
    breaks,
  });

  // Images would pull remote resources into the webview, which a chat message has
  // no business doing: the image rule is off, so `![alt](url)` keeps its text
  // (the URL surviving as an ordinary link) instead of becoming an `<img>`.
  instance.disable('image');

  // Wide tables scroll on their own instead of stretching the bubble.
  instance.renderer.rules.table_open = () => '<div class="table-wrap"><table>\n';
  instance.renderer.rules.table_close = () => '</table></div>\n';

  // External links leave through the OS browser, never inside the app webview.
  instance.renderer.rules.link_open = (tokens, idx, options) => {
    tokens[idx].attrSet('target', '_blank');
    tokens[idx].attrSet('rel', 'noopener noreferrer');
    return instance.renderer.renderToken(tokens, idx, options);
  };

  // GitHub-style alerts (`> [!NOTE]`) and footnotes. Alert icons are disabled:
  // the plugin's inline SVGs would be stripped by the sanitizer below anyway, so
  // the title is rendered as plain text (`[!NOTE]` → "Note" with the type class).
  instance.use(footnote);
  instance.use(githubAlerts, {
    icons: { note: '', tip: '', important: '', warning: '', caution: '' },
  });

  // TeX math in all four conventional delimiter forms ($...$, $$...$$,
  // \(...\), \[...\]). `output: 'html'` only: the sanitizer below strips
  // `<math>` markup, so MathML would be dead weight; `throwOnError: false`
  // renders malformed formulas as red source text instead of raising, which
  // keeps a bad model output from breaking the whole bubble render.
  instance.use(texmath, {
    engine: katex,
    delimiters: ['dollars', 'brackets'],
    katexOptions: { output: 'html', throwOnError: false, trust: false },
  });

  // Mermaid diagrams bypass the code-block path entirely: the fence rule leaves
  // a placeholder div carrying the percent-encoded source, and the async
  // post-render step in mermaid-render.ts swaps it for a sanitised SVG once the
  // bubble is idle. The value is encoded explicitly, so the attribute can never
  // break out of its quotes, however exotic the diagram source is.
  instance.renderer.rules.fence = (tokens, idx) => {
    const token = tokens[idx];
    if (languageOf(token.info) === 'mermaid') {
      return `<div class="mermaid" data-src="${encodeURIComponent(token.content)}"></div>\n`;
    }
    return renderCodeBlock(token.content, languageOf(token.info));
  };

  return instance;
}

/** Assistant pipeline: model prose, `breaks: false`. */
const md = createRenderer(false);

/** User pipeline: chat input, `breaks: true` so a lone newline stays visible. */
const mdUser = createRenderer(true);

/**
 * First token of a fence info string, lowercased (`rust`, `js`, `bash`).
 * Shared with the file-pane pipeline (`fileMarkdown.ts`), which installs the
 * same fence rule on its own instance.
 */
export function languageOf(info: string): string {
  const [first = ''] = info.trim().split(/\s+/);
  return first.toLowerCase();
}

function highlight(code: string, lang: string): string {
  if (lang !== PLAIN_TEXT && hljs.getLanguage(lang)) {
    try {
      return hljs.highlight(code, { language: lang, ignoreIllegals: true }).value;
    } catch {
      // Registered language that still refuses the input: plain text is fine.
    }
  }
  return escapeHtml(code);
}

/**
 * One fenced block: a header with the language and a copy button, then the
 * highlighted body. The button carries the raw source in `data-code` so the
 * bubble can stay a single sanitised HTML island and still copy code.
 *
 * Exported because the file-pane pipeline renders the same block markup; a
 * second copy of this string would drift from the `.code-head` styles.
 */
export function renderCodeBlock(code: string, lang: string): string {
  const label = lang || PLAIN_TEXT;
  return (
    '<div class="code-head">' +
    `<span class="code-lang">${escapeHtml(label)}</span>` +
    `<button type="button" class="code-copy" data-code="${escapeHtml(encodeURIComponent(code))}">Copy</button>` +
    '</div>\n' +
    `<pre><code class="hljs language-${escapeHtml(label)}">${highlight(code, lang)}</code></pre>\n`
  );
}

function decodeCode(payload: string): string {
  try {
    return decodeURIComponent(payload);
  } catch {
    return payload;
  }
}

/**
 * Tags a chat message has no business carrying. A denylist on top of the
 * DOMPurify default html profile, not a custom allowlist: the profile keeps
 * the markup the pipeline and plugins produce (KaTeX spans, footnote links,
 * `details`/`summary`), while these entries only drop what could execute,
 * navigate, or fetch remote resources (`img` included, so a message never
 * loads remote images).
 *
 * `button` is deliberately absent: the pipeline's own copy control
 * (`renderCodeBlock`) is a `<button>`, so forbidding the tag would break it.
 * A message-authored `<button>` is inert anyway — event handlers are stripped
 * and `form` is forbidden, so there is nothing to submit or trigger.
 *
 * Exported as the shared denylist: `fileMarkdown.ts` uses the same list minus
 * `img`, which a document viewer has to allow.
 */
export const FORBIDDEN_TAGS = [
  'script',
  'iframe',
  'object',
  'embed',
  'form',
  'input',
  'select',
  'textarea',
  'link',
  'meta',
  'base',
  'img',
];

/**
 * Attributes a chat message has no business carrying. Event-handler
 * attributes (`on*`) never appear here because DOMPurify's default html
 * allowlist does not permit any of them (see the `onclick` test); `srcdoc`
 * is denied explicitly as the iframe inline-document escape hatch.
 *
 * Exported as the shared denylist for both pipelines.
 */
export const FORBIDDEN_ATTRS = ['srcdoc'];

/**
 * Final pipeline stage: drops anything a message has no business carrying
 * (scripts, event handlers, frames) while keeping the markup markdown-it and
 * highlight.js produced, including the token classes and the copy payload.
 */
export function sanitizeHtml(html: string): string {
  return DOMPurify.sanitize(html, {
    USE_PROFILES: { html: true },
    FORBID_TAGS: FORBIDDEN_TAGS,
    FORBID_ATTR: FORBIDDEN_ATTRS,
    ADD_ATTR: ['target', 'rel', 'data-code'],
  });
}

/** Render one assistant message body to sanitised HTML for `{@html}`. */
export function renderMarkdown(src: string): string {
  return sanitizeHtml(md.render(src));
}

/**
 * Render one user message body to sanitised HTML for `{@html}`. Same pipeline
 * as `renderMarkdown`, but a lone newline is a hard line break (`breaks: true`),
 * so the user bubble keeps the textarea's line breaks without `white-space:
 * pre-wrap`.
 */
export function renderUserMarkdown(src: string): string {
  return sanitizeHtml(mdUser.render(src));
}

/**
 * Delegated click handler for the rendered code buttons: `write` receives the
 * raw source of the block that was clicked and the label flips to "Copied".
 * Returns whether the click belonged to a copy button.
 */
export function handleCodeCopyClick(
  target: EventTarget | null,
  write: (text: string) => void,
): boolean {
  if (!(target instanceof Element)) return false;
  const button = target.closest('.code-copy') as HTMLElement | null;
  if (!button) return false;

  write(decodeCode(button.dataset.code ?? ''));
  button.textContent = 'Copied';
  setTimeout(() => {
    button.textContent = 'Copy';
  }, COPIED_LABEL_MS);
  return true;
}
