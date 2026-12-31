/**
 * In-memory transport for UI-level tests and plain-browser development
 * (`pnpm -C app dev` outside the Tauri shell). Same interface, scriptable
 * behavior: tests push canned command replies and queued `backend://*`
 * events, then assert on what the UI did.
 */
import type {
  BackendCommand,
  BackendEventName,
  ChibiTransport,
  CommandMap,
  InferEventPayload,
} from './types';

type AnyHandler = (payload: unknown) => void;
type ScriptedCommand = (args: unknown) => unknown | Promise<unknown>;

export class MockTransport implements ChibiTransport {
  private handlers = new Map<BackendEventName, Set<AnyHandler>>();
  /** Command name → factory of the result (or thrower) for one invocation. */
  private commandScripts = new Map<BackendCommand, ScriptedCommand>();
  /**
   * Inert defaults for the file-pane commands: browser-only dev must not
   * throw when such a command is invoked without a scripted responder.
   */
  private commandDefaults = new Map<BackendCommand, ScriptedCommand>([
    ['approve_view_file', (args) => (args as { path?: string } | undefined)?.path ?? ''],
    // A light video: the WebKit poster path proceeds, browser-only dev and
    // tests that do not care about the tiering keep the old behavior.
    ['capture_video_poster', () => null],
    [
      'read_text_file',
      () => ({ kind: 'text', content: '', truncated: false, size: 0, mtime: null }),
    ],
    ['pick_save_view_file_path', () => null],
    [
      'save_view_file',
      (args) => ({
        savedPath: (args as { destinationPath?: string } | undefined)?.destinationPath ?? '',
      }),
    ],
  ]);
  /** Queue of pending events drained by `pumpEvents` (or auto-pumped). */
  private queue: { event: BackendEventName; payload: unknown; delayMs: number }[] = [];
  private pumpTimer: ReturnType<typeof setTimeout> | null = null;
  /** Record of invocations, for assertions. */
  readonly invocations: { cmd: BackendCommand; args: unknown }[] = [];

  /** Script the result of the next `invoke(cmd, ...)` (value or thrown `CmdError`). */
  respond<K extends BackendCommand>(cmd: K, result: CommandMap[K][1] | Error): this {
    this.commandScripts.set(cmd, () => result);
    return this;
  }

  /** Script a result computed from the invoke args (e.g. thread_load by id).
   * The factory may return a promise: `invoke` awaits it, which lets tests
   * hold a reply back (a late-landing copy, a slow backend) until released. */
  respondWith<K extends BackendCommand>(
    cmd: K,
    fn: (args: unknown) => CommandMap[K][1] | Promise<CommandMap[K][1]>,
  ): this {
    this.commandScripts.set(cmd, fn as ScriptedCommand);
    return this;
  }

  /** Queue an event for delivery (delivered by `pumpEvents` unless `autoPump`). */
  queueEvent<K extends BackendEventName>(event: K, payload: InferEventPayload<K>, delayMs = 0): this {
    this.queue.push({ event, payload, delayMs });
    if (this.autoPump) this.pumpEvents();
    return this;
  }

  /** Deliver an event to subscribers immediately (synchronous fan-out). */
  emit<K extends BackendEventName>(event: K, payload: InferEventPayload<K>): void {
    this.dispatch(event, payload);
  }

  /**
   * Drop every subscriber, scripted responder, queued event and recorded
   * invocation, restoring the just-constructed state (the inert command
   * defaults stay). Test `beforeEach` hooks call this so each test starts
   * against a clean transport instead of inheriting handlers left attached
   * by finished tests.
   */
  reset(): this {
    this.handlers.clear();
    this.commandScripts.clear();
    if (this.pumpTimer !== null) {
      clearTimeout(this.pumpTimer);
      this.pumpTimer = null;
    }
    this.queue = [];
    this.invocations.length = 0;
    return this;
  }

  private dispatch(event: BackendEventName, payload: unknown): void {
    for (const handler of this.handlers.get(event) ?? []) handler(payload);
  }

  /** Flush the queued events: everything with `delayMs <= elapsed` goes out. */
  pumpEvents(): void {
    if (this.pumpTimer !== null) {
      clearTimeout(this.pumpTimer);
      this.pumpTimer = null;
    }
    this.queue.sort((a, b) => a.delayMs - b.delayMs);
    this.queue = this.queue.filter((entry) => {
      if (entry.delayMs > 0) {
        setTimeout(() => this.dispatch(entry.event, entry.payload), entry.delayMs);
        return false;
      }
      this.dispatch(entry.event, entry.payload);
      return false;
    });
  }

  /** Deliver queued events automatically as they are scripted. */
  autoPump = true;

  on<K extends BackendEventName>(
    event: K,
    handler: (payload: InferEventPayload<K>) => void,
  ): () => void {
    let set = this.handlers.get(event);
    if (!set) {
      set = new Set();
      this.handlers.set(event, set);
    }
    set.add(handler as AnyHandler);
    return () => {
      set?.delete(handler as AnyHandler);
    };
  }

  async invoke<K extends BackendCommand>(
    cmd: K,
    ...args: CommandMap[K][0] extends undefined ? [] : [CommandMap[K][0]]
  ): Promise<CommandMap[K][1]> {
    this.invocations.push({ cmd, args: args[0] });
    const script = this.commandScripts.get(cmd) ?? this.commandDefaults.get(cmd);
    if (!script) {
      throw new Error(`MockTransport: no script for command "${cmd}"`);
    }
    const result = script(args[0]);
    if (result instanceof Error) throw result;
    return result as CommandMap[K][1];
  }
}
