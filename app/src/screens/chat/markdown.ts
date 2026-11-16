/**
 * Markdown-lite renderer for assistant output (design-doc §4: "bundled
 * markdown renderer", dependency-light). Produces a block model the bubble
 * component renders directly; every inline fragment is HTML-escaped before
 * any markup is added, so backend text can never inject HTML.
 */

export interface MdBlock {
  type: 'p' | 'h1' | 'h2' | 'h3' | 'code' | 'ul' | 'ol' | 'blockquote' | 'hr';
  /** Inline HTML (p, h1-h3, blockquote). */
  text?: string;
  /** Inline HTML per list item (ul, ol). */
  items?: string[];
  /** Fenced-block info language (code). */
  lang?: string;
  /** Raw fenced-block text, escaped at render time (code). */
  code?: string;
}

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

/** Only http(s) and mailto targets become links; anything else stays text. */
function safeHref(url: string): boolean {
  return /^(https?:\/\/|mailto:)/i.test(url);
}

/**
 * Inline markdown on top of already-escaped text: `` `code` ``, `**bold**`,
 * `*italic*`/`_italic_`, `[label](url)`.
 */
export function renderInline(src: string): string {
  let out = escapeHtml(src);
  // Inline code first: its content must not be re-processed.
  out = out.replace(/`([^`]+)`/g, (_, code: string) => `<code>${code}</code>`);
  // Protect code-span output from bold/italic/link passes.
  const stash: string[] = [];
  out = out.replace(/<code>[\s\S]*?<\/code>/g, (m) => {
    stash.push(m);
    return `\u0000${stash.length - 1}\u0000`;
  });
  out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  out = out.replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,!?:;]|$)/g, '$1<em>$2</em>');
  out = out.replace(/(^|[\s(])_([^_\n]+)_(?=[\s).,!?:;]|$)/g, '$1<em>$2</em>');
  out = out.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (match, label: string, url: string) => {
    if (!safeHref(url)) return match;
    return `<a href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`;
  });
  out = out.replace(/\u0000(\d+)\u0000/g, (_, i: string) => stash[Number(i)]);
  return out;
}

/** Parse a markdown-lite document into renderable blocks. */
export function parseMarkdown(src: string): MdBlock[] {
  const lines = src.replace(/\r\n/g, '\n').split('\n');
  const blocks: MdBlock[] = [];
  let paragraph: string[] = [];

  const flushParagraph = (): void => {
    if (paragraph.length > 0) {
      blocks.push({ type: 'p', text: renderInline(paragraph.join('\n')) });
      paragraph = [];
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // Fenced code block.
    const fence = line.match(/^```(\w*)\s*$/);
    if (fence) {
      flushParagraph();
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !/^```\s*$/.test(lines[i])) {
        codeLines.push(lines[i]);
        i++;
      }
      blocks.push({ type: 'code', lang: fence[1] || '', code: codeLines.join('\n') });
      continue;
    }

    // Heading, any depth rendered up to h3.
    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      flushParagraph();
      const level = Math.min(heading[1].length, 3);
      const type: MdBlock['type'] = level === 1 ? 'h1' : level === 2 ? 'h2' : 'h3';
      blocks.push({ type, text: renderInline(heading[2]) });
      continue;
    }

    if (/^\s*(---+|\*\*\*+)\s*$/.test(line)) {
      flushParagraph();
      blocks.push({ type: 'hr' });
      continue;
    }

    // Blockquote.
    if (/^>\s?/.test(line)) {
      flushParagraph();
      const quoteLines: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^>\s?/, ''));
        i++;
      }
      i--;
      blocks.push({ type: 'blockquote', text: renderInline(quoteLines.join('\n')) });
      continue;
    }

    // Lists (unordered / ordered), items may wrap without a marker.
    if (/^\s*[-*]\s+/.test(line) || /^\s*\d+\.\s+/.test(line)) {
      flushParagraph();
      const ordered = /^\s*\d+\.\s+/.test(line);
      const items: string[] = [];
      while (i < lines.length) {
        const marker = lines[i].match(ordered ? /^\s*\d+\.\s+(.*)$/ : /^\s*[-*]\s+(.*)$/);
        if (marker) {
          items.push(marker[1]);
        } else if (/^\s+\S/.test(lines[i]) && items.length > 0) {
          items[items.length - 1] += ` ${lines[i].trim()}`;
        } else {
          break;
        }
        i++;
      }
      i--;
      blocks.push({
        type: ordered ? 'ol' : 'ul',
        items: items.map((item) => renderInline(item)),
      });
      continue;
    }

    if (/^\s*$/.test(line)) {
      flushParagraph();
      continue;
    }

    paragraph.push(line);
  }
  flushParagraph();
  return blocks;
}
