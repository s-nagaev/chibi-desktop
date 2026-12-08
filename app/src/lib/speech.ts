/**
 * Markdown → plain-text extraction for the read-aloud service. The chat
 * transcript stores raw markdown (`message.content`), but speech synthesis
 * must never read markup aloud: fences and their code bodies are dropped
 * (code is not prose), links keep only their label, images keep only their
 * alt text, and the visual-only markers (list bullets, emphasis, heading
 * hashes, quote marks) come off. Pure and framework-free so the tests can
 * target it directly; the reactive speech service imports it.
 */
export function extractPlainText(markdown: string): string {
  const out: string[] = [];
  let inFence = false;
  for (const line of markdown.split(/\r?\n/)) {
    // Fenced code blocks (``` or ~~~): the fence line toggles, the body is
    // dropped entirely.
    if (/^\s{0,3}(```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;

    let text = line;
    // Images first (they are syntactically links with a leading `!`).
    text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');
    // Links keep the label, lose the URL.
    text = text.replace(/\[([^\]]*)\]\(([^)]*)\)/g, '$1');
    // Inline code keeps the content, loses the backticks.
    text = text.replace(/`([^`]*)`/g, '$1');
    // Emphasis: bold/italic/bold-italic, then strike-through. The `_` forms
    // only strip between word characters boundaries so snake_case survives.
    text = text.replace(/(\*\*\*|\*\*|__)(\S(?:[^*]*?\S)?)\1/g, '$2');
    text = text.replace(/\*(\S(?:[^*]*?\S)?)\*/g, '$1');
    text = text.replace(/(?<!\w)_(\S(?:[^_]*?\S)?)_(?!\w)/g, '$1');
    text = text.replace(/~~(\S(?:[^~]*?\S)?)~~/g, '$1');
    // Heading hashes and blockquote marks are visual only.
    text = text.replace(/^\s{0,3}#{1,6}\s+/, '');
    text = text.replace(/^\s{0,3}>\s?/, '');
    // List markers (bullets and ordered) come off, the item text stays.
    text = text.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, '');
    out.push(text);
  }
  // Collapse the gaps the removed blocks left behind, then trim.
  return out
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
