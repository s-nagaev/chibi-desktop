/**
 * Forward-to-collection seam. The collections feature (parallel track) owns
 * the real store, the picker dialog and the persistence; until it lands, this
 * module fixes the contract both tracks converge on: a forwarded message is a
 * content snapshot plus provenance, delivered through
 * `collectionStore.addMessage(collectionId, snapshot)`. The collections store
 * registers itself on `collectionStore.seam` at import time; every consumer
 * (the per-message action row, the context menu) gates its Forward affordance
 * on that seam, so the item stays hidden instead of dead while the collections
 * feature is not merged. Swapping this module for the real store import is a
 * one-line change there.
 */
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
