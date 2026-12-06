<script lang="ts">
  /**
   * Persistent playback channel: the app-wide owner of the actual media
   * playback. Mounted once in the app shell, it survives thread switches and
   * screen navigation, which is exactly what the per-bubble media elements
   * cannot do. The `playback` store singleton is the single source of truth:
   * this component never owns state, it binds the hidden media elements,
   * follows the store (load, play, pause, seek) and reports element events
   * (timeupdate, loadedmetadata, ended) back into the store.
   */
  import { untrack } from 'svelte';

  import { createMediaScheduler } from '../lib/mediaScheduler';
  import { playback } from '../stores/playback.svelte';

  let audioEl: HTMLAudioElement | null = $state(null);
  let videoEl: HTMLVideoElement | null = $state(null);

  /**
   * Position the active element last reported to the store. The element also
   * pushes timeupdate into the store, so this marker keeps the
   * store-to-element sync from feeding back on itself: positions coming from
   * the element are echoed, only positions changed elsewhere (a user seek)
   * are applied to the element.
   */
  let reportedPosition = 0;

  /**
   * Element play() calls are scheduled, never synchronous: a play() entered
   * from inside the $effect flush (or from a media event) can deadlock the
   * WebKit audio session and freeze the app. The scheduler defers it past
   * the flush and supersedes stale schedules.
   */
  const media = createMediaScheduler();

  function onTimeUpdate(event: Event): void {
    const el = event.currentTarget as HTMLMediaElement;
    reportedPosition = el.currentTime;
    playback.setPosition(el.currentTime);
  }

  function onLoadedMetadata(event: Event): void {
    const el = event.currentTarget as HTMLMediaElement;
    reportedPosition = el.currentTime;
    playback.setDuration(el.duration);
  }

  function onEnded(): void {
    // The store decides: an audio track advances to the next queued track
    // of its chat, everything else (and a queue-less audio) stops.
    playback.handleEnded();
  }

  function release(el: HTMLMediaElement): void {
    el.pause();
    el.removeAttribute('src');
  }

  // Element follows the channel: any src, kind or playing change re-points
  // the active element. The start position is read untracked so that a
  // running timeupdate (which rewrites playback.position) never re-triggers
  // this effect and re-seeks the element.
  $effect(() => {
    const kind = playback.kind;
    const src = playback.src;
    const playing = playback.playing;

    const audio = audioEl;
    const video = videoEl;
    if (audio === null || video === null) return;

    // A new channel state invalidates any play() still pending from the
    // previous one.
    media.cancel();

    if (kind === null || src === '') {
      release(audio);
      release(video);
      return;
    }

    const active: HTMLMediaElement = kind === 'audio' ? audio : video;
    const idle: HTMLMediaElement = kind === 'audio' ? video : audio;

    release(idle);

    if (active.getAttribute('src') !== src) {
      active.src = src;
      const startAt = untrack(() => playback.position);
      active.currentTime = startAt;
      reportedPosition = startAt;
    }

    if (playing) {
      // Deferred past the reactive flush (see `media`): the closure re-checks
      // the store and element state so an overtaken schedule is a no-op, and
      // a rejected play() (autoplay policy) never surfaces as an unhandled
      // rejection.
      media.schedule(() => {
        if (!playback.playing || !active.paused) return;
        const started = active.play() as Promise<void> | undefined;
        started?.catch(() => {});
      });
    } else {
      active.pause();
    }

    return () => media.cancel();
  });

  // Store-to-element seek sync: apply only positions that did not come from
  // the element itself, otherwise every timeupdate would re-seek the element
  // and kill smooth playback.
  $effect(() => {
    const kind = playback.kind;
    const position = playback.position;
    if (kind === null) return;
    const active: HTMLMediaElement | null = kind === 'audio' ? audioEl : videoEl;
    if (active === null) return;
    if (Math.abs(position - reportedPosition) > 0.01) {
      active.currentTime = position;
      reportedPosition = position;
    }
  });
</script>

<!--
  Visually hidden but kept off display:none: a 1px transparent container
  keeps the media elements alive and their events firing while nothing is
  ever painted or hit-testable.
-->
<div class="playback-channel" aria-hidden="true">
  <audio
    bind:this={audioEl}
    ontimeupdate={onTimeUpdate}
    onloadedmetadata={onLoadedMetadata}
    onended={onEnded}
    preload="metadata"
    data-testid="playback-audio"
  ></audio>
  <video
    bind:this={videoEl}
    ontimeupdate={onTimeUpdate}
    onloadedmetadata={onLoadedMetadata}
    onended={onEnded}
    preload="metadata"
    data-testid="playback-video"
  ></video>
</div>

<style>
  .playback-channel {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    opacity: 0;
    pointer-events: none;
  }
</style>
