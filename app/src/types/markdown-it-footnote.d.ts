/**
 * The plugin ships no type declarations; it is a plain `md.use` plugin.
 */
declare module 'markdown-it-footnote' {
  import type { PluginSimple } from 'markdown-it';

  const markdownItFootnote: PluginSimple;
  export default markdownItFootnote;
}
