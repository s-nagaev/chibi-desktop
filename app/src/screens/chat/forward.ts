/**
 * Shared model for message forwarding (desktop-client-only). A forward carries
 * a plain content snapshot plus the provenance captured at forward time;
 * nothing here touches the backend. The dialog and its callers (the chat
 * message context menu today, per-message action rows later) share these
 * helpers so the stored shape stays in one place.
 */
import type {
  CollectionEntry,
  StoredAttachment,
  StoredToolCall,
} from '../../transport/types';

/**
 * One message about to be forwarded: the content snapshot plus where it came
 * from. Built from a chat `ChatMessage` or a collection entry by the caller.
 */
export interface ForwardPayload {
  /** Source message id, kept as the collection message's id. */
  messageId: string;
  role: 'user' | 'assistant';
  content: string;
  createdAt: number;
  model?: string;
  thoughts?: string;
  toolCalls?: StoredToolCall[];
  attachments?: StoredAttachment[];
  /**
   * True when the payload snapshots a single attachment instead of the whole
   * message (the "Forward file" action); the content is the file name.
   */
  fileForward?: boolean;
  /** Origin thread id. */
  sourceThreadId: string;
  /** Origin thread title at forward time (display). */
  sourceThreadTitle: string;
}

/** Delineation line separating an optional user comment from the forwarded body. */
export const FORWARD_SEPARATOR = '--- Forwarded message ---';

/** The provenance value stored for a payload (`'user'` | `'agent'`). */
export function provenanceOf(payload: ForwardPayload): 'user' | 'agent' {
  return payload.role === 'user' ? 'user' : 'agent';
}

/** Human label of a provenance value, for the read-only collection view. */
export function provenanceLabel(provenance: string): string {
  return provenance === 'user' ? 'you' : 'chibi';
}

/**
 * Snapshot one attachment (not the whole message) into a forward payload:
 * the content names the file, and the attachments list carries exactly the
 * forwarded file so the collection entry keeps the media playable. The
 * message's text, tool calls, model, thoughts and other attachments stay
 * behind: a file forward carries the file only, never the model's reasoning.
 */
export function payloadFromAttachment(
  message: {
    id: string;
    role: 'user' | 'assistant';
    createdAt: number;
  },
  attachment: StoredAttachment,
  sourceThreadId: string,
  sourceThreadTitle: string,
): ForwardPayload {
  return {
    messageId: message.id,
    role: message.role,
    content: attachment.filename,
    createdAt: message.createdAt,
    attachments: [attachment],
    fileForward: true,
    sourceThreadId,
    sourceThreadTitle,
  };
}

function newId(): string {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `entry-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

/**
 * Compose the user-role message text inserted into a target thread: the
 * optional comment, then a clearly delineated forwarded origin header, then
 * the forwarded body.
 */
export function composeForwardedContent(comment: string, payload: ForwardPayload): string {
  const header = `--- Forwarded from "${payload.sourceThreadTitle}" (${provenanceLabel(provenanceOf(payload))}) ---`;
  const text = comment.trim();
  if (text === '') return `${header}\n\n${payload.content}`;
  return `${text}\n\n${header}\n\n${payload.content}`;
}

/** Build the collection entry a payload becomes when stored in a collection. */
export function entryFromPayload(payload: ForwardPayload): CollectionEntry {
  const fileForward = payload.fileForward === true;
  return {
    id: newId(),
    forwardedAt: Date.now(),
    sourceThreadId: payload.sourceThreadId,
    sourceThreadTitle: payload.sourceThreadTitle,
    provenance: provenanceOf(payload),
    forwardKind: fileForward ? 'file' : null,
    message: {
      id: payload.messageId,
      role: payload.role,
      content: payload.content,
      createdAt: payload.createdAt,
      // A file forward stores no model or thoughts: the source message's
      // reasoning must never cling to the file entry.
      model: fileForward ? null : (payload.model ?? null),
      provider: null,
      thoughts: fileForward ? null : (payload.thoughts ?? null),
      usage: null,
      toolCalls: payload.toolCalls ?? null,
      attachments: payload.attachments ?? null,
    },
  };
}

/**
 * Whether a collection entry snapshots a single file (the "Forward file"
 * action) rather than a whole message. Entries written before the marker
 * carry no `forwardKind`, so the original shape identifies them: one
 * attachment whose snapshot content is exactly the file name.
 */
export function isFileForwardEntry(entry: CollectionEntry): boolean {
  if (entry.forwardKind !== undefined && entry.forwardKind !== null) {
    return entry.forwardKind === 'file';
  }
  const message = entry.message;
  const attachments = message.attachments ?? [];
  return (
    attachments.length === 1 && message.content !== '' && message.content === attachments[0].filename
  );
}
