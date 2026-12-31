<script lang="ts">
  /**
   * Assistant video block (mockup `.att-video`): the static poster stage
   * that captures one frame past 0 s, the store-driven progress bar and the
   * caption foot with the expand control. The frame capture owns its poster
   * URI approval and its viewport visibility gate here; the parent
   * attachment resolves the asset URI, the playback store coupling and the
   * fullscreen click that arrives through `onopen`.
   */
  import { playback } from '../../stores/playback.svelte';
  import type { AttachmentView } from './media';
  import { captureVideoFrame, DEFAULT_FRAME_TIME } from './videoFrame';
  import { resolveVideoUri } from './attachmentMediaCaches';

  let {
    src,
    view,
    displayName,
    sizeLabel,
    activePlaying,
    videoFill,
    onopen,
  }: {
    src: string;
    view: AttachmentView;
    displayName: string;
    sizeLabel: string;
    activePlaying: boolean;
    videoFill: number;
    onopen: () => void;
  } = $props();

  /**
   * The poster video element only lives while the block is on screen: every
   * mounted `<video>` registers a WebKit media session, so a media-heavy
   * thread would otherwise hold dozens of live elements (interrupted as a
   * storm on window occlusion). Offscreen blocks render a plain black
   * placeholder instead. Environments without IntersectionObserver (tests)
   * keep the poster always mounted.
   */
  let videoStage = $state<HTMLElement | null>(null);
  let stageVisible = $state(false);

  $effect(() => {
    const stage = videoStage;
    if (stage === null) {
      stageVisible = false;
      return;
    }
    if (typeof IntersectionObserver === 'undefined') {
      stageVisible = true;
      return;
    }
    const observer = new IntersectionObserver((entries) => {
      stageVisible = entries.some((entry) => entry.isIntersecting);
    });
    observer.observe(stage);
    return () => observer.disconnect();
  });

  /**
   * Data URL of the frame captured past 0 s, shown over the poster video.
   * `null` until a capture succeeds (or after a `src` change); a failed
   * capture leaves it null so the plain first frame stays visible with no
   * error UI.
   */
  let posterFrame = $state<string | null>(null);
  /**
   * URI of the poster `<video>` element itself: the `viewfile://` protocol,
   * not `asset://`. Both serve the same bytes, but only the custom protocol
   * answers every response with `Access-Control-Allow-Origin: *`, and the
   * frame capture needs a canvas `toDataURL` over the loaded media in
   * WKWebView. `null` while the approval round trip is in flight, `undefined`
   * when it failed (the poster falls back to the asset URI).
   */
  let posterSrc = $state<string | null | undefined>(null);
  /** Sequence guard: only the latest capture may update the frame state. */
  let captureSeq = 0;
  /** Aborts the in-flight seek when the capture is superseded or torn down. */
  let captureController: AbortController | null = null;

  function cancelCapture(): void {
    captureSeq += 1;
    captureController?.abort();
    captureController = null;
  }

  // A new src starts from a clean poster: the old frame belongs to the old
  // media, and the cleanup aborts any in-flight capture on src change and
  // on unmount.
  $effect(() => {
    src;
    posterFrame = null;
    cancelCapture();
    return () => {
      cancelCapture();
    };
  });

  // The poster element loads through `viewfile://` (see `posterSrc`): the
  // payload path is approved once per payload, shared by every bubble that
  // mounts the same attachment (same cache pattern as the asset URI above).
  $effect(() => {
    if (view.kind !== 'video' || view.source !== 'file') return;
    const payload = view.payload;
    let stale = false;
    posterSrc = null;
    resolveVideoUri(payload).then((uri) => {
      if (stale || view.payload !== payload) return;
      posterSrc = uri ?? undefined;
    });
    return () => {
      stale = true;
    };
  });

  /**
   * Captures one frame at DEFAULT_FRAME_TIME (half the duration when the
   * video is shorter) as soon as the metadata is loaded. `captureVideoFrame`
   * never throws: a failure keeps the plain first frame, and a capture
   * superseded by a newer one or by teardown is dropped.
   */
  function onPosterMetadata(event: Event): void {
    const video = event.currentTarget as HTMLVideoElement;
    cancelCapture();
    const seq = ++captureSeq;
    const controller = new AbortController();
    captureController = controller;
    void captureVideoFrame(video, DEFAULT_FRAME_TIME, { signal: controller.signal }).then(
      (result) => {
        if (seq !== captureSeq) return;
        captureController = null;
        if (result.ok) {
          posterFrame = result.dataUrl;
        } else if (!result.aborted) {
          // Observable in tests and in dev only: the UI keeps the silent
          // fallback to the plain first frame, no error state on purpose.
          console.warn('frame capture failed', result.error);
        }
      },
    );
  }
</script>

<div class="att-video" data-testid="att-video">
  <!-- Static preview: the poster element never plays (no controls, no
       autoplay); it only loads metadata so one frame past 0 s can be
       captured. Real playback lives in the channel or the pane. -->
  <button
    type="button"
    class="att-video-stage"
    title="Open in fullscreen"
    aria-label="Open video {displayName} in fullscreen"
    onclick={onopen}
    bind:this={videoStage}
    data-testid="att-video-open"
  >
    {#if stageVisible}
      {#if posterSrc !== null}
        <!-- crossorigin: the viewfile:// protocol answers with
             Access-Control-Allow-Origin, without it the canvas would be
             tainted and toDataURL would throw. The poster element holds
             the frame the capture reads, so it must be CORS-readable. -->
        <video
          class="att-poster"
          src={posterSrc ?? src}
          preload="metadata"
          crossorigin="anonymous"
          poster={posterFrame ?? undefined}
          muted
          playsinline
          aria-hidden="true"
          tabindex="-1"
          onplay={() => playback.noteVideoStart()}
          onloadedmetadata={onPosterMetadata}
          data-testid="att-video-poster"
        ></video>
        {#if posterFrame}
          <img
            class="att-poster att-frame"
            src={posterFrame}
            alt=""
            aria-hidden="true"
            data-testid="att-video-frame"
          />
        {/if}
      {/if}
    {:else}
      <span class="att-poster att-poster-idle" aria-hidden="true"></span>
    {/if}
    <span class="att-video-veil" aria-hidden="true"><span class="badge"><svg width="14" height="14" viewBox="0 0 12 12" fill="none"><path d="M4 2.5v7l5.5-3.5L4 2.5z" fill="currentColor"/></svg></span></span>
    {#if activePlaying}
      <span class="att-eq" data-testid="att-playing" aria-label="Playing"><i></i><i></i><i></i></span>
    {/if}
  </button>
  <div class="att-video-bar" data-testid="att-video-progress" aria-hidden="true">
    <span class="att-video-fill" style="width: {videoFill}%"></span>
  </div>
  <div class="att-video-foot">
    <span class="att-name">{displayName}</span>
    {#if sizeLabel}<span class="att-size">{sizeLabel}</span>{/if}
    <button
      type="button"
      class="att-expand"
      title="Open in fullscreen"
      aria-label="Open video {displayName} in fullscreen"
      onclick={onopen}
      data-testid="att-video-expand"
    >
      <svg width="12" height="12" viewBox="0 0 12 12" fill="none"><path d="M1.5 4V1.5H4M8 1.5h2.5V4M10.5 8v2.5H8M4 10.5H1.5V8" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>
    </button>
  </div>
</div>

<style>
  /* Shared pieces (mockup conv-t6 naming). */
  .att-name {
    font-weight: 500;
    font-size: var(--fs-xs);
    color: var(--text-primary);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .att-size {
    font-family: var(--font-mono);
    font-size: 10px;
    color: var(--text-faint);
    white-space: nowrap;
  }

  .att-video {
    margin: var(--sp-3) 0;
    max-width: 420px;
    border: 1px solid var(--border);
    border-radius: var(--r-md);
    overflow: hidden;
    background: #000;
  }

  .att-video-stage {
    display: block;
    position: relative;
    width: 100%;
    height: 220px;
    padding: 0;
    border: none;
    background: #000;
    cursor: zoom-in;
  }

  .att-video-stage .att-poster {
    display: block;
    width: 100%;
    height: 100%;
    object-fit: contain;
    background: #000;
    pointer-events: none;
  }

  /* Offscreen placeholder: a plain black frame, no live media element. */
  .att-video-stage .att-poster-idle {
    object-fit: fill;
  }

  /* Captured preview frame: covers the poster video once capture succeeds. */
  .att-video-stage .att-frame {
    position: absolute;
    inset: 0;
  }

  .att-video-veil {
    position: absolute;
    inset: 0;
    display: grid;
    place-items: center;
    background: rgba(0, 0, 0, 0.22);
  }

  .att-video-veil .badge {
    width: 34px;
    height: 34px;
    border-radius: 50%;
    background: rgba(20, 18, 15, 0.78);
    border: 1px solid rgba(255, 255, 255, 0.28);
    display: grid;
    place-items: center;
    color: #fff;
  }

  .att-video-stage .att-eq {
    position: absolute;
    left: 8px;
    bottom: 8px;
    height: 14px;
  }

  .att-video-bar {
    height: 3px;
    background: rgba(255, 255, 255, 0.14);
  }

  .att-video-fill {
    display: block;
    height: 100%;
    background: var(--accent);
    transition: width 0.2s linear;
  }

  .att-video-foot {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    padding: 5px 10px;
    background: var(--bg-panel);
    border-top: 1px solid var(--border);
  }

  .att-expand {
    margin-left: auto;
    flex: none;
    width: 24px;
    height: 24px;
    display: grid;
    place-items: center;
    border-radius: var(--r-sm);
    color: var(--text-muted);
    background: transparent;
    border: none;
    cursor: pointer;
  }

  .att-expand:hover {
    background: var(--bg-elevated);
    color: var(--text-primary);
  }

  /* Playing indicator: a small equalizer, active-src bubbles only. */
  .att-eq {
    flex: none;
    display: inline-flex;
    align-items: flex-end;
    gap: 2px;
    height: 12px;
  }

  .att-eq i {
    width: 3px;
    height: 100%;
    border-radius: 1px;
    background: var(--accent-text);
    transform-origin: bottom;
    animation: att-eq 1s ease-in-out infinite;
  }

  .att-eq i:nth-child(1) { animation-delay: 0s; }
  .att-eq i:nth-child(2) { animation-delay: 0.22s; }
  .att-eq i:nth-child(3) { animation-delay: 0.44s; }

  @keyframes att-eq {
    0%, 100% { transform: scaleY(0.35); }
    50% { transform: scaleY(1); }
  }
</style>
