/**
 * Display and save names for media attachments. Backend-stored media can
 * arrive with an extension-less filename (a bare 32-hex hash: generated
 * images saved from an in-memory buffer), and the stored mime type is only
 * the kind default (`image/png` even for JPEG bytes), so the extension is
 * resolved from the file bytes by the `resolve_attachment_filename` command.
 *
 * The resolved name is presentation-only: `AttachmentView.filename` stays the
 * identity key used by `media.ts`, by `data-att-filename` matching and by the
 * stored snapshots, and is never mutated here.
 */
import { transport } from '../../transport';
import type { AttachmentView } from './media';

/**
 * Whether the last path-free segment carries an extension: a dot that is not
 * the first character and is followed by at least one character.
 */
export function hasExtension(name: string): boolean {
  const base = name.split(/[\\/]/).pop() ?? name;
  const dot = base.lastIndexOf('.');
  return dot > 0 && dot < base.length - 1;
}

/** Cache of name resolutions, keyed by payload and filename. */
const filenameCache = new Map<string, Promise<string>>();

/**
 * The filename to display and propose when saving an attachment. A name with
 * an extension, or an attachment whose bytes come from a remote URL, is
 * returned immediately. Otherwise the shell inspects the stored file and
 * appends the sniffed extension; the command result is cached per
 * `(payload, filename)` so repeated renders and Save calls share one round
 * trip. Any failure resolves to the original filename: this never throws.
 */
export function resolveAttachmentFilename(
  view: Pick<AttachmentView, 'filename' | 'payload' | 'source'>,
): Promise<string> {
  if (hasExtension(view.filename)) return Promise.resolve(view.filename);
  if (view.source !== 'file') return Promise.resolve(view.filename);
  const key = `${view.payload}\u0000${view.filename}`;
  let pending = filenameCache.get(key);
  if (pending === undefined) {
    pending = transport
      .invoke('resolve_attachment_filename', {
        sourcePath: view.payload,
        filename: view.filename,
      })
      .then((resolved) => (typeof resolved === 'string' && resolved !== '' ? resolved : view.filename))
      .catch(() => view.filename);
    filenameCache.set(key, pending);
  }
  return pending;
}
