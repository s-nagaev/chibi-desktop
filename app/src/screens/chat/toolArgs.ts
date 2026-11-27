/**
 * Display formatter for tool-call arguments (`tool_event` `args`). Display
 * only: the value is never parsed for behavior or executed. It renders the
 * one-line summary in the tool-call header, so the output is deliberately
 * bounded — short scalar values stay whole, long strings are truncated with an
 * ellipsis, an object with more than three keys shows its first two plus a
 * "+N more" tail, and the backend's oversize marker (`{ "_truncated": true }`)
 * renders as "(truncated)".
 */

/** Longest scalar rendering kept whole; longer strings are ellipsized. */
export const ARGS_VALUE_MAX = 60;

/** Keys shown inline before the "+N more" tail kicks in. */
const ARGS_KEYS_MAX = 3;

function truncate(text: string): string {
  return text.length > ARGS_VALUE_MAX ? `${text.slice(0, ARGS_VALUE_MAX)}\u2026` : text;
}

function scalar(value: unknown): string {
  if (typeof value === 'string') return truncate(value);
  if (value === null) return 'null';
  if (typeof value === 'object') return truncate(JSON.stringify(value));
  return truncate(String(value));
}

/**
 * Render tool `args` as a compact single-line summary. Unknown/absent values
 * degrade to an empty string rather than throwing; the caller renders the
 * header without an args span in that case.
 */
export function formatToolArgs(args: unknown): string {
  if (args === undefined || args === null) return '';
  if (typeof args !== 'object') return scalar(args);
  if (Array.isArray(args)) return truncate(JSON.stringify(args));

  const record = args as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length === 0) return '';
  // The backend replaces an oversize argument mapping with this exact marker.
  if (keys.length === 1 && record._truncated === true) return '(truncated)';

  const truncated = record._truncated === true;
  const shown = keys.filter((key) => key !== '_truncated');
  const head = shown.length > ARGS_KEYS_MAX ? shown.slice(0, ARGS_KEYS_MAX - 1) : shown;
  const parts = head.map((key) => `${key}: ${scalar(record[key])}`);
  const rest = shown.length - head.length;
  if (rest > 0) parts.push(`+${rest} more`);
  const summary = parts.join(', ');
  return truncated ? `${summary} (truncated)` : summary;
}
