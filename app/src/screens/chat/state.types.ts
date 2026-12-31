/**
 * The chat state machine's data shapes: one message, its tool calls, the
 * subagent panel rows, and the per-thread bookkeeping records (`LiveTurn`,
 * `PendingEntry`, `SubagentPanelState`) the state graph of `ChatState` is
 * keyed by.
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
  /** Request-scoped terminal failure (`backend://error`). */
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
 * One thread's subagent panel record: the rows plus the turn-scoped counters
 * and the pending delegation FIFO. The open thread's record lives in the
 * reactive `subagentPanel`; a background thread's is stashed in
 * `liveSubagentPanels` while its activity is still live (see
 * `retainLiveTurn`), so in-flight rows survive chat switches in both
 * directions.
 */
export interface SubagentPanelState {
  rows: SubagentRow[];
  /** Finished subagents of the turn; survives row eviction. */
  done: number;
  /** Failed subagents of the turn; survives row eviction. */
  error: number;
  pendingDelegations: DelegateMeta[];
}

export function freshSubagentPanel(): SubagentPanelState {
  return { rows: [], done: 0, error: 0, pendingDelegations: [] };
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
