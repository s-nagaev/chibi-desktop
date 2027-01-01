/**
 * The contract between `ChatState` (the coordinator that owns the whole state
 * graph) and its collaborators: the bookkeeping registries, the event router
 * and the public API surface.
 *
 * Why this exists: Svelte 5 runes track only the object that DECLARES a
 * `$state` field. A collaborator therefore never copies state into itself; it
 * reaches the coordinator's reactive fields through this host reference, the
 * same way a component reads `chat.messages`. Reads and writes on the host
 * are reads and writes on the `$state` fields, so reactivity is unchanged.
 *
 * Only state lives on the coordinator. The collaborators are stateless.
 */
import type {
  DefaultModel,
  ModelEntry,
  ReadyInfo,
  StoredDock,
  StoredMessage,
  ToolEventEvent,
  UsageWire,
} from '../../transport/types';
import type { AttachmentView } from './media';
import type { AttachmentRegistry } from './state.attachments';
import type { ChatApi } from './state.api';
import type { DockRegistry } from './state.docks';
import type { ChatEventRouter } from './state.events';
import type { TurnRegistry } from './state.turns';
import type {
  ChatDockState,
  ChatMessage,
  DockOutcome,
  LiveTurn,
  ParkedDelegation,
  PendingEntry,
} from './state.types';

export interface ChatStateHost {
  // --- the state graph (fields of ChatState, `$state` where reactive) ---
  threadId: string;
  threadCreatedAt: number;
  messages: ChatMessage[];
  hiddenMessageIds: string[];
  model: string | undefined;
  defaultModel: DefaultModel | null;
  models: ModelEntry[];
  modelsLoaded: boolean;
  modelsFetching: boolean;
  cwd: string | null;
  titleOverride: string | null;
  groupOverride: string | null;
  lastUsage: UsageWire | null;
  inFlight: boolean;
  forking: boolean;
  mediaEnabled: boolean;
  subagentsEnabled: boolean;
  /** The per-chat dock store, keyed by the local thread id. */
  docks: Record<string, ChatDockState>;
  /** Parked `delegate_task` starts per thread id, keyed by the call id. */
  parkedDelegations: Map<string, Map<string, ParkedDelegation>>;
  /** Outcome of every request whose terminal frame was processed (D5). */
  turnOutcomes: Map<string, DockOutcome>;
  liveTurns: Map<string, LiveTurn>;
  backgroundStreaming: string[];
  backgroundAttachments: Map<string, AttachmentView[]>;
  orphanDeltas: Map<string, string[]>;
  orphanToolEvents: Map<string, ToolEventEvent[]>;
  orphanAttachments: Map<string, AttachmentView[]>;
  requestMessages: Map<string, string>;
  supersededRequests: Set<string>;
  pending: Map<string, PendingEntry>;
  recoverySettled: Promise<void>;
  lostCount: number;
  lostPrompt: string | null;
  defaultApplied: boolean;
  readonly title: string;

  // --- coordinator services ---
  foreignFrame(threadId: string | null | undefined): boolean;
  applyCapabilities(ready: ReadyInfo | null | undefined): void;
  save(): Promise<void>;
  toStoredMessage(message: ChatMessage): StoredMessage;
  persistBackgroundTurn(threadId: string): Promise<void>;
  syncInFlight(): void;
  markBackgroundStreaming(threadId: string, streaming: boolean): void;
  applyToolEvent(message: ChatMessage, event: ToolEventEvent): void;
  newThread(): void;
  openThread(id: string): Promise<void>;
  syncOwnershipClaim(): void;
  dockSnapshotFor(threadId: string, fallback?: StoredDock | null): StoredDock | null;

  // --- collaborators, so one collaborator can reach another ---
  readonly turns: TurnRegistry;
  readonly dockRegistry: DockRegistry;
  readonly attachments: AttachmentRegistry;
  readonly events: ChatEventRouter;
  readonly api: ChatApi;
}
