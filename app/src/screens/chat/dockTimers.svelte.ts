/**
 * The only owner of dock time. Both docks read `dockClock.now` for their live
 * timers and countdowns and call `retain` to arm the single app-wide interval:
 * one 1000 ms tick drives every dock of every pane, and a chat's rows are
 * expired by the store's own `expireDockRows` (no state lives here).
 *
 * `DockVanish` is the fade bookkeeping: D6 drops a row from the store at its
 * expiry while its node still plays the 450 ms CSS fade, so the component
 * needs a detached copy of the row it just lost. The CSS animation is only
 * decoration: the store is the clock and the fade timer is a plain timeout.
 */
import type { ChatState } from './state.svelte';

/** Tick period of the dock clock: one second, the countdown resolution. */
export const DOCK_TICK_MS = 1000;

/** The `.vanish` animation duration; a fading row's node is kept this long. */
export const DOCK_FADE_MS = 450;

/**
 * One `setInterval` for the whole app, refcounted per chat. `retain` returns
 * the release function a component hands back from its `$effect`, so destroy
 * clears the interval once the last consumer is gone.
 */
class DockClock {
  /** The last tick's wall clock, the reactive source of every live timer. */
  now = $state(Date.now());

  private readonly consumers = new Map<ChatState, number>();
  private timer: ReturnType<typeof setInterval> | null = null;

  retain(chat: ChatState): () => void {
    this.consumers.set(chat, (this.consumers.get(chat) ?? 0) + 1);
    if (this.timer === null) {
      this.timer = setInterval(() => this.tick(), DOCK_TICK_MS);
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (this.consumers.get(chat) ?? 0) - 1;
      if (left > 0) {
        this.consumers.set(chat, left);
      } else {
        this.consumers.delete(chat);
      }
      if (this.consumers.size === 0 && this.timer !== null) {
        clearInterval(this.timer);
        this.timer = null;
      }
    };
  }

  /** One tick: publish the time, then let each retained chat expire its rows. */
  private tick(): void {
    const now = Date.now();
    this.now = now;
    for (const chat of this.consumers.keys()) chat.expireDockRows(now);
  }
}

/** The app-wide dock clock. */
export const dockClock = new DockClock();

/**
 * The rows a dock has just lost and still has to paint for the fade. Call
 * `sync` from an `$effect` on the dock's row array: a row that left the store
 * with an expired countdown is kept here as a detached copy for
 * `DOCK_FADE_MS`, then dropped. A thread change or a reset clears everything
 * at once (a chat switch never fades the previous thread's rows).
 */
export class DockVanish<T extends { id: string; expiresAt?: number }> {
  private fading = $state.raw<T[]>([]);
  /** Last seen rows of the current thread: id -> the row and its expiry. */
  private previous = new Map<string, { row: T; expiresAt: number | undefined }>();
  private threadId: string | null = null;
  private timers = new Map<string, ReturnType<typeof setTimeout>>();

  /** The rows currently fading, in the order they expired. */
  get rows(): T[] {
    return this.fading;
  }

  /**
   * Record the dock's current row array. A row of the previous array that is
   * gone now and whose countdown had run out (`expiresAt <= Date.now()`) starts
   * fading; one that left for any other reason (a fork reset, a thread change)
   * simply disappears. `Date.now()` is read here on purpose: the effect must
   * not depend on the reactive `now`, or it would re-run on every tick.
   */
  sync(threadId: string, rows: T[]): void {
    if (this.threadId !== threadId) {
      this.reset();
      this.threadId = threadId;
      this.remember(rows);
      return;
    }
    const now = Date.now();
    const present = new Set(rows.map((row) => row.id));
    for (const [id, seen] of this.previous) {
      if (present.has(id)) continue;
      if (seen.expiresAt === undefined || seen.expiresAt > now) continue;
      this.startFade(id, seen.row);
    }
    this.remember(rows);
  }

  /** Drop every fading row and its pending timer (component destroy). */
  destroy(): void {
    this.reset();
  }

  private remember(rows: T[]): void {
    const next = new Map<string, { row: T; expiresAt: number | undefined }>();
    for (const row of rows) next.set(row.id, { row, expiresAt: row.expiresAt });
    this.previous = next;
  }

  private startFade(id: string, row: T): void {
    if (this.timers.has(id)) return;
    this.fading = [...this.fading, row];
    this.timers.set(
      id,
      setTimeout(() => {
        this.timers.delete(id);
        this.fading = this.fading.filter((entry) => entry.id !== id);
      }, DOCK_FADE_MS),
    );
  }

  private reset(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.fading = [];
    this.previous = new Map();
    this.threadId = null;
  }
}
