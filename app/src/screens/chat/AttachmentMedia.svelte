<script lang="ts">
  /**
   * One attachment inside a chat bubble (mockup conv-t6): image thumbnail or
   * figure (click opens the lightbox), video block showing a frame captured
   * past 0 s (click opens the lightbox), audio player row, file row with
   * download. The user and assistant roles share the kinds but not the
   * layout: user media renders compact chips/thumbs per the approved mockup,
   * assistant media renders the inline media blocks. A file whose bytes
   * cannot be resolved
   * (missing file, unresolvable storage path, failed asset fetch) degrades to
   * a neutral placeholder row with the filename, never a broken image.
   *
   * No bubble owns media playback any more: the global `playback` store plus
   * the app-shell `PlaybackChannel` own exactly one channel. An audio row is
   * an active REFLECTION of the store while its resolved URI is the channel
   * src (position, duration, playing state and seeks all follow the store);
   * otherwise it renders its own idle state. A video block renders a captured
   * frame (past 0 s) with a store-driven progress bar; real playback happens
   * in the channel or in the lightbox pane.
   */
  import { errors } from '../../stores/errors.svelte';
  import { playback } from '../../stores/playback.svelte';
  import type { AttachmentView } from './media';
  import { lightbox } from './lightbox.svelte';
  import { captureVideoFrame, DEFAULT_FRAME_TIME } from './videoFrame';
  import { viewfileUrl } from './fileViewers';
  import { resolveAttachmentFilename } from './attachmentNames';

  let {
    view,
    role,
    ownerChatId = '',
  }: { view: AttachmentView; role: 'user' | 'assistant'; ownerChatId?: string } = $props();

  /**
   * Display URI of the bytes: the remote URL itself, or the asset protocol
   * URI the shell builds for a stored file. `null` while the resolution is
   * in flight, `undefined` when it failed (the placeholder renders instead).
   */
  let src = $state<string | null | undefined>(null);

  /** Failed image load (broken media): the placeholder renders instead. */
  let imageBroken = $state(false);

  /**
   * Name shown in the card and proposed when saving. A stored attachment
   * may arrive without an extension; the shell resolves it from the file
   * bytes. `view.filename` itself is never mutated: it is the identity key
   * used by `data-att-filename` matching and the stored snapshots.
   */
  let resolvedName = $state<string | null>(null);
  const displayName = $derived(resolvedName ?? view.filename);

  $effect(() => {
    const current = view;
    let stale = false;
    resolvedName = null;
    resolveAttachmentFilename(current).then((name) => {
      if (stale) return;
      resolvedName = name;
    });
    return () => {
      stale = true;
    };
  });

  const payloadNow = $derived(view.payload);

  $effect(() => {
    if (view.source === 'url') {
      src = view.payload;
      return;
    }
    // The cache holds the resolution PROMISE, not the value: every bubble
    // mounted for the same payload path shares one command round trip (and
    // one in-flight state, so a concurrent second mount cannot hang), and a
    // failed resolution stays failed across remounts (the placeholder never
    // flaps back into a pending state).
    let stale = false;
    src = null;
    resolveAssetUri(view.payload).then((uri) => {
      if (stale || view.payload !== payloadNow) return;
      src = uri ?? undefined;
    });
    return () => {
      stale = true;
    };
  });

  /** True while this attachment's resolved URI IS the global channel src. */
  const active = $derived(src !== null && src !== undefined && playback.src === src);
  /** The active attachment is only "playing" when the store says so. */
  const activePlaying = $derived(active && playback.playing);
  /** Store-driven position/duration while active, zeros in the idle state. */
  const shownPosition = $derived(active ? playback.position : 0);
  const shownDuration = $derived(active ? playback.duration : 0);

  /**
   * Play or pause this audio row through the channel: an idle row starts
   * playback (latest-wins replaces whatever the channel held), an active row
   * toggles the store pause. No bubble-local take-over logic: the store owns
   * the semantics.
   */
  function toggleAudio(): void {
    if (src === null || src === undefined) return;
    if (playback.src === src) {
      playback.togglePause();
      return;
    }
    playback.play(src, { kind: 'audio', label: displayName, ownerChatId });
  }

  /** Seek from this row's bar: the store clamps and the channel follows. */
  function seekAudio(event: Event): void {
    playback.seek(Number((event.currentTarget as HTMLInputElement).value));
  }

  /**
   * The user thumb has no natural-size info; the lightbox pane scales it.
   * For videos the channel is paused on expand: the fullscreen pane renders
   * its own `<video>` element, and without the pause both would play in
   * parallel with overlapping sound.
   */
  function openLightbox(): void {
    if (!src) return;
    if (view.kind === 'video' && playback.src === src && playback.playing) {
      playback.togglePause();
    }
    lightbox.open(view, src);
  }

  // Hand the fullscreen playback position back to the channel once the
  // overlay closed on the same media, so resuming (from this row or the
  // widget) continues where the pane left off. The write-back never resumes
  // playback by itself, and it is dropped when the channel moved on to other
  // media. The store drops stale positions on the next open.
  $effect(() => {
    const position = lightbox.lastVideoPosition;
    if (position === null || lightbox.kind !== null) return;
    if (src === null || src === undefined || src !== position.src) return;
    if (playback.src === src) playback.seek(position.time);
    lightbox.lastVideoPosition = null;
  });

  /** Download flow: native save dialog, then the validated copy command. */
  let downloading = $state(false);

  async function download(): Promise<void> {
    if (downloading || view.source !== 'file') return;
    downloading = true;
    try {
      const destination = await transport.invoke('pick_save_path', {
        title: 'Save attachment',
        defaultName: await resolveAttachmentFilename(view),
      });
      if (destination === null) return;
      await transport.invoke('download_attachment', {
        sourcePath: view.payload,
        destinationPath: destination,
      });
    } catch (err) {
      if (!errors.catchCommandFailure('download_attachment', err)) {
        errors.push('download_failed', String(err), 'download_attachment');
      }
    } finally {
      downloading = false;
    }
  }

  function formatSize(bytes: number): string {
    if (bytes <= 0) return '';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  /** `m:ss` clock label for the media rows. */
  function formatTime(totalSeconds: number): string {
    if (!Number.isFinite(totalSeconds) || totalSeconds <= 0) return '0:00';
    const total = Math.floor(totalSeconds);
    return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
  }

  const sizeLabel = $derived(formatSize(view.size));
  const broken = $derived(src === undefined || imageBroken);

  /** Slider ceiling: the duration once known, otherwise the reached position. */
  const audioMax = $derived(
    active && shownDuration > 0 ? shownDuration : Math.max(shownPosition, 1),
  );
  /** Fill percent for the compact slider's `--att-fill` custom property. */
  const audioFill = $derived(
    audioMax > 0 ? Math.min(100, Math.max(0, (shownPosition / audioMax) * 100)) : 0,
  );
  /** Video progress fill percent for the thin store-driven bar. */
  const videoFill = $derived(
    active && shownDuration > 0 ? Math.min(100, (shownPosition / shownDuration) * 100) : 0,
  );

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

{#if broken}
  <div class="att-broken" data-testid="att-broken" role="img" aria-label="{displayName} unavailable">
    <span class="att-ico" aria-hidden="true">
      <svg width="14" height="14" viewBox="0 0 14 14" fill="none"><path d="M4 1.5h5l3 3v10H4v-13z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/><path d="M9 1.5v3h3" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/></svg>
    </span>
    <span class="att-fileinfo">
      <span class="att-name">{displayName}</span>
      <span class="att-size">unavailable</span>
    </span>
  </div>
{:else if role === 'user'}
  {#if view.kind === 'image' && src}
    <button
      type="button"
      class="att-thumb"
      title="{displayName}{sizeLabel ? ` · ${sizeLabel}` : ''}"
      aria-label="Open image {displayName}"
      onclick={openLightbox}
      data-testid="att-user-thumb"
    >
      <img
        {src}
        alt={displayName}
        loading="lazy"
        onerror={() => (imageBroken = true)}
      />
    </button>
  {:else if view.kind === 'video' && src}
    <button
      type="button"
      class="att-thumb"
      title="{displayName}{sizeLabel ? ` · ${sizeLabel}` : ''}"
      aria-label="Open video {displayName}"
      onclick={openLightbox}
      data-testid="att-user-video"
    >
      <span class="att-play"><span class="badge"><svg width="12" height="12" viewBox="0 0 12 12" fill="none"><path d="M4 2.5v7l5.5-3.5L4 2.5z" fill="currentColor"/></svg></span></span>
      {#if sizeLabel}<span class="att-dur">{sizeLabel}</span>{/if}
    </button>
  {:else if view.kind === 'audio'}
    <span class="att-chip" data-testid="att-user-audio">
      <span class="att-playbtn" aria-hidden="true"><svg width="10" height="10" viewBox="0 0 10 10" fill="none"><path d="M3.2 1.8v6.4l5-3.2-5-3.2z" fill="currentColor"/></svg></span>
      <span class="att-fileinfo">
        <span class="att-name">{displayName}</span>
        {#if sizeLabel}<span class="att-size">{sizeLabel}</span>{/if}
      </span>
    </span>
  {:else}
    <span class="att-chip" data-testid="att-user-file">
      <span class="att-ico" aria-hidden="true">
        <svg width="14" height="14" viewBox="0 0 14 14" fill="none"><path d="M4 1.5h5l3 3v10H4v-13z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/><path d="M9 1.5v3h3" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/></svg>
      </span>
      <span class="att-fileinfo">
        <span class="att-name">{displayName}</span>
        {#if sizeLabel}<span class="att-size">{sizeLabel}</span>{/if}
      </span>
      {#if view.source === 'file'}
        <button
          type="button"
          class="att-act dl"
          title="Download"
          aria-label="Download {displayName}"
          disabled={downloading}
          onclick={() => void download()}
          data-testid="att-download"
        >
          <svg width="13" height="13" viewBox="0 0 14 14" fill="none"><path d="M7 2v7M7 9L3.8 5.8M7 9l3.2-3.2M2.5 12h9" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>
        </button>
      {/if}
    </span>
  {/if}
{:else}
  {#if view.kind === 'image' && src}
    <figure class="att-figure" data-testid="att-image">
      <button
        type="button"
        class="att-canvas"
        aria-label="Open full size {displayName}"
        onclick={openLightbox}
        data-testid="att-image-open"
      >
        <img {src} alt={displayName} loading="lazy" onerror={() => (imageBroken = true)} />
        <span class="att-zoom">
          <svg width="11" height="11" viewBox="0 0 12 12" fill="none"><path d="M7.5 1.5h3v3M4.5 10.5h-3v-3M10.5 1.5L7 5M1.5 10.5L5 7" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>
          open full size
        </span>
      </button>
      <figcaption>{displayName}{sizeLabel ? ` · ${sizeLabel}` : ''}</figcaption>
    </figure>
  {:else if view.kind === 'video' && src}
    <div class="att-video" data-testid="att-video">
      <!-- Static preview: the poster element never plays (no controls, no
           autoplay); it only loads metadata so one frame past 0 s can be
           captured. Real playback lives in the channel or the pane. -->
      <button
        type="button"
        class="att-video-stage"
        title="Open in fullscreen"
        aria-label="Open video {displayName} in fullscreen"
        onclick={openLightbox}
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
          onclick={openLightbox}
          data-testid="att-video-expand"
        >
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none"><path d="M1.5 4V1.5H4M8 1.5h2.5V4M10.5 8v2.5H8M4 10.5H1.5V8" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>
        </button>
      </div>
    </div>
  {:else if view.kind === 'audio' && src}
    <div class="att-audio" data-testid="att-audio">
      <button
        type="button"
        class="att-playbtn"
        title={activePlaying ? 'Pause' : 'Play'}
        aria-label="{activePlaying ? 'Pause' : 'Play'} {displayName}"
        onclick={toggleAudio}
        data-testid="att-audio-toggle"
      >
        {#if activePlaying}
          <svg width="10" height="10" viewBox="0 0 10 10" fill="none"><path d="M2.4 1.6h2.1v6.8H2.4zM5.5 1.6h2.1v6.8H5.5z" fill="currentColor"/></svg>
        {:else}
          <svg width="10" height="10" viewBox="0 0 10 10" fill="none"><path d="M3.2 1.8v6.4l5-3.2-5-3.2z" fill="currentColor"/></svg>
        {/if}
      </button>
      <span class="att-audio-mid">
        <span class="att-track">{displayName}</span>
        <input
          type="range"
          class="att-progress"
          style="--att-fill: {audioFill}%"
          min="0"
          max={audioMax}
          step="0.1"
          value={shownPosition}
          disabled={!active}
          oninput={seekAudio}
          aria-label="Seek {displayName}"
          data-testid="att-audio-progress"
        />
      </span>
      <span class="att-time" data-testid="att-audio-time">{formatTime(shownPosition)} / {formatTime(shownDuration)}</span>
      {#if activePlaying}
        <span class="att-eq" data-testid="att-playing" aria-label="Playing"><i></i><i></i><i></i></span>
      {/if}
    </div>
  {:else if view.source === 'file'}
    <div class="att-file-row" data-testid="att-file">
      <span class="att-ico" aria-hidden="true">
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="M4 1.5h5l3 3v10H4v-13z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/><path d="M9 1.5v3h3" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/><path d="M6 8h4M6 10.5h4" stroke="currentColor" stroke-width="1.1" stroke-linecap="round"/></svg>
      </span>
      <span class="att-fileinfo">
        <span class="att-name">{displayName}</span>
        {#if sizeLabel}<span class="att-size">{sizeLabel}</span>{/if}
      </span>
      <button
        type="button"
        class="att-dl-btn"
        disabled={downloading}
        onclick={() => void download()}
        data-testid="att-download"
      >
        <svg width="12" height="12" viewBox="0 0 14 14" fill="none"><path d="M7 2v7M7 9L3.8 5.8M7 9l3.2-3.2M2.5 12h9" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>
        Download
      </button>
    </div>
  {:else}
    <div class="att-file-row" data-testid="att-file">
      <span class="att-ico" aria-hidden="true">
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="M4 1.5h5l3 3v10H4v-13z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/><path d="M9 1.5v3h3" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/></svg>
      </span>
      <span class="att-fileinfo">
        <span class="att-name">{displayName}</span>
        {#if view.caption}<span class="att-size">{view.caption}</span>{/if}
      </span>
    </div>
  {/if}
{/if}

<style>
  /* Shared pieces (mockup conv-t6 naming). */
  .att-ico {
    flex: none;
    color: var(--accent-text);
    line-height: 0;
  }

  .att-fileinfo {
    min-width: 0;
    display: flex;
    flex-direction: column;
  }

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

  /* Broken-attachment placeholder: a neutral file row, never a broken img. */
  .att-broken {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    max-width: 280px;
    padding: 6px 10px;
    border: 1px dashed var(--border-strong);
    border-radius: var(--r-md);
    background: var(--bg-panel);
    color: var(--text-muted);
  }

  /* User chips (mockup `.att-chip` / `.att-thumb`). */
  .att-chip {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    max-width: 280px;
    padding: 6px 10px;
    border: 1px solid var(--border-strong);
    border-radius: var(--r-md);
    background: var(--bg-panel);
  }

  .att-playbtn {
    flex: none;
    width: 26px;
    height: 26px;
    border-radius: 50%;
    background: var(--accent);
    color: var(--accent-ink);
    display: grid;
    place-items: center;
    border: none;
    cursor: pointer;
    padding: 0;
  }

  .att-act {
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

  .att-act:hover {
    background: var(--bg-elevated);
    color: var(--text-primary);
  }

  .att-act.dl {
    color: var(--accent-text);
  }

  .att-act:disabled {
    opacity: 0.4;
    cursor: default;
  }

  .att-thumb {
    position: relative;
    width: 148px;
    height: 96px;
    border-radius: var(--r-md);
    border: 1px solid var(--border-strong);
    overflow: hidden;
    flex: none;
    padding: 0;
    background: var(--bg-code);
    cursor: zoom-in;
  }

  .att-thumb img {
    display: block;
    width: 100%;
    height: 100%;
    object-fit: cover;
  }

  .att-play {
    position: absolute;
    inset: 0;
    display: grid;
    place-items: center;
    background: rgba(0, 0, 0, 0.22);
  }

  .att-play .badge {
    width: 30px;
    height: 30px;
    border-radius: 50%;
    background: rgba(20, 18, 15, 0.78);
    border: 1px solid rgba(255, 255, 255, 0.28);
    display: grid;
    place-items: center;
    color: #fff;
  }

  .att-dur {
    position: absolute;
    right: 6px;
    bottom: 6px;
    padding: 1px 6px;
    border-radius: var(--r-sm);
    background: rgba(0, 0, 0, 0.66);
    font-family: var(--font-mono);
    font-size: 10px;
    color: #ede8df;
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

  /* Agent inline media (mockup `.att-figure` / `.att-video` / `.att-audio` /
     `.att-file-row`). */
  .att-figure {
    margin: var(--sp-3) 0;
    max-width: 420px;
    border: 1px solid var(--border);
    border-radius: var(--r-md);
    overflow: hidden;
    background: var(--bg-panel);
  }

  .att-figure .att-canvas {
    display: block;
    width: 100%;
    height: 210px;
    position: relative;
    cursor: zoom-in;
    padding: 0;
    border: none;
    background: var(--bg-code);
  }

  .att-figure .att-canvas img {
    display: block;
    width: 100%;
    height: 100%;
    object-fit: cover;
  }

  .att-figure .att-zoom {
    position: absolute;
    right: 8px;
    bottom: 8px;
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 3px 8px;
    border-radius: var(--r-sm);
    background: rgba(0, 0, 0, 0.66);
    color: #ede8df;
    font-family: var(--font-mono);
    font-size: 10px;
    opacity: 0;
    transition: opacity 0.15s ease;
  }

  .att-figure .att-canvas:hover .att-zoom {
    opacity: 1;
  }

  .att-figure figcaption {
    padding: 6px 10px;
    border-top: 1px solid var(--border);
    font-family: var(--font-mono);
    font-size: 10px;
    color: var(--text-faint);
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

  /* Audio row: play button, name + seek bar stack, clock, playing indicator. */
  .att-audio {
    display: flex;
    align-items: center;
    gap: 10px;
    margin: var(--sp-3) 0;
    max-width: 420px;
    padding: 8px 12px;
    border: 1px solid var(--border);
    border-radius: var(--r-md);
    background: var(--bg-panel);
  }

  .att-audio-mid {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 3px;
  }

  .att-audio .att-track {
    font-size: var(--fs-xs);
    color: var(--text-muted);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  /* Compact seek slider (mockup variant 2): 4px rounded rail, 10px round
     thumb, constant 18px hit area. The element stays a plain `<input
     type="range">`; both engines are styled because the app runs in WebKit
     (Tauri) and tests may snapshot Mozilla-compatible rules too. WebKit has
     no native paint for the played range once `appearance` is dropped, so
     the fill is a gradient clipped to the `--att-fill` custom property;
     Firefox uses the native `::-moz-range-progress` instead. */
  .att-progress {
    appearance: none;
    -webkit-appearance: none;
    width: 100%;
    height: 18px;
    margin: 0;
    background: none;
    outline: none;
    cursor: pointer;
  }

  .att-progress::-webkit-slider-runnable-track {
    height: 4px;
    border-radius: 2px;
    background: linear-gradient(
      to right,
      var(--accent) 0,
      var(--accent) var(--att-fill, 0%),
      var(--border-strong) var(--att-fill, 0%),
      var(--border-strong) 100%
    );
  }

  .att-progress::-webkit-slider-thumb {
    appearance: none;
    -webkit-appearance: none;
    width: 10px;
    height: 10px;
    margin-top: -3px;
    border: none;
    border-radius: 50%;
    background: var(--accent);
    box-shadow: 0 0 0 1px rgba(0, 0, 0, 0.35);
  }

  .att-progress::-moz-range-track {
    height: 4px;
    border-radius: 2px;
    background: var(--border-strong);
  }

  .att-progress::-moz-range-progress {
    height: 4px;
    border-radius: 2px;
    background: var(--accent);
  }

  .att-progress::-moz-range-thumb {
    width: 10px;
    height: 10px;
    border: none;
    border-radius: 50%;
    background: var(--accent);
    box-shadow: 0 0 0 1px rgba(0, 0, 0, 0.35);
  }

  .att-progress:disabled {
    cursor: default;
    opacity: 0.55;
  }

  .att-time {
    flex: none;
    font-family: var(--font-mono);
    font-size: 10px;
    color: var(--text-faint);
    white-space: nowrap;
  }

  .att-file-row {
    display: flex;
    align-items: center;
    gap: 10px;
    margin: var(--sp-3) 0;
    max-width: 420px;
    padding: 8px 12px;
    border: 1px solid var(--border);
    border-radius: var(--r-md);
    background: var(--bg-panel);
  }

  .att-dl-btn {
    margin-left: auto;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 4px 10px;
    border-radius: var(--r-full);
    border: 1px solid var(--border-strong);
    font-size: var(--fs-xs);
    color: var(--text-secondary);
    background: transparent;
    cursor: pointer;
    flex: none;
  }

  .att-dl-btn:hover:not(:disabled) {
    border-color: var(--accent-ring);
    color: var(--accent-text);
    background: var(--accent-dim);
  }

  .att-dl-btn:disabled {
    opacity: 0.4;
    cursor: default;
  }
</style>
<script module lang="ts">
  import { transport } from '../../transport';

  /**
   * Asset-URI cache shared by every bubble instance: one command round trip
   * per stored payload path per session. The cached promise resolves to the
   * URI, or to `null` when the resolution failed (missing file, path outside
   * the storage root): the placeholder stays, never a broken image and never
   * a pending hang.
   */
  const assetUriCache = new Map<string, Promise<string | null>>();

  function resolveAssetUri(payload: string): Promise<string | null> {
    let pending = assetUriCache.get(payload);
    if (pending === undefined) {
      pending = transport
        .invoke('attachment_asset_uri', { path: payload })
        .then((uri) => uri)
        .catch(() => null);
      assetUriCache.set(payload, pending);
    }
    return pending;
  }

  /**
   * Poster-URI cache shared by every bubble instance, same shape as the asset
   * cache: one `approve_view_file` round trip per video payload path per
   * session. The cached promise resolves to the `viewfile://` URL of the
   * canonical path the shell approved, or to `null` when the approval failed
   * (the poster then falls back to the asset URI, capture stays silent).
   */
  const videoUriCache = new Map<string, Promise<string | null>>();

  function resolveVideoUri(payload: string): Promise<string | null> {
    let pending = videoUriCache.get(payload);
    if (pending === undefined) {
      pending = transport
        .invoke('approve_view_file', { path: payload })
        .then((canonical) => viewfileUrl(canonical))
        .catch(() => null);
      videoUriCache.set(payload, pending);
    }
    return pending;
  }
</script>
