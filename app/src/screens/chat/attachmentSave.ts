/**
 * The shared attachment save flow behind the "Save..." action: the native
 * save dialog (`pick_save_path`, the shell starts it in the Downloads
 * directory) followed by the validated copy (`download_attachment`). Used by
 * the chat message context menu and the collection entry context menu, which
 * turn the outcome into their own success/error toast. Cancel answers
 * quietly (no copy, no feedback); a command failure carries the backend's
 * message for the caller's error toast.
 */
import { transport } from '../../transport';
import { asCmdError } from '../../transport/types';
import { resolveAttachmentFilename } from './attachmentNames';
import type { AttachmentView } from './media';

/** The terminal states of one save attempt, for the caller's toast. */
export type AttachmentSaveOutcome =
  | { status: 'cancelled' }
  | { status: 'saved'; destination: string }
  | { status: 'failed'; reason: string };

/**
 * Save one backend-stored attachment (`source === 'file'`) to a destination
 * the user picks in the native dialog. The caller gates on the source and
 * on single-flight; this helper runs one dialog-then-copy round trip.
 */
export async function saveAttachmentFile(view: AttachmentView): Promise<AttachmentSaveOutcome> {
  try {
    const defaultName = await resolveAttachmentFilename(view);
    const destination = await transport.invoke('pick_save_path', {
      title: 'Save attachment',
      defaultName,
    });
    if (destination === null || destination === undefined || destination === '') {
      return { status: 'cancelled' };
    }
    await transport.invoke('download_attachment', {
      sourcePath: view.payload,
      destinationPath: destination,
    });
    return { status: 'saved', destination };
  } catch (err) {
    const cmdError = asCmdError(err);
    const reason = cmdError?.message ?? (err instanceof Error ? err.message : String(err));
    return { status: 'failed', reason };
  }
}
