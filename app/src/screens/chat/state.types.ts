/**
 * The chat state machine's data shapes: one message, its tool calls, the
 * subagent panel rows, the per-chat dock records (`ChatDockState` and its
 * rows) and the per-thread bookkeeping records (`LiveTurn`, `PendingEntry`)
 * the state graph of `ChatState` is keyed by.
 */
import type { AttachmentView } from './media';

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  createdAt: number;
  model?: string;
  /** Assistant message still receiving deltas. */
  streaming: boolean;
  /**
   * Terminal failure of the turn (`backend://error`, a supersede or a failed
   * dispatch). Persisted with the thread snapshot (`StoredMessage.error`), so
   * the strip survives a chat switch, a reopen and an app restart.
   */
  error?: { code: string; message: string };
  /** In flight when the connection dropped (§9.2); never reached terminal. */
  lost: boolean;
  requestId?: string;
  /**
   * Model reasoning from the terminal `result`/`message` frame (there is no
   * incremental thoughts frame): terminal-only, so it stays empty while the
   * answer streams and lands in one piece.
   */
  thoughts?: string;
  /**
   * Foreground tool calls of this turn (`tool_event` start/end), in arrival
   * order. Persisted with the thread snapshot (gated on the bridge's
   * `toolEvents` opt-in), so they survive a chat switch, a reopen and an
   * app restart.
   */
  toolCalls?: ToolCall[];
  /**
   * Media attachments of the message, in arrival order (user uploads from
   * the send's specs, agent media from `backend://attachment` frames, media
   * recovered from `get_attachments` history). Rendered inside the bubble;
   * persisted with the thread snapshot so media survives a restart.
   */
  attachments?: AttachmentView[];
}

/** One foreground tool call of a turn (`tool_event` lifecycle). */
export interface ToolCall {
  /** Stable list key: a request id may repeat across turns, the sequence not. */
  id: string;
  name: string;
  args?: unknown;
  /** `end` phase outcome; absent while the call is still running. */
  ok?: boolean;
  resultPreview?: string;
  /** No `end` phase seen yet: the summary dot pulses. */
  running: boolean;
}

export interface SubagentRow {
  /**
   * Per-instance subagent id (task-2 `agent_event.id`), the grouping key that
   * keeps two same-named concurrent subagents distinct. Absent on an older
   * backend that omits the field, in which case the name is the only key.
   */
  id?: string;
  /**
   * Primary display line: the delegation call's `subagent_name` when the
   * backend labeled it, otherwise the delegated model (the honest fallback
   * the `agent_event` frame always carries).
   */
  name: string;
  /** The delegated model (the secondary line); null when not enriched. */
  model: string | null;
  state: 'running' | 'done' | 'error';
  /** Short failure reason from the delegation's `end` frame, error rows only. */
  error?: string;
  /** When the row last entered `running` (epoch ms); drives the live timer. */
  startedAt?: number;
}

export interface SubagentSummary {
  running: number;
  done: number;
  error: number;
}

/**
 * Lifecycle of one dock row: `running` only while event frames arrive.
 * `stale` marks a running row restored from a thread snapshot whose request is
 * no longer live (`fromStoredDock`); no frame ever produces it.
 */
export type DockRowState = 'running' | 'done' | 'error' | 'stale';

/** Outcome of a request whose terminal frame was processed. */
export type DockOutcome = 'done' | 'error';

/**
 * One tool call in the dock store: a main-agent call (a row of
 * `ChatDockState.tools`) or a subagent-internal call (an element of
 * `DockSubRow.calls`). The row key is the wire `tool_call_id`.
 */
export interface DockToolRow {
  /** Wire `tool_call_id`, or a locally minted id on the legacy id-less path. */
  id: string;
  /** Request that produced the call (turn-outcome dead reckoning). */
  requestId: string;
  name: string;
  args?: unknown;
  state: DockRowState;
  ok?: boolean;
  resultPreview?: string;
  /** When the start frame landed (epoch ms). */
  startedAt: number;
  /** When the row reached a terminal state; running rows carry neither time. */
  endedAt?: number;
  /** `endedAt + DOCK_TTL_MS`: the moment the row is due for removal. */
  expiresAt?: number;
  /**
   * The terminal state was inferred from the turn outcome rather than a real
   * `end` frame. A late `end` corrects the row and restarts its countdown.
   */
  deadReckoned?: boolean;
}

/**
 * One subagent row: the delegated instance keyed by the wire subagent id
 * (`agent_event.id`, equal to `tool_event.subagentId`) with the tool calls it
 * issued nested underneath.
 */
export interface DockSubRow {
  /** Wire subagent id: the row key inside the chat record. */
  id: string;
  /** Permanent display tag derived from the id, unique within the chat. */
  tag: string;
  /** Request that spawned the subagent. */
  requestId: string;
  /** Delegation label, else the model label, else a fallback label. */
  name: string;
  model: string | null;
  /** First line of the delegation's `prompt` argument, capped. */
  task?: string;
  state: DockRowState;
  /** Short failure reason, error rows only. */
  error?: string;
  startedAt: number;
  endedAt?: number;
  expiresAt?: number;
  /** The `delegate_task` call bound to this instance, when one was parked. */
  delegateCallId?: string;
  /** Subagent-internal calls, arrival order; they live and die with the row. */
  calls: DockToolRow[];
}

/** One chat's dock record, keyed by the local thread id. */
export interface ChatDockState {
  /** Main-agent tool rows, arrival order. */
  tools: DockToolRow[];
  /** Subagent rows, arrival order. */
  subs: DockSubRow[];
}

/**
 * The read-only record a chat without any dock rows reads through. Frozen so
 * a writer that forgets to go through `dockFor` fails loudly instead of
 * accumulating rows in a shared object.
 */
export const EMPTY_DOCK: ChatDockState = Object.freeze({
  tools: Object.freeze([] as DockToolRow[]),
  subs: Object.freeze([] as DockSubRow[]),
}) as ChatDockState;

/**
 * A `delegate_task` start whose subagent row has not been bound yet: the
 * parsed delegation metadata plus the call's wire id, parked per thread.
 */
export interface ParkedDelegation {
  /** Wire `tool_call_id` of the delegation call; null on the legacy path. */
  callId: string | null;
  meta: DelegateMeta;
  task?: string;
}

/**
 * Delegation metadata stripped from a `delegate_task` `tool_event` frame: the
 * optional human-readable subagent label and the delegated model parsed from
 * the call args (`provider_and_model`, falling back to the legacy pair).
 */
export interface DelegateMeta {
  subagentName: string | null;
  model: string | null;
}

export interface PendingEntry {
  requestId: string;
  messageId: string;
  prompt: string;
  /** The thread the request belongs to; events are routed by it. */
  threadId: string;
}

/**
 * A thread switch must not kill a running turn: the streaming messages are
 * not in the persisted snapshot (`save` filters them), so the switch stashes
 * the conversation here, keyed by thread id, and the in-flight request
 * correlation stays in `pending`, still routed by `PendingEntry.threadId`.
 * Without this, every delta, tool event and the terminal frame of a
 * background turn miss their message and the answer never arrives.
 */
export interface LiveTurn {
  messages: ChatMessage[];
  /** A background terminal (or a lost connection) still needs persisting. */
  needsPersist: boolean;
}
