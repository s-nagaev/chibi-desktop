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
  return {
    id: newId(),
    forwardedAt: Date.now(),
    sourceThreadId: payload.sourceThreadId,
    sourceThreadTitle: payload.sourceThreadTitle,
    provenance: provenanceOf(payload),
    message: {
      id: payload.messageId,
      role: payload.role,
      content: payload.content,
      createdAt: payload.createdAt,
      model: payload.model ?? null,
      provider: null,
      thoughts: payload.thoughts ?? null,
      usage: null,
      toolCalls: payload.toolCalls ?? null,
      attachments: payload.attachments ?? null,
    },
  };
}

// --- Forward-to-collection seam (message-actions track) ---------------------
// The collections store registers itself on `collectionStore.seam` at import
// time; every consumer (the per-message action row, the context menu) gates
// its Forward affordance on that seam, so the item stays hidden instead of
// dead while the seam is unregistered.
import type { ChatMessage } from './state.svelte';

export interface ForwardProvenance {
  /** Thread the message was forwarded from. */
  threadId: string;
  /** Title of the origin thread at forward time (display-only). */
  threadTitle: string;
  /** Id of the origin message inside its thread. */
  messageId: string;
  role: 'user' | 'assistant';
  /** Forward time (epoch ms). */
  forwardedAt: number;
}

export interface ForwardedMessageSnapshot {
  role: 'user' | 'assistant';
  content: string;
  createdAt: number;
  model?: string;
  provenance: ForwardProvenance;
}

export interface CollectionForwardTarget {
  /**
   * Insert a forwarded snapshot into the collection with this id. The
   * collections store persists it with the provenance attached.
   */
  addMessage(collectionId: string, snapshot: ForwardedMessageSnapshot): Promise<void> | void;
}

/**
 * Registration point for the collections store. Null (the state until that
 * feature registers) gates every Forward affordance off.
 */
export const collectionStore: { seam: CollectionForwardTarget | null } = { seam: null };

/** Content snapshot of one chat message, ready for `addMessage`. */
export function forwardSnapshotOf(
  message: ChatMessage,
  threadId: string,
  threadTitle: string,
): ForwardedMessageSnapshot {
  return {
    role: message.role,
    content: message.content,
    createdAt: message.createdAt,
    model: message.model,
    provenance: {
      threadId,
      threadTitle,
      messageId: message.id,
      role: message.role,
      forwardedAt: Date.now(),
    },
  };
}
