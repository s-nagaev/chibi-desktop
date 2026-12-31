/**
 * The internal contract between `ChatState` (the coordinator that owns the
 * whole state graph) and its collaborators (the turn, subagent and attachment
 * registries; the event router and the public API surface).
 *
 * Why this exists: Svelte 5 runes track only the object that DECLARES a
 * `$state` field. A collaborator therefore never copies state into itself; it
 * reaches the coordinator's reactive fields through this host reference, the
 * same way a component reads `chat.messages`. Reads and writes on the host
 * are reads and writes on the `$state` fields, so reactivity is unchanged.
 *
 * Only state lives on the coordinator. The collaborators are stateless.
 */
import type { ChibiTransport, ToolEventEvent } from '../../transport/types';
import type { AttachmentView } from './media';
import type { AttachmentRegistry } from './state.attachments';
import type { SubagentRegistry } from './state.subagents';
import type { TurnRegistry } from './state.turns';
import type {
  ChatMessage,
  LiveTurn,
  PendingEntry,
  SubagentPanelState,
} from './state.types';

export interface ChatStateHost {
  // --- the state graph (fields of ChatState, `$state` where reactive) ---
  threadId: string;
  messages: ChatMessage[];
  mediaEnabled: boolean;
  subagentPanel: SubagentPanelState;
  liveSubagentPanels: Map<string, SubagentPanelState>;
  liveTurns: Map<string, LiveTurn>;
  backgroundAttachments: Map<string, AttachmentView[]>;
  orphanDeltas: Map<string, string[]>;
  orphanToolEvents: Map<string, ToolEventEvent[]>;
  orphanAttachments: Map<string, AttachmentView[]>;
  requestMessages: Map<string, string>;
  supersededRequests: Set<string>;
  pending: Map<string, PendingEntry>;
  recoverySettled: Promise<void>;

  // --- coordinator services ---
  readonly client: ChibiTransport;
  foreignFrame(threadId: string | null | undefined): boolean;
  save(): Promise<void>;
  persistBackgroundTurn(threadId: string): Promise<void>;
  syncInFlight(): void;
  markBackgroundStreaming(threadId: string, streaming: boolean): void;
  applyToolEvent(message: ChatMessage, event: ToolEventEvent): void;

  // --- collaborators ---
  turns: TurnRegistry;
  subagents: SubagentRegistry;
  attachments: AttachmentRegistry;
}
