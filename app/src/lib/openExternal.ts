/**
 * Open one external link in the system browser: the shell command
 * `open_external` validates the scheme and hands the URL to the platform
 * opener, so the webview never navigates away from the app. A failure is
 * swallowed (the caller still prevented the default navigation, and a link
 * that cannot open must not surface an unhandled rejection).
 */
import { transport } from '../transport';

export async function openExternal(url: string): Promise<void> {
  try {
    await transport.invoke('open_external', { url });
  } catch {
    // The link is a convenience: a failed open stays silent.
  }
}

/**
 * Anchor click handler: prevents the webview navigation synchronously (before
 * the async open is awaited) and sends the URL to the system browser. Both
 * About surfaces (the dialog and the Settings card) use this one handler.
 */
export function openExternalLink(event: MouseEvent, url: string): void {
  event.preventDefault();
  void openExternal(url);
}
