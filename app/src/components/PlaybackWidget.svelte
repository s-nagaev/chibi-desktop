<script lang="ts">
  /**
   * Topbar playback widget (right edge, per the approved mockup): play/pause,
   * seek bar with current/total time and stop, driven entirely by the global
   * `playback` store singleton. Visible only while a channel is active
   * (`playback.src` non-null); stop clears the channel and unmounts the
   * widget. State changes initiated anywhere (bubble play, take-over, the
   * channel element's timeupdate) are visible here immediately because the
   * store is the single source of truth.
   */
  import { playback } from '../stores/playback.svelte';

  /**
   * The range input's upper bound: the real duration once known, otherwise
   * the current position (the store clamps unknown-duration seeks to
   * [0, position], so the slider must not offer more than that). A tiny
   * floor keeps a fresh 0-position channel from collapsing to max="0".
   */
  const seekMax = $derived(playback.duration > 0 ? playback.duration : Math.max(playback.position, 0.1));

  /** Current slider value, clamped so the thumb never sits past the max. */
  const seekValue = $derived(Math.min(playback.position, seekMax));

  /**
   * m:ss formatting; anything unknown or non-positive renders as 0:00 (the
   * total time while the duration is not yet known).
   */
  function formatTime(t: number): string {
    if (!Number.isFinite(t) || t <= 0) return '0:00';
    const total = Math.floor(t);
    const minutes = Math.floor(total / 60);
    const seconds = String(total % 60).padStart(2, '0');
    return `${minutes}:${seconds}`;
  }

  function onSeekInput(event: Event): void {
    playback.seek(Number((event.currentTarget as HTMLInputElement).value));
  }
</script>

{#if playback.src !== ''}
  <div class="pb-widget" data-testid="playback-widget" role="group" aria-label="Now playing">
    <button
      type="button"
      class="pb-btn"
      onclick={() => playback.togglePause()}
      aria-label={playback.playing ? 'Pause' : 'Play'}
      title={playback.playing ? 'Pause' : 'Play'}
      data-testid="playback-playpause"
    >
      {#if playback.playing}
        <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
          <path d="M3 1.5h2.2v9H3zM6.8 1.5H9v9H6.8z" fill="currentColor" />
        </svg>
      {:else}
        <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
          <path d="M3 1.2l7 4.8-7 4.8z" fill="currentColor" />
        </svg>
      {/if}
    </button>

    <div class="pb-info">
      <span class="pb-label" title={playback.label}>{playback.label}</span>
      <div class="pb-seek-row">
        <span class="pb-time" data-testid="playback-time-current">{formatTime(playback.position)}</span>
        <input
          type="range"
          class="pb-seek"
          min="0"
          max={seekMax}
          step="0.1"
          value={seekValue}
          aria-label="Seek"
          oninput={onSeekInput}
          data-testid="playback-seek"
        />
        <span class="pb-time" data-testid="playback-time-total">{formatTime(playback.duration)}</span>
      </div>
    </div>

    <button
      type="button"
      class="pb-btn pb-stop"
      onclick={() => playback.stop()}
      aria-label="Stop playback"
      title="Stop"
      data-testid="playback-stop"
    >
      <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
        <rect x="1.5" y="1.5" width="7" height="7" rx="1" fill="currentColor" />
      </svg>
    </button>
  </div>
{/if}

<style>
  /* No card of its own: the widget dissolves into the titlebar, which
     already paints --bg-app and the bottom border. Zero vertical padding
     keeps the whole thing inside the topbar row. */
  .pb-widget {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    max-width: 340px;
  }

  .pb-btn {
    flex: none;
    display: flex;
    align-items: center;
    justify-content: center;
    width: 22px;
    height: 22px;
    border: none;
    border-radius: var(--r-sm);
    background: none;
    color: var(--text-faint);
    cursor: pointer;
  }

  .pb-btn:hover {
    background: var(--bg-elevated);
    color: var(--text-secondary);
  }

  .pb-stop:hover {
    color: var(--danger);
  }

  .pb-info {
    display: flex;
    flex-direction: column;
    gap: 1px;
    flex: 1;
    min-width: 0;
  }

  .pb-label {
    font-size: var(--fs-xs);
    line-height: 1.2;
    color: var(--text-muted);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .pb-seek-row {
    display: flex;
    align-items: center;
    gap: 6px;
  }

  .pb-time {
    flex: none;
    font-family: var(--font-mono);
    font-size: 10px;
    color: var(--text-faint);
    font-variant-numeric: tabular-nums;
  }

  /* Thin hairline track with a small round thumb instead of the default
     pill; both engines are styled because the app runs in WebKit (Tauri)
     and the tests may snapshot Mozilla-compatible rules too. */
  .pb-seek {
    width: 110px;
    height: 10px;
    appearance: none;
    -webkit-appearance: none;
    background: none;
    outline: none;
    cursor: pointer;
  }

  .pb-seek::-webkit-slider-runnable-track {
    height: 3px;
    border-radius: 2px;
    background: var(--border-strong);
  }

  .pb-seek::-webkit-slider-thumb {
    appearance: none;
    -webkit-appearance: none;
    width: 9px;
    height: 9px;
    margin-top: -3px;
    border: none;
    border-radius: 50%;
    background: var(--text-secondary);
  }

  .pb-seek:hover::-webkit-slider-thumb {
    background: var(--accent-text);
  }

  .pb-seek::-moz-range-track {
    height: 3px;
    border-radius: 2px;
    background: var(--border-strong);
  }

  .pb-seek::-moz-range-thumb {
    width: 9px;
    height: 9px;
    border: none;
    border-radius: 50%;
    background: var(--text-secondary);
  }

  .pb-seek:hover::-moz-range-thumb {
    background: var(--accent-text);
  }
</style>
