/**
 * Global playback channel: the single source of truth for exactly one
 * app-wide media playback (audio or video). The store never touches a media
 * element and never resolves asset URIs: callers pass already-resolved display
 * URIs, and the media-element component (a later task) binds the element and
 * reports `timeupdate` / `loadedmetadata` back here. Reactivity to `src`
 * drives element teardown when a new `play` replaces the channel.
 */
import { createMediaScheduler } from '../lib/mediaScheduler';

export type PlaybackKind = 'audio' | 'video';

export interface PlaybackMeta {
  kind: PlaybackKind;
  /** Filename or chat-derived label for the widget title. */
  label: string;
  /** Id of the chat that started playback (drives the sidebar sound icon). */
  ownerChatId: string;
  /** Optional explicit start position (seconds), overrides same-src resume. */
  startPosition?: number;
}

/** One queued audio track of a chat, in message order (top-to-bottom). */
export interface PlaybackQueueEntry {
  /** Resolved display URI, the same space `play()` takes. */
  src: string;
  /** Filename or label for the widget title. */
  label: string;
}

export class PlaybackStore {
  /** null = no channel, the widget is hidden. */
  kind = $state<PlaybackKind | null>(null);
  /** Resolved display URI, '' when idle. */
  src = $state('');
  label = $state('');
  ownerChatId = $state<string | null>(null);
  /** Current time in seconds. */
  position = $state(0);
  /** Total seconds, 0 until known. */
  duration = $state(0);
  playing = $state(false);
  /**
   * Monotonic counter bumped by every `play()`: the speech service's
   * collision watcher reads it to drop active read-aloud the moment any
   * playback takes the audio channel (including a same-src resume).
   */
  playSeq = $state(0);

  /**
   * Ordered audio tracks per chat, registered by the chat screen from the
   * thread's messages (top-to-bottom, audio only: videos never queue). Keyed
   * by chat id, so a queue only ever advances that chat's own playback and a
   * take-over from another chat uses that chat's list. A plain map: the
   * queue never renders, only the advance decision reads it.
   */
  #queues = new Map<string, PlaybackQueueEntry[]>();

  /**
   * Scheduler for the track-end auto-advance: the advance (a state
   * transition that makes the channel element play the next track) must not
   * run inside the `ended` media event, where the resulting synchronous
   * play() can deadlock the WebKit audio session. A direct play() or stop()
   * cancels a pending advance, so an overtaken schedule never fires.
   */
  #advance = createMediaScheduler();

  /**
   * Start or replace the channel, latest-wins: calling play while anything
   * else plays replaces the channel entirely (the previous element is stopped
   * by the component reacting to the src change). The same src while it is
   * already the channel is a resume: the position is kept unless
   * `startPosition` is given.
   */
  play(src: string, meta: PlaybackMeta): void {
    // A direct play always wins over a still-pending auto-advance.
    this.#advance.cancel();
    this.playSeq += 1;
    const resume = this.src === src && this.kind !== null;
    this.kind = meta.kind;
    this.src = src;
    this.label = meta.label;
    this.ownerChatId = meta.ownerChatId;
    this.position = meta.startPosition ?? (resume ? this.position : 0);
    this.duration = resume ? this.duration : 0;
    this.playing = true;
  }

  togglePause(): void {
    this.playing = !this.playing;
  }

  /**
   * Register an audible start of a video that plays outside the channel
   * (the lightbox pane, the bubble posters): the speech service's collision
   * watcher only reads `playSeq`, so bumping it here cancels active
   * read-aloud exactly like a channel `play()` would. Intentionally a
   * state bump only: the caller still owns its element, per PR #25 the
   * lightbox video stays routed through its own scheduler.
   */
  noteVideoStart(): void {
    this.playSeq += 1;
  }

  /**
   * Seek to `t`, clamped to [0, duration] when the duration is known, or to
   * [0, position] while it is unknown.
   */
  seek(t: number): void {
    const max = this.duration > 0 ? this.duration : this.position;
    this.position = Math.min(Math.max(t, 0), max);
  }

  /** Called by the media-element component on `loadedmetadata`. */
  setDuration(d: number): void {
    this.duration = d;
  }

  /** Called by the media-element component on `timeupdate`. */
  setPosition(t: number): void {
    this.position = t;
  }

  /**
   * Register the ordered audio queue of one chat (message order). Always
   * overwrites: the chat screen re-registers whenever the messages change,
   * so the stored list is the thread's current audio inventory.
   */
  setQueue(chatId: string, entries: PlaybackQueueEntry[]): void {
    this.#queues.set(chatId, [...entries]);
  }

  /** Registered queue of one chat (empty when none): an inspection seam. */
  queueFor(chatId: string): readonly PlaybackQueueEntry[] {
    return this.#queues.get(chatId) ?? [];
  }

  /**
   * Natural end of the channel media, reported by the playback channel
   * element. A video never advances: it stops exactly as before. An audio
   * track continues with the next queued track of its chat, from position 0
   * and as the channel owner track of the same chat; with no next entry
   * (last track, stale queue, unregistered chat) it stops.
   */
  handleEnded(): void {
    if (this.kind !== 'audio' || this.ownerChatId === null) {
      this.stop();
      return;
    }
    const entries = this.#queues.get(this.ownerChatId);
    const index = entries?.findIndex((entry) => entry.src === this.src) ?? -1;
    const next = entries !== undefined && index >= 0 ? entries[index + 1] : undefined;
    if (next === undefined) {
      this.stop();
      return;
    }
    const ownerChatId = this.ownerChatId;
    // The advance is scheduled, not synchronous: the state transitions are
    // exactly the same (next track, position 0, playing), they land one
    // macrotask after the `ended` event, so the element play() it triggers
    // never runs inside a media event handler.
    this.#advance.schedule(() => {
      this.play(next.src, {
        kind: 'audio',
        label: next.label,
        ownerChatId,
      });
    });
  }

  /** Clear the whole channel; this is what makes the widget disappear. */
  stop(): void {
    this.#advance.cancel();
    this.kind = null;
    this.src = '';
    this.label = '';
    this.ownerChatId = null;
    this.position = 0;
    this.duration = 0;
    this.playing = false;
    this.#queues.clear();
  }
}

export const playback = new PlaybackStore();
