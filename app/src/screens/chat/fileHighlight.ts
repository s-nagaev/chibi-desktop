/**
 * Syntax highlighting for the code viewer: a pure function from file content
 * and an hljs language id (or null) to HTML safe for `{@html}` inside
 * `code.hljs`, plus the line counter the gutter renders.
 *
 * highlight.js escapes the source text it highlights, and the plain fallback
 * below escapes by hand, so the returned string never carries raw markup from
 * the file.
 */
import hljs from 'highlight.js/lib/common';

/**
 * Auto-detection scans the whole content, so it only runs on files up to this
 * many UTF-16 code units; larger files with no known language render as plain
 * escaped text.
 */
export const AUTO_DETECT_LIMIT_CHARS = 128 * 1024;

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#x27;');
}

/**
 * Highlights `content` for the `code.hljs` body. A registered language is
 * highlighted explicitly; anything else falls back to auto-detection on small
 * content and to escaped plain text for large content.
 */
export function highlightSource(content: string, language: string | null): string {
  if (language !== null && hljs.getLanguage(language) !== undefined) {
    return hljs.highlight(content, { language, ignoreIllegals: true }).value;
  }
  if (content.length <= AUTO_DETECT_LIMIT_CHARS) {
    return hljs.highlightAuto(content).value;
  }
  return escapeHtml(content);
}

/**
 * The number of lines in `content`. A trailing newline does not count as an
 * extra empty line (a one-line file ending in "\n" still has one line).
 */
export function lineCount(content: string): number {
  if (content === '') return 1;
  const lines = content.split('\n').length;
  return content.endsWith('\n') ? lines - 1 : lines;
}
