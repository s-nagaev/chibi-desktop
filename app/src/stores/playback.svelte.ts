/**
 * Global playback channel: the single source of truth for exactly one
 * app-wide media playback (audio or video). The store never touches a media
 * element and never resolves asset URIs: callers pass already-resolved display
 * URIs, and the media-element component (a later task) binds the element and
 * reports `timeupdate` / `loadedmetadata` back here. Reactivity to `src`
 * drives element teardown when a new `play` replaces the channel.
 */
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
   * Start or replace the channel, latest-wins: calling play while anything
   * else plays replaces the channel entirely (the previous element is stopped
   * by the component reacting to the src change). The same src while it is
   * already the channel is a resume: the position is kept unless
   * `startPosition` is given.
   */
  play(src: string, meta: PlaybackMeta): void {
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

  /** Clear the whole channel; this is what makes the widget disappear. */
  stop(): void {
    this.kind = null;
    this.src = '';
    this.label = '';
    this.ownerChatId = null;
    this.position = 0;
    this.duration = 0;
    this.playing = false;
  }
}

export const playback = new PlaybackStore();
