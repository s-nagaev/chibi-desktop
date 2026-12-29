/**
 * File-pane entry point: the backend's `show_file` tool asked the client to
 * display an existing file (`backend://show_file`).
 *
 * The bridge already resolved the wire thread id to the local uuid and drops
 * events whose thread it cannot resolve. The event only names a path: it is
 * still an untrusted request and must be approved (`approve_view_file`) before
 * a pane can read it or load it over `viewfile://`.
 *
 * The pane opens only for the thread that is currently shown in one of the
 * split view panes: an event for any other thread (a background thread, a
 * chat that is not on screen) is swallowed silently. The listener lives in the
 * shell (`ChatScreen.svelte`), subscribed once for the whole chat screen.
 */
import { transport } from '../../transport';
import { EVENT_SHOW_FILE, type ShowFileEvent } from '../../transport/types';
import { openFiles } from './fileOpen';
import { splitView } from './splitView.svelte';

/** The pane-cap toast wording, the same as the other file-pane entry points. */
const LIMIT_MESSAGE = 'Split view holds at most 3 panes. Close a pane first.';

/**
 * Route one `backend://show_file` payload: a thread shown in a chat pane gets
 * the path approved and opened as a file pane, in that order. Everything else
 * is a silent no-op: a missing thread id or a thread not on screen returns
 * before any invoke, and a failed approval (a deleted file, a denied path)
 * returns without a toast and without an unhandled rejection.
 */
export async function handleShowFileEvent(
  payload: ShowFileEvent,
  notify: (message: string) => void,
): Promise<void> {
  // The bridge always emits both strings; the guards keep a malformed payload
  // (an older shell, a hand-written event) a silent no-op.
  const threadId = typeof payload.threadId === 'string' ? payload.threadId : '';
  const path = typeof payload.path === 'string' ? payload.path : '';
  if (threadId === '' || path === '') return;
  if (splitView.paneOfThread(threadId) === null) return;
  let canonical: string;
  try {
    canonical = await transport.invoke('approve_view_file', { path });
  } catch {
    return;
  }
  if (typeof canonical !== 'string' || canonical === '') return;
  const outcome = openFiles([canonical]);
  if (outcome.limitSkipped > 0) notify(LIMIT_MESSAGE);
}

/**
 * Subscribe to `backend://show_file` for the lifetime of the chat screen.
 * Returns the unlisten function. The handler never throws: an approval
 * failure is swallowed inside `handleShowFileEvent`.
 */
export function attachShowFileEvents(notify: (message: string) => void): () => void {
  return transport.on(EVENT_SHOW_FILE, (event) => {
    void handleShowFileEvent(event, notify);
  });
}
