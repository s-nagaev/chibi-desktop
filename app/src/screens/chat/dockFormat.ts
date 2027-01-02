/**
 * Display formatters of the bottom docks, copied verbatim from the canonical
 * mockup (`design/ui-mockup/toolcalls-savant.html`): the duration shown in a
 * row's timer and its countdown, and the local wall clock of a call's start.
 */

/** Two-digit zero padded number, the mockup's `pad2`. */
function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/**
 * Duration as `m:ss`. Minutes are never padded, so a seven-second row reads
 * `0:07` and a twelve-minute one `12:03`. Negative input clamps to zero.
 */
export function fmtDur(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${pad2(s % 60)}`;
}

/** Local wall clock time of a timestamp: `HH:MM:SS`. */
export function clockTime(ts: number): string {
  const d = new Date(ts);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}
