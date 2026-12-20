/**
 * File pane path helpers and the extension-to-viewer registry: one pure,
 * case-insensitive mapping from a file path to the viewer kind the pane
 * dispatches on. Markdown files get the markdown viewer, common source
 * extensions the code viewer, and everything else (plain text, logs, unknown
 * extensions) the plain text viewer. The backend's binary sniff guards the
 * unknown extensions: a binary answer never reaches the viewer at all.
 */

/** The viewer kinds a file pane can dispatch to. */
export type FileViewer = 'text' | 'code' | 'md';

const MARKDOWN_EXTENSIONS: ReadonlySet<string> = new Set(['md', 'markdown']);

const CODE_EXTENSIONS: ReadonlySet<string> = new Set([
  // JS / TS family
  'ts',
  'tsx',
  'mts',
  'cts',
  'js',
  'jsx',
  'mjs',
  'cjs',
  'svelte',
  'vue',
  // Other languages
  'py',
  'rs',
  'go',
  'java',
  'kt',
  'kts',
  'scala',
  'c',
  'h',
  'cc',
  'cpp',
  'cxx',
  'hpp',
  'hh',
  'cs',
  'fs',
  'rb',
  'php',
  'swift',
  'm',
  'mm',
  'dart',
  'lua',
  'pl',
  'r',
  'ex',
  'exs',
  'erl',
  'hs',
  'clj',
  'zig',
  'nim',
  'groovy',
  // Shell and scripts
  'sh',
  'bash',
  'zsh',
  'fish',
  'ps1',
  'bat',
  'cmd',
  // Data and markup
  'sql',
  'json',
  'jsonc',
  'yaml',
  'yml',
  'toml',
  'ini',
  'cfg',
  'conf',
  'html',
  'htm',
  'css',
  'scss',
  'sass',
  'less',
  'xml',
  'graphql',
  'gql',
]);

/** The last path segment: the file name of `path`. */
export function fileNameOf(path: string): string {
  const parts = path.split(/[\\/]/).filter((part) => part !== '');
  return parts[parts.length - 1] ?? path;
}

/** The directory part of `path`, or '' when the path has no parent segment. */
export function parentDirectoryOf(path: string): string {
  const cut = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  if (cut < 0) return '';
  const dir = path.slice(0, cut);
  // A root-level file ("/notes.md") keeps its root as the parent.
  return dir === '' ? path.slice(0, cut + 1) : dir;
}

/**
 * The lowercase extension of `path` without the dot, or '' when the final
 * segment has no extension (a dotfile like ".bashrc" has none either).
 */
export function extensionOf(path: string): string {
  const name = fileNameOf(path);
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || dot === name.length - 1) return '';
  return name.slice(dot + 1).toLowerCase();
}

/** The viewer kind for a file path, by extension, case-insensitive. */
export function viewerForPath(path: string): FileViewer {
  const ext = extensionOf(path);
  if (MARKDOWN_EXTENSIONS.has(ext)) return 'md';
  if (CODE_EXTENSIONS.has(ext)) return 'code';
  return 'text';
}

/**
 * Extension to highlight.js language id for the code viewer's highlighting.
 * Only ids registered in `highlight.js/lib/common` are listed: an extension
 * whose language is not in the common bundle (dart, elixir, zig, ...) maps to
 * null and the highlight helper falls back to auto-detection on small files.
 */
const HLJS_LANGUAGE_BY_EXTENSION: ReadonlyMap<string, string> = new Map([
  // JS / TS family
  ['ts', 'typescript'],
  ['tsx', 'typescript'],
  ['mts', 'typescript'],
  ['cts', 'typescript'],
  ['js', 'javascript'],
  ['jsx', 'javascript'],
  ['mjs', 'javascript'],
  ['cjs', 'javascript'],
  ['svelte', 'xml'],
  ['vue', 'xml'],
  // Other languages
  ['rs', 'rust'],
  ['py', 'python'],
  ['go', 'go'],
  ['java', 'java'],
  ['kt', 'kotlin'],
  ['kts', 'kotlin'],
  ['c', 'cpp'],
  ['h', 'cpp'],
  ['cc', 'cpp'],
  ['cpp', 'cpp'],
  ['cxx', 'cpp'],
  ['hpp', 'cpp'],
  ['hh', 'cpp'],
  ['cs', 'csharp'],
  ['rb', 'ruby'],
  ['php', 'php'],
  ['swift', 'swift'],
  ['m', 'objectivec'],
  ['mm', 'objectivec'],
  ['lua', 'lua'],
  ['pl', 'perl'],
  ['r', 'r'],
  // Shell and scripts
  ['sh', 'bash'],
  ['bash', 'bash'],
  ['zsh', 'bash'],
  ['fish', 'bash'],
  // Data and markup
  ['sql', 'sql'],
  ['json', 'json'],
  ['jsonc', 'json'],
  ['yaml', 'yaml'],
  ['yml', 'yaml'],
  ['toml', 'ini'],
  ['ini', 'ini'],
  ['cfg', 'ini'],
  ['conf', 'ini'],
  ['html', 'xml'],
  ['htm', 'xml'],
  ['xml', 'xml'],
  ['css', 'less'],
  ['less', 'less'],
  ['scss', 'scss'],
  ['sass', 'scss'],
  ['graphql', 'graphql'],
  ['gql', 'graphql'],
]);

/**
 * The highlight.js language id for a file path, by extension, case-insensitive;
 * null for an empty or unknown extension or a language outside the common
 * bundle.
 */
export function languageForPath(path: string): string | null {
  const ext = extensionOf(path);
  if (ext === '') return null;
  return HLJS_LANGUAGE_BY_EXTENSION.get(ext) ?? null;
}
