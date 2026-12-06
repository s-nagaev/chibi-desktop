/**
 * Macrotask scheduler for media playback calls. HTMLMediaElement.play()
 * must never be entered synchronously from a reactive flush or a media
 * event handler: a synchronous audio-session acquisition there can deadlock
 * the WebKit UI thread and freeze the whole app. Scheduling the call past
 * the current flush (a 0 ms macrotask) keeps the observable behaviour while
 * leaving the synchronous context. Every schedule supersedes the previous
 * one; `cancel` drops any pending call.
 */
export interface MediaScheduler {
  schedule(fn: () => void): void;
  cancel(): void;
}

export function createMediaScheduler(): MediaScheduler {
  let pending: ReturnType<typeof setTimeout> | null = null;

  return {
    schedule(fn: () => void): void {
      if (pending !== null) clearTimeout(pending);
      pending = setTimeout(() => {
        pending = null;
        fn();
      }, 0);
    },
    cancel(): void {
      if (pending !== null) {
        clearTimeout(pending);
        pending = null;
      }
    },
  };
}
