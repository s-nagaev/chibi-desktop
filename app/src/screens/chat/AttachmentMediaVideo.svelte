<script lang="ts">
  /**
   * Assistant video block (mockup `.att-video`): the static poster stage
   * that captures one frame past 0 s, the store-driven progress bar and the
   * caption foot with the expand control. The frame capture owns its poster
   * URI approval and its viewport visibility gate here; the parent
   * attachment resolves the asset URI, the playback store coupling and the
   * fullscreen click that arrives through `onopen`.
   *
   * The poster `<video>` is a short-lived capture device, not a resident
   * player: once the capture reaches a final outcome the element leaves the
   * DOM and its src is detached, so no WebKit media session outlives the
   * capture. An element left parked mid-seek keeps a decoder and a fetch
   * window alive for as long as the bubble is on screen, and those parked
   * sessions are what starves a 4K playback of decode resources. Opening the
   * fullscreen pane for this same file releases the poster the same way: the
   * lightbox player is then the only media session on the bytes.
   */
  import { playback } from '../../stores/playback.svelte';
  import { createMediaScheduler } from '../../lib/mediaScheduler';
  import { lightbox } from './lightbox.svelte';
  import type { AttachmentView } from './media';
  import { captureVideoFrame, DEFAULT_FRAME_TIME } from './videoFrame';
  import {
    cachedPosterFrame,
    cachePosterFrame,
    resolvePosterCapture,
    resolveVideoUri,
  } from './attachmentMediaCaches';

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
   * Data URL of the frame captured past 0 s. `null` until a capture
   * succeeds (or after a `src` change) so the placeholder shows with no
   * error UI; a cached frame is restored by the src effect below.
   */
  let posterFrame = $state<string | null>(null);

  /**
   * The mounted poster element, `null` while none is in the DOM. Boundary
   * binding only: the element exists to be captured from and leaves the tree
   * as soon as the capture is over.
   */
  let posterVideo = $state<HTMLVideoElement | null>(null);

  /**
   * True once the poster's media session is gone for good: the element left
   * the DOM and its src was detached. Terminal for this component lifetime,
   * so a superseded capture, an offscreen round trip or a closed lightbox
   * never resurrects it; only a remount or a `src` prop change starts a new
   * poster. A cached frame starts released: no element is ever mounted.
   */
  let posterReleased = $state(false);

  /**
   * Media calls of the poster element are scheduled, never synchronous: a
   * `pause()` / `removeAttribute('src')` entered from inside an $effect flush
   * or a media event handler can wedge the WebKit media teardown and freeze
   * the app (same pattern as AttachmentLightbox and PlaybackChannel). Only
   * the capture-promise continuation runs outside any flush and releases
   * directly.
   */
  const media = createMediaScheduler();

  /** Poster elements that already left the DOM and still owe a src detach. */
  const pendingDetach = new Set<HTMLVideoElement>();

  /**
   * A mounted poster element must produce `loadedmetadata`; without it no
   * capture ever starts and the element sits parked with a live media
   * session. Stuck-session safety net only, not a capture budget: reading
   * the metadata of a local file is a fraction of a second.
   */
  const POSTER_METADATA_TIMEOUT_MS = 10_000;

  /** Armed while a poster element waits for its metadata. */
  let metadataWatchdog: ReturnType<typeof setTimeout> | null = null;
  /**
   * URI of the poster `<video>` element itself: the `viewfile://` protocol,
   * not `asset://`. Both serve the same bytes, but only the custom protocol
   * answers every response with `Access-Control-Allow-Origin: *`, and the
   * frame capture needs a canvas `toDataURL` over the loaded media in
   * WKWebView. `null` while the approval round trip is in flight, `undefined`
   * when it failed (the poster falls back to the asset URI).
   */
  let posterSrc = $state<string | null | undefined>(null);
  /**
   * True when the tiered capture answered `ffmpeg_missing` for a heavy file:
   * the placeholder takes the stage and the foot carries the soft install
   * hint. Any other capture failure keeps the placeholder with no hint.
   */
  let ffmpegHint = $state(false);
  /** Sequence guard: only the latest capture may update the frame state. */
  let captureSeq = 0;
  /** Aborts the in-flight seek when the capture is superseded or torn down. */
  let captureController: AbortController | null = null;
  /** Element the in-flight capture belongs to, `null` when none is running. */
  let captureElement: HTMLVideoElement | null = null;

  function cancelCapture(): void {
    captureSeq += 1;
    captureController?.abort();
    captureController = null;
    captureElement = null;
  }

  /** Disarms the metadata watchdog once metadata landed or the element left. */
  function disarmWatchdog(): void {
    if (metadataWatchdog !== null) clearTimeout(metadataWatchdog);
    metadataWatchdog = null;
  }

  /** Detaches the element: nothing of the media session is left to decode. */
  function detachPoster(video: HTMLVideoElement): void {
    if (!video.paused) video.pause();
    if (video.hasAttribute('src')) video.removeAttribute('src');
  }

  /**
   * Releases an element that already left the DOM on the next macrotask,
   * never synchronously: this runs from effect cleanups, i.e. inside a
   * reactive flush or a teardown. Every element it collected is released in
   * that one callback, so a newer element leaving the tree cannot drop the
   * release still owed to an older one.
   */
  function scheduleDetach(video: HTMLVideoElement): void {
    pendingDetach.add(video);
    media.schedule(() => {
      for (const stale of pendingDetach) detachPoster(stale);
      pendingDetach.clear();
    });
  }

  /**
   * Ends the poster's media life through a render, never synchronously: the
   * element leaves the DOM and the leave-effect below detaches its src on a
   * macrotask. Safe to call from an effect, a timer or a media event.
   */
  function releasePoster(): void {
    posterReleased = true;
  }

  // A new src starts from a clean poster: the old frame belongs to the old
  // media, and the cleanup aborts any in-flight capture on src change and
  // on unmount. The frame cache is checked here and not after the metadata
  // arrived: a cached frame IS the poster, so the block starts released, no
  // element is mounted and no capture runs a second time. The effect lands
  // in the mount flush, while the poster src still needs an approval round
  // trip, so the element can never mount before the cache was consulted.
  $effect(() => {
    src;
    const cached = cachedPosterFrame(view.payload);
    posterFrame = cached;
    posterReleased = cached !== null;
    cancelCapture();
    return () => {
      cancelCapture();
    };
  });

  // Fullscreen playback owns the file's single media session: while the
  // lightbox plays THIS file the poster must hold no decoder, so an
  // in-flight capture is cancelled and the poster element is released. The
  // release is terminal, so closing the lightbox never resurrects the
  // poster or restarts the capture; the pane's `<video>` plays alone. The
  // trigger compares the `src` prop, the URI the parent opened the lightbox
  // with, never the `viewfile://` poster URI.
  $effect(() => {
    if (lightbox.kind !== 'video' || lightbox.src !== src) return;
    cancelCapture();
    releasePoster();
  });

  // Any playback start on the file's bytes cancels the poster capture the
  // same way: a capture that begins or continues after a player took over
  // holds a second heavy WebKit media session and starves the playback of
  // decode resources (the observed 4K freeze). The `playSeq` counter is the
  // single start observation point: the channel `play()`, the pane video,
  // the file-pane viewer and the poster element itself all bump it. The
  // first effect run sees the counter the component was created with, so
  // only a bump after mount is a start: a playback that began before this
  // bubble mounted keeps the poster capture working (audio and a poster
  // capture do not contend). The release also covers the known race where
  // the poster element mounts after the lightbox-open effect above already
  // ran (the `posterSrc` approval round trip is async): a released block
  // never mounts the element, so no capture can start mid-playback.
  let observedPlaySeq = playback.playSeq;
  $effect(() => {
    if (playback.playSeq === observedPlaySeq) return;
    observedPlaySeq = playback.playSeq;
    cancelCapture();
    releasePoster();
  });

  // The element owns the media session only while it is on screen and the
  // capture is unfinished: as soon as it leaves the DOM (capture over,
  // release, src change, scroll offscreen, unmount) the session is released
  // on a macrotask. The element is captured in the closure, so a release
  // can never reach a newer element.
  $effect(() => {
    const video = posterVideo;
    if (video === null) return;
    return () => {
      if (captureElement === video) cancelCapture();
      scheduleDetach(video);
    };
  });

  // A poster element whose metadata never arrives would sit parked with a
  // live session forever: the watchdog releases it into the placeholder.
  $effect(() => {
    const video = posterVideo;
    if (video === null || posterReleased) return;
    disarmWatchdog();
    metadataWatchdog = setTimeout(() => {
      metadataWatchdog = null;
      releasePoster();
    }, POSTER_METADATA_TIMEOUT_MS);
    return disarmWatchdog;
  });

  // The tiered poster capture decides how this block gets its preview. The
  // shell parses the video dimensions from the mp4 header and either grabs
  // the frame with the system ffmpeg (a true-4K file, `captured`) or hands
  // the file back (`light`): only then does the WebKit path start, with its
  // `viewfile://` approval round trip and its short-lived poster element. A
  // heavy file never mounts a WebKit poster session, which is the structural
  // fix for the 4K freeze: the poster capture and the playback would hold a
  // second heavy media session each and starve each other of decode
  // resources. The failure shapes keep the placeholder (the ffmpeg-missing
  // one with the soft hint), never a WebKit fallback for a file the shell
  // already knows is heavy. A cached frame IS the poster: no command round
  // trip, no capture. The effect lands in the mount flush, while both the
  // capture and the poster src still need their round trips, so the element
  // can never mount before the tiering decision arrived.
  $effect(() => {
    if (view.kind !== 'video' || view.source !== 'file') return;
    if (cachedPosterFrame(view.payload) !== null) return;
    const payload = view.payload;
    let stale = false;
    posterSrc = null;
    ffmpegHint = false;
    resolvePosterCapture(payload).then((capture) => {
      if (stale || view.payload !== payload) return;
      if (capture.status === 'captured') {
        posterFrame = capture.dataUrl;
        cachePosterFrame(payload, capture.dataUrl);
        posterReleased = true;
      } else if (capture.status === 'light') {
        // The poster element loads through `viewfile://` (see `posterSrc`):
        // the payload path is approved once per payload, shared by every
        // bubble that mounts the same attachment (same cache pattern as the
        // asset URI).
        resolveVideoUri(payload).then((uri) => {
          if (stale || view.payload !== payload) return;
          posterSrc = uri ?? undefined;
        });
      } else {
        ffmpegHint = capture.status === 'ffmpeg_missing';
        posterReleased = true;
      }
    });
    return () => {
      stale = true;
    };
  });

  /**
   * Releases the poster from the capture continuation: a promise callback
   * runs outside any reactive flush, which is the one place where the
   * element may be detached directly.
   */
  function releaseCaptured(video: HTMLVideoElement): void {
    detachPoster(video);
    posterReleased = true;
  }

  /**
   * Captures one frame at DEFAULT_FRAME_TIME (half the duration when the
   * video is shorter) as soon as the metadata is loaded. `captureVideoFrame`
   * never throws. Every final outcome releases the poster: success shows the
   * captured frame, a failure the placeholder, and either way the parked
   * element and its media session are gone.
   */
  function onPosterMetadata(event: Event): void {
    const video = event.currentTarget as HTMLVideoElement;
    disarmWatchdog();
    cancelCapture();
    const seq = ++captureSeq;
    const controller = new AbortController();
    captureController = controller;
    captureElement = video;
    void captureVideoFrame(video, DEFAULT_FRAME_TIME, { signal: controller.signal }).then(
      (result) => {
        // A superseded capture owns nothing: the newer capture, the element
        // that replaced it or the teardown decide, so a stale resolution
        // must never release a newer element.
        if (seq !== captureSeq) return;
        captureController = null;
        captureElement = null;
        if (result.ok) {
          posterFrame = result.dataUrl;
          cachePosterFrame(view.payload, result.dataUrl);
        } else if (result.aborted) {
          return;
        } else {
          // Observable in tests and in dev only: the UI keeps the silent
          // fallback to the placeholder, no error state on purpose.
          console.warn('frame capture failed', result.error);
        }
        releaseCaptured(video);
      },
    );
  }

  /**
   * Media element failure (unsupported stream, refused protocol, decode
   * error): no capture can ever start, so the session is released into the
   * placeholder instead of staying parked.
   */
  function onPosterError(): void {
    disarmWatchdog();
    releasePoster();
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
    {#if !stageVisible}
      <span class="att-poster att-poster-idle" aria-hidden="true"></span>
    {:else if posterReleased}
      {#if posterFrame}
        <img
          class="att-poster att-frame"
          src={posterFrame}
          alt=""
          aria-hidden="true"
          data-testid="att-video-frame"
        />
      {:else}
        <!-- Released without a frame (capture failed, element errored, never
             captured): the plain black placeholder, no live media element. -->
        <span class="att-poster att-poster-idle" aria-hidden="true"></span>
      {/if}
    {:else if posterSrc !== null}
      <!-- crossorigin: the viewfile:// protocol answers with
           Access-Control-Allow-Origin, without it the canvas would be
           tainted and toDataURL would throw. The poster element holds the
           frame the capture reads, so it must be CORS-readable. -->
      <video
        class="att-poster"
        src={posterSrc ?? src}
        preload="metadata"
        crossorigin="anonymous"
        muted
        playsinline
        aria-hidden="true"
        tabindex="-1"
        bind:this={posterVideo}
        onplay={() => playback.noteVideoStart()}
        onloadedmetadata={onPosterMetadata}
        onerror={onPosterError}
        data-testid="att-video-poster"
      ></video>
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
    {#if ffmpegHint}
      <span class="att-video-hint" data-testid="att-video-hint">для превью 4K установите ffmpeg</span>
    {/if}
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

  /* Soft install hint of a heavy file whose ffmpeg is absent (R6): the
     placeholder stays, the user learns what would bring the preview back. */
  .att-video-hint {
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

  /* Captured preview frame: the whole stage once the poster element is gone. */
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
