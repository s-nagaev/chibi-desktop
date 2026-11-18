/**
 * markdown-it-texmath ships no type declarations; this covers the surface
 * the chat pipeline uses. `delimiters` names rule sets from the plugin's
 * table (`dollars`, `brackets`, ...) and may merge several of them.
 */
declare module 'markdown-it-texmath' {
  import type MarkdownIt from 'markdown-it';

  interface TexmathOptions {
    /** Render engine; the plugin calls it like KaTeX (`renderToString`). */
    engine?: object;
    /** Delimiter set name or names, merged when given as an array. */
    delimiters?: string | string[];
    /** Passed through to the engine on every render. */
    katexOptions?: object;
    /** Backwards-compatible alias for `katexOptions.macros`. */
    macros?: object;
    /** Require surrounding spaces around inline formulas. */
    outerSpace?: boolean;
  }

  export default function texmath(md: MarkdownIt, options?: TexmathOptions): void;
}
