/**
 * Audio auto-advance queue (global playback): the pure logic behind the
 * chat screen's queue registration. The ordered audio inventory of a
 * thread's messages, top-to-bottom in message order and left-to-right
 * within one message. Videos never queue: a finished video stops, it is
 * never chained into audio playback.
 */
import type { AttachmentView } from './media';

/**
 * Audio attachments of the messages in playback order: every audio item
 * (music and voice messages alike) of every message, in message order.
 * The caller resolves each payload to a display URI before registering.
 */
export function audioTracksInMessageOrder(
  messages: readonly { attachments?: AttachmentView[] }[],
): AttachmentView[] {
  const tracks: AttachmentView[] = [];
  for (const message of messages) {
    for (const view of message.attachments ?? []) {
      if (view.kind === 'audio') tracks.push(view);
    }
  }
  return tracks;
}
