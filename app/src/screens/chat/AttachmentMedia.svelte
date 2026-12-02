<script lang="ts">
  /**
   * One attachment inside a chat bubble (mockup conv-t6): image thumbnail or
   * figure (click opens the lightbox), inline video player with native
   * controls, audio player, file row with download. The user and assistant
   * roles share the kinds but not the layout: user media renders compact
   * chips/thumbs per the approved mockup, assistant media renders the inline
   * media blocks. A file whose bytes cannot be resolved (missing file,
   * unresolvable storage path, failed asset fetch) degrades to a neutral
   * placeholder row with the filename, never a broken image.
   */
  import { errors } from '../../stores/errors.svelte';
  import type { AttachmentView } from './media';
  import { lightbox } from './lightbox.svelte';

  let { view, role }: { view: AttachmentView; role: 'user' | 'assistant' } = $props();

  /**
   * Display URI of the bytes: the remote URL itself, or the asset protocol
   * URI the shell builds for a stored file. `null` while the resolution is
   * in flight, `undefined` when it failed (the placeholder renders instead).
   */
  let src = $state<string | null | undefined>(null);

  /** Failed image load (broken media): the placeholder renders instead. */
  let imageBroken = $state(false);

  /** Inline video element of the assistant block, if this view is a video. */
  let inlineVideo = $state<HTMLVideoElement | null>(null);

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

  /**
   * The user thumb has no natural-size info; the lightbox pane scales it.
   * For videos the inline player is paused on expand: the fullscreen pane
   * renders its own `<video>` element, and without the pause both would
   * play in parallel with overlapping sound.
   */
  function openLightbox(): void {
    if (!src) return;
    if (view.kind === 'video') inlineVideo?.pause();
    lightbox.open(view, src);
  }

  // Hand the fullscreen playback position back to the inline player once the
  // overlay closed on the same media, so play resumes where the pane left
  // off. The store drops stale positions on the next open.
  $effect(() => {
    const position = lightbox.lastVideoPosition;
    if (position === null || lightbox.kind !== null) return;
    if (src === null || src === undefined || src !== position.src) return;
    const video = inlineVideo;
    if (video === null) return;
    video.currentTime = position.time;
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
        defaultName: view.filename,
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

  const sizeLabel = $derived(formatSize(view.size));
  const broken = $derived(src === undefined || imageBroken);
</script>

{#if broken}
  <div class="att-broken" data-testid="att-broken" role="img" aria-label="{view.filename} unavailable">
    <span class="att-ico" aria-hidden="true">
      <svg width="14" height="14" viewBox="0 0 14 14" fill="none"><path d="M4 1.5h5l3 3v10H4v-13z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/><path d="M9 1.5v3h3" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/></svg>
    </span>
    <span class="att-fileinfo">
      <span class="att-name">{view.filename}</span>
      <span class="att-size">unavailable</span>
    </span>
  </div>
{:else if role === 'user'}
  {#if view.kind === 'image' && src}
    <button
      type="button"
      class="att-thumb"
      title="{view.filename}{sizeLabel ? ` · ${sizeLabel}` : ''}"
      aria-label="Open image {view.filename}"
      onclick={openLightbox}
      data-testid="att-user-thumb"
    >
      <img
        {src}
        alt={view.filename}
        loading="lazy"
        onerror={() => (imageBroken = true)}
      />
    </button>
  {:else if view.kind === 'video' && src}
    <button
      type="button"
      class="att-thumb"
      title="{view.filename}{sizeLabel ? ` · ${sizeLabel}` : ''}"
      aria-label="Open video {view.filename}"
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
        <span class="att-name">{view.filename}</span>
        {#if sizeLabel}<span class="att-size">{sizeLabel}</span>{/if}
      </span>
    </span>
  {:else}
    <span class="att-chip" data-testid="att-user-file">
      <span class="att-ico" aria-hidden="true">
        <svg width="14" height="14" viewBox="0 0 14 14" fill="none"><path d="M4 1.5h5l3 3v10H4v-13z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/><path d="M9 1.5v3h3" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/></svg>
      </span>
      <span class="att-fileinfo">
        <span class="att-name">{view.filename}</span>
        {#if sizeLabel}<span class="att-size">{sizeLabel}</span>{/if}
      </span>
      {#if view.source === 'file'}
        <button
          type="button"
          class="att-act dl"
          title="Download"
          aria-label="Download {view.filename}"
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
        aria-label="Open full size {view.filename}"
        onclick={openLightbox}
        data-testid="att-image-open"
      >
        <img {src} alt={view.filename} loading="lazy" onerror={() => (imageBroken = true)} />
        <span class="att-zoom">
          <svg width="11" height="11" viewBox="0 0 12 12" fill="none"><path d="M7.5 1.5h3v3M4.5 10.5h-3v-3M10.5 1.5L7 5M1.5 10.5L5 7" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>
          open full size
        </span>
      </button>
      <figcaption>{view.filename}{sizeLabel ? ` · ${sizeLabel}` : ''}</figcaption>
    </figure>
  {:else if view.kind === 'video' && src}
    <div class="att-video" data-testid="att-video">
      <video bind:this={inlineVideo} {src} controls preload="metadata" aria-label="Video {view.filename}">
        <track kind="captions" />
      </video>
      <div class="att-video-foot">
        <span class="att-name">{view.filename}</span>
        {#if sizeLabel}<span class="att-size">{sizeLabel}</span>{/if}
        <button
          type="button"
          class="att-expand"
          title="Open in fullscreen"
          aria-label="Open video {view.filename} in fullscreen"
          onclick={openLightbox}
          data-testid="att-video-expand"
        >
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none"><path d="M1.5 4V1.5H4M8 1.5h2.5V4M10.5 8v2.5H8M4 10.5H1.5V8" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>
        </button>
      </div>
    </div>
  {:else if view.kind === 'audio' && src}
    <div class="att-audio" data-testid="att-audio">
      <span class="att-playbtn" aria-hidden="true"><svg width="10" height="10" viewBox="0 0 10 10" fill="none"><path d="M3.2 1.8v6.4l5-3.2-5-3.2z" fill="currentColor"/></svg></span>
      <audio {src} controls preload="metadata" aria-label="Audio {view.filename}" data-testid="att-audio-player">
        <track kind="captions" />
      </audio>
      <span class="att-track">{view.filename}</span>
    </div>
  {:else if view.source === 'file'}
    <div class="att-file-row" data-testid="att-file">
      <span class="att-ico" aria-hidden="true">
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="M4 1.5h5l3 3v10H4v-13z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/><path d="M9 1.5v3h3" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/><path d="M6 8h4M6 10.5h4" stroke="currentColor" stroke-width="1.1" stroke-linecap="round"/></svg>
      </span>
      <span class="att-fileinfo">
        <span class="att-name">{view.filename}</span>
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
        <span class="att-name">{view.filename}</span>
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

  .att-video video {
    display: block;
    width: 100%;
    max-height: 240px;
    background: #000;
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

  .att-audio audio {
    flex: 1;
    min-width: 0;
    height: 32px;
  }

  .att-audio .att-track {
    flex: none;
    max-width: 140px;
    font-size: var(--fs-xs);
    color: var(--text-muted);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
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
</script>
