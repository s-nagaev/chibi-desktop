/**
 * The meaning of `ChatMessage.error` on disk: the one place that converts the
 * live terminal-failure marker to its snapshot form and back, so the writer
 * and every reader agree on when a stored value counts as a marker.
 */
import type { StoredMessageError } from '../../transport/types';
import type { ChatMessage } from './state.types';

/** Snapshot form of a live marker: a fresh plain copy, `null` when absent. */
export function toStoredError(error: ChatMessage['error']): StoredMessageError | null {
  // A fresh plain object: the live marker is a `$state` proxy (or the
  // `CmdError` the dispatch path assigned), and the snapshot must share
  // nothing with in-memory state.
  if (error === undefined) return null;
  return { code: error.code, message: error.message };
}

/**
 * Live marker from a stored value. Only an object carrying two strings is
 * accepted; anything else reads as no marker.
 */
export function fromStoredError(
  raw: StoredMessageError | null | undefined,
): ChatMessage['error'] {
  // A hand-edited or future-format snapshot must never make the bubble render
  // `undefined: undefined` in the red strip.
  if (raw === null || raw === undefined) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  if (typeof raw.code !== 'string' || typeof raw.message !== 'string') return undefined;
  return { code: raw.code, message: raw.message };
}
