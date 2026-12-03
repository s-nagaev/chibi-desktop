/**
 * Shared lightbox state (mockup `.att-lightbox`): one overlay serves the
 * image pane and the dedicated video pane. Components open it with a view
 * plus its resolved display URI; close runs through the X button, the
 * backdrop, Esc (the overlay component's window keydown) and
 * programmatically. Runes live in this `.svelte.ts` module (Svelte 5).
 */
import type { AttachmentView } from './media';

class LightboxStore {
  /** null = closed; otherwise the pane kind. */
  kind = $state<'image' | 'video' | null>(null);
  src = $state('');
  filename = $state('');
  caption = $state<string | null>(null);

  /**
   * Playback position of the fullscreen video, captured at close time and
   * handed to the inline player so it can resume from the same point. The
   * entry carries the display URI it belongs to; the next open drops any
   * stale position.
   */
  lastVideoPosition = $state<{ src: string; time: number } | null>(null);

  open(view: AttachmentView, src: string): void {
    if (view.kind === 'image' || view.kind === 'video') {
      this.kind = view.kind;
    } else {
      // Audio and files have no fullscreen pane; a plain file row renders
      // them instead. Opening with a non-pane kind is a caller bug; ignore.
      return;
    }
    this.lastVideoPosition = null;
    this.src = src;
    this.filename = view.filename;
    this.caption = view.caption ?? null;
  }

  /** Capture the fullscreen video playback position right before closing. */
  captureVideoPosition(time: number): void {
    if (this.kind === 'video') {
      this.lastVideoPosition = { src: this.src, time };
    }
  }

  close(): void {
    this.kind = null;
    this.src = '';
  }
}

export const lightbox = new LightboxStore();
