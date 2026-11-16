/**
 * Transport selection (design-doc §4.2): inside the Tauri webview the
 * production `TauriTransport` runs; a plain browser session (vite dev server,
 * tests) falls back to the in-memory `MockTransport`.
 */
import { MockTransport } from './mock';
import { TauriTransport } from './tauri';
import type { ChibiTransport } from './types';

function isTauri(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

/** The process-wide transport instance (components and stores share it). */
export const transport: ChibiTransport = isTauri() ? new TauriTransport() : new MockTransport();

export { MockTransport, TauriTransport };
export type { ChibiTransport };
