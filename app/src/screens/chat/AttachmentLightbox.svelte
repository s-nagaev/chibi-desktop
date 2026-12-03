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

  /** Fullscreen video element, read for its playback position on close. */
  let fullscreenVideo = $state<HTMLVideoElement | null>(null);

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
          src={lightbox.src}
          controls
          autoplay
          preload="metadata"
          bind:this={fullscreenVideo}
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
