<script lang="ts">
  /**
   * Fullscreen media overlay (mockup `.att-lightbox`): one overlay serves
   * the image pane and the dedicated video pane. The image renders at its
   * natural size clamped to the viewport (never upscaled); the video pane is
   * a 16:9 frame with a real `<video controls>`. Closes via the X button,
   * the backdrop click and Esc; the video pauses on close and its playback
   * position is handed back to the inline player.
   */
  import { lightbox } from './lightbox.svelte';

  import { createMediaScheduler } from '../../lib/mediaScheduler';
  import { playback } from '../../stores/playback.svelte';

  /** Fullscreen video element, read for its playback position on close. */
  let fullscreenVideo = $state<HTMLVideoElement | null>(null);

  /**
   * Last pane video element ever bound. The pane's node (and with it the
   * `bind:this` state) is already gone by the time this effect reruns on
   * close, so the release targets this reference instead.
   */
  let lastPaneVideo: HTMLVideoElement | null = null;

  /**
   * Media calls of the pane's video are scheduled, never synchronous: a
   * play() entered from inside the $effect flush (or a pause()/src release
   * triggered by one) can wedge the WebKit media teardown and freeze the
   * app. The scheduler defers each call past the flush and supersedes stale
   * schedules (same pattern as PlaybackChannel).
   */
  const media = createMediaScheduler();

  /** Pause and detach the element: the media session is released even if
   * the node has already left the DOM by the time this runs. */
  function releaseVideo(video: HTMLVideoElement): void {
    if (!video.paused) video.pause();
    video.removeAttribute('src');
  }

  // The pane's video follows the lightbox state. The src is set
  // imperatively (never a reactive attribute swap) and every play/pause/
  // release is scheduled past the flush; the scheduled closures re-check
  // the lightbox state so an overtaken schedule is a no-op.
  $effect(() => {
    const kind = lightbox.kind;
    const src = lightbox.src;
    const video = fullscreenVideo;
    if (video !== null) lastPaneVideo = video;

    if (video === null) {
      // The pane's node is gone (closed, or the pane switched away): release
      // the last video past the flush, never synchronously inside it. The
      // schedule also supersedes a play() still pending from before.
      const target = lastPaneVideo;
      if (kind !== 'video' && target !== null) {
        media.schedule(() => releaseVideo(target));
      }
      return;
    }

    // A new lightbox state invalidates any media call still pending from
    // the previous one.
    media.cancel();

    if (kind !== 'video' || src === '') {
      media.schedule(() => releaseVideo(video));
      return;
    }

    if (video.getAttribute('src') !== src) {
      video.src = src;
    }

    media.schedule(() => {
      if (lightbox.kind !== 'video' || lightbox.src !== src || !video.isConnected) return;
      if (!video.paused) return;
      const started = video.play() as Promise<void> | undefined;
      started?.catch(() => {});
    });
  });

  function close(): void {
    // The inline player resumes from where the fullscreen pane stopped.
    if (lightbox.kind === 'video' && fullscreenVideo !== null) {
      lightbox.captureVideoPosition(fullscreenVideo.currentTime);
    }
    lightbox.close();
  }

  function onBackdropClick(event: MouseEvent): void {
    // Media-pane clicks stay (mockup behavior): only the backdrop itself
    // and the pointer-events-none caption close the overlay.
    if (event.target === event.currentTarget) close();
  }

  function onKeydown(event: KeyboardEvent): void {
    if (event.key === 'Escape' && lightbox.kind !== null) close();
  }

  /**
   * The pane video plays outside the playback channel (PR #25), so its
   * audible start never passes through `play()` on its own: the `play`
   * event (programmatic start and the native controls alike) bumps the
   * collision counter, which cancels active read-aloud.
   */
  function onPaneVideoPlay(): void {
    playback.noteVideoStart();
  }
</script>

<svelte:window onkeydown={onKeydown} />

{#if lightbox.kind !== null}
  <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
  <div
    class="att-lightbox open"
    data-kind={lightbox.kind}
    role="dialog"
    aria-modal="true"
    aria-label="Fullscreen media view"
    tabindex="-1"
    data-testid="att-lightbox"
    onclick={onBackdropClick}
  >
    <button
      type="button"
      class="att-lightbox-close"
      title="Close (Esc)"
      aria-label="Close fullscreen view"
      onclick={close}
      data-testid="att-lightbox-close"
    >
      <svg width="14" height="14" viewBox="0 0 12 12" fill="none"><path d="M3 3l6 6M9 3l-6 6" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>
    </button>

    {#if lightbox.kind === 'image'}
      <img
        class="att-lightbox-img"
        src={lightbox.src}
        alt={lightbox.filename}
        data-testid="att-lightbox-img"
      />
    {:else}
      <div class="att-lightbox-video-frame" data-testid="att-lightbox-video-frame">
        <video
          class="att-lightbox-video"
          controls
          preload="metadata"
          bind:this={fullscreenVideo}
          onplay={onPaneVideoPlay}
          aria-label="Fullscreen video player {lightbox.filename}"
          data-testid="att-lightbox-video"
        >
          <track kind="captions" />
        </video>
      </div>
    {/if}

    <div class="att-lightbox-caption" data-testid="att-lightbox-caption">
      {lightbox.filename}{lightbox.caption ? ` · ${lightbox.caption}` : ''}
    </div>
  </div>
{/if}

<style>
  .att-lightbox {
    position: fixed;
    inset: 0;
    z-index: 100;
    display: flex;
    align-items: center;
    justify-content: center;
    background: rgba(0, 0, 0, 0.8);
    cursor: default;
  }

  /* Natural size clamped to the viewport, no upscale: the img keeps its
     intrinsic dimensions and only the max constraints shrink it. */
  .att-lightbox-img {
    display: block;
    max-width: calc(100vw - 48px);
    max-height: calc(100vh - 88px);
    width: auto;
    height: auto;
    border-radius: var(--r-sm);
    box-shadow: var(--shadow-pop);
  }

  .att-lightbox[data-kind='video'] .att-lightbox-img {
    display: none;
  }

  .att-lightbox-video-frame {
    display: block;
    width: min(1120px, calc(100vw - 48px), calc((100vh - 88px) * 16 / 9));
    aspect-ratio: 16 / 9;
    height: auto;
    border-radius: var(--r-sm);
    box-shadow: var(--shadow-pop);
    background: #000;
    overflow: hidden;
  }

  .att-lightbox[data-kind='image'] .att-lightbox-video-frame {
    display: none;
  }

  .att-lightbox-video {
    display: block;
    width: 100%;
    height: 100%;
    object-fit: contain;
  }

  .att-lightbox-close {
    position: absolute;
    top: 14px;
    right: 14px;
    width: 34px;
    height: 34px;
    display: grid;
    place-items: center;
    border-radius: var(--r-full);
    background: rgba(20, 18, 15, 0.78);
    border: 1px solid rgba(255, 255, 255, 0.28);
    color: #fff;
    cursor: pointer;
    z-index: 101;
  }

  .att-lightbox-close:hover {
    background: rgba(20, 18, 15, 0.95);
  }

  .att-lightbox-caption {
    position: absolute;
    left: 0;
    right: 0;
    bottom: 16px;
    text-align: center;
    font-family: var(--font-mono);
    font-size: var(--fs-xs);
    color: rgba(237, 232, 223, 0.78);
    pointer-events: none;
  }
</style>
