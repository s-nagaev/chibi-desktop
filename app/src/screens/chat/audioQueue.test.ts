import { describe, expect, it } from 'vitest';

import type { AttachmentView } from './media';
import { audioTracksInMessageOrder } from './audioQueue';

function view(kind: AttachmentView['kind'], filename: string): AttachmentView {
  return {
    id: filename,
    kind,
    mimeType: 'application/octet-stream',
    filename,
    size: 10,
    source: 'file',
    payload: `/data/media/${filename}`,
    caption: null,
  };
}

describe('audioTracksInMessageOrder', () => {
  it('collects audio attachments top-to-bottom in message order', () => {
    const tracks = audioTracksInMessageOrder([
      { attachments: [view('audio', 'one.ogg')] },
      { attachments: [view('audio', 'two.ogg')] },
      { attachments: [view('audio', 'three.ogg')] },
    ]);

    expect(tracks.map((t) => t.filename)).toEqual(['one.ogg', 'two.ogg', 'three.ogg']);
  });

  it('keeps every audio of one message in attachment order, videos excluded', () => {
    const tracks = audioTracksInMessageOrder([
      { attachments: [view('image', 'pic.png'), view('audio', 'voice.ogg')] },
      { attachments: [view('video', 'clip.mp4'), view('audio', 'song.mp3')] },
    ]);

    expect(tracks.map((t) => t.filename)).toEqual(['voice.ogg', 'song.mp3']);
  });

  it('treats messages without attachments as silent', () => {
    const tracks = audioTracksInMessageOrder([
      { attachments: [view('audio', 'one.ogg')] },
      {},
      { attachments: [view('file', 'doc.pdf')] },
    ]);

    expect(tracks.map((t) => t.filename)).toEqual(['one.ogg']);
  });

  it('returns an empty list for a chat without audio', () => {
    expect(audioTracksInMessageOrder([{ attachments: [view('video', 'clip.mp4')] }])).toEqual([]);
    expect(audioTracksInMessageOrder([])).toEqual([]);
  });
});
