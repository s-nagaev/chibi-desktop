/**
 * Per-thread UI-only hidden message ids (the message-level "Delete" action).
 * The hide is a transcript filter, not a data change: the thread snapshot and
 * everything the model sees stay untouched (see `ChatState.visibleMessages`).
 * That makes the ids a small UI preference, so they follow the localStorage
 * mirror pattern (sidebarWidth.ts, theme.ts): one app-namespaced key,
 * write-through on every mutation, silent degrade on a failed or corrupt
 * read. If the ids ever need to survive a webview data wipe or be shared with
 * another surface, migrate them beside threads/ in the shell's JSON stores
 * (thread_store.rs pattern); losing them only unhides messages.
 */

const KEY = 'chibi-hidden-messages';
const SCHEMA_VERSION = 1;

interface HiddenMessagesPayload {
  schemaVersion: number;
  threads: Record<string, string[]>;
}

function emptyPayload(): HiddenMessagesPayload {
  return { schemaVersion: SCHEMA_VERSION, threads: {} };
}

function readPayload(): HiddenMessagesPayload {
  if (typeof localStorage === 'undefined') return emptyPayload();
  try {
    const raw = localStorage.getItem(KEY);
    if (raw === null) return emptyPayload();
    const parsed = JSON.parse(raw) as Partial<HiddenMessagesPayload> | null;
    if (parsed === null || typeof parsed !== 'object') return emptyPayload();
    if (parsed.threads === null || typeof parsed.threads !== 'object') return emptyPayload();
    const threads: Record<string, string[]> = {};
    for (const [threadId, ids] of Object.entries(parsed.threads)) {
      if (Array.isArray(ids)) {
        threads[threadId] = ids.filter((id): id is string => typeof id === 'string');
      }
    }
    return { schemaVersion: SCHEMA_VERSION, threads };
  } catch {
    // A corrupt or unreadable blob means "nothing hidden", never a crash.
    return emptyPayload();
  }
}

function writePayload(payload: HiddenMessagesPayload): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(KEY, JSON.stringify(payload));
  } catch {
    // Best effort: losing the markers only unhides messages.
  }
}

/** Hidden message ids of one thread (empty when none, or on any failure). */
export function loadHiddenMessageIds(threadId: string): string[] {
  if (threadId === '') return [];
  return readPayload().threads[threadId] ?? [];
}

/** Add one id to a thread's hidden list (write-through, idempotent). */
export function hideMessageId(threadId: string, messageId: string): string[] {
  if (threadId === '' || messageId === '') return loadHiddenMessageIds(threadId);
  const ids = loadHiddenMessageIds(threadId);
  if (ids.includes(messageId)) return ids;
  const next = [...ids, messageId];
  writePayload({
    schemaVersion: SCHEMA_VERSION,
    threads: { ...readPayload().threads, [threadId]: next },
  });
  return next;
}

/** Remove one id from a thread's hidden list (write-through, idempotent). */
export function unhideMessageId(threadId: string, messageId: string): string[] {
  if (threadId === '' || messageId === '') return loadHiddenMessageIds(threadId);
  const ids = loadHiddenMessageIds(threadId);
  if (!ids.includes(messageId)) return ids;
  return setHiddenIds(threadId, ids.filter((id) => id !== messageId));
}

/** Replace a thread's hidden list wholesale (write-through). */
export function setHiddenIds(threadId: string, messageIds: readonly string[]): string[] {
  if (threadId === '') return [];
  const threads = { ...readPayload().threads };
  const next = [...new Set(messageIds)];
  if (next.length === 0) delete threads[threadId];
  else threads[threadId] = next;
  writePayload({ schemaVersion: SCHEMA_VERSION, threads });
  return next;
}

/** Clear a thread's hidden list (the transcript restore affordance). */
export function clearHiddenMessageIds(threadId: string): void {
  setHiddenIds(threadId, []);
}
