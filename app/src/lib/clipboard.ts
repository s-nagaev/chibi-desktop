/**
 * Clipboard write with a fallback: `navigator.clipboard.writeText` first
 * (the normal path in the Tauri webview), then the legacy
 * `document.execCommand('copy')` route when the async API is missing or
 * rejects (older webviews, permission denials). Returns true only when a
 * write plausibly succeeded, so callers can show real feedback.
 */
export async function copyText(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to the legacy path.
    }
  }
  if (typeof document === 'undefined') return false;
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    return ok;
  } catch {
    return false;
  }
}
