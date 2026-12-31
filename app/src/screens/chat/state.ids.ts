/**
 * The id source for threads and messages: `crypto.randomUUID` where the
 * runtime has it (Tauri webview and the jsdom test environment do), with a
 * timestamp/random fallback otherwise.
 */
export function newId(): string {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `id-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}
