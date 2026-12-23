/**
 * File-pane entry points: turn a batch of canonical paths (from the native
 * picker now, from a drop later) into file panes through the split view
 * store. The store owns dedupe and the pane cap; this module only reports
 * what happened to the batch so the caller can pick the right toast.
 *
 * Paths are already approved by the backend when they get here (the picker
 * command canonicalizes and allows them), so opening never loads a file and
 * never fails with a load error.
 */
import { splitView } from './splitView.svelte';

/** What one batch did: the paths that ended up in a pane, and the cap misses. */
export type FileOpenOutcome = { opened: string[]; limitSkipped: number };

/**
 * Open every non-empty path as a file pane, in order. A path already shown
 * in a pane counts as opened (the store activates that pane instead of
 * adding one). A path refused at the pane cap is counted in `limitSkipped`.
 * Input order is preserved and not deduped here: the store dedupes.
 */
export function openFiles(paths: readonly string[]): FileOpenOutcome {
  const opened: string[] = [];
  let limitSkipped = 0;
  for (const path of paths) {
    if (path === '') continue;
    const result = splitView.openFile(path);
    if (result.ok) opened.push(path);
    else if (result.reason === 'limit') limitSkipped += 1;
  }
  return { opened, limitSkipped };
}
