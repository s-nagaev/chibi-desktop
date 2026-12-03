import { describe, expect, it } from 'vitest';

import type { AttachmentWire, StoredAttachment } from '../../transport/types';
import {
  attachmentViewFromStored,
  attachmentViewFromWire,
  dropDescribeCopyTwins,
  mergeAttachmentViews,
  mergeRecoveredViews,
  pairHistoryAttachments,
  parseLightboxDeepLink,
  parseLightboxThread,
  toStoredAttachment,
  viewsFromSpecs,
  type AttachmentView,
} from './media';

function wire(overrides: Partial<AttachmentWire>): AttachmentWire {
  return {
    kind: 'image',
    mimeType: 'image/png',
    filename: 'photo.png',
    size: 340 * 1024,
    source: 'file',
    payload: '/data/media/photo.png',
    caption: null,
    ...overrides,
  };
}

describe('wire and spec conversion', () => {
  it('converts a wire attachment into a renderable view', () => {
    const view = attachmentViewFromWire(
      wire({ kind: 'audio', mimeType: 'audio/mpeg', filename: 'song.mp3', size: 5 }),
    );
    expect(view.kind).toBe('audio');
    expect(view.filename).toBe('song.mp3');
    expect(view.size).toBe(5);
    expect(view.caption).toBeNull();
  });

  it('builds user-message views from send specs and drops the describe copies', () => {
    const views = viewsFromSpecs([
      { path: '/uploads/photo-1.png', filename: 'photo.png', mimeType: 'image/png', size: 340 * 1024 },
      {
        path: '/uploads/photo-copy.jpeg',
        filename: 'photo.png',
        mimeType: 'image/jpeg',
        size: 1024,
        describeCopy: true,
      },
      { path: '/uploads/notes.pdf', filename: 'notes.pdf', mimeType: null, size: 1024 },
    ]);
    // One item per logical attachment: the internal describe-copy never
    // becomes its own bubble item.
    expect(views.map((v) => v.payload)).toEqual(['/uploads/photo-1.png', '/uploads/notes.pdf']);
    expect(views[0]?.kind).toBe('image');
    // An unknown mime degrades to a plain file, honestly named.
    expect(views[1]?.kind).toBe('file');
    expect(views[1]?.mimeType).toBe('application/octet-stream');
  });

  it('derives the kind from the mime prefixes of a spec', () => {
    const views = viewsFromSpecs([
      { path: '/a.mp3', mimeType: 'audio/mpeg', size: 1 },
      { path: '/b.mov', mimeType: 'video/quicktime', size: 1 },
      { path: '/c.png', mimeType: 'image/png; charset=binary', size: 1 },
    ]);
    expect(views.map((v) => v.kind)).toEqual(['audio', 'video', 'image']);
  });
});

describe('describe-copy pairing', () => {
  it('keeps one item per same-filename image group: the copy drops', () => {
    const original: AttachmentView = {
      id: 'a',
      kind: 'image',
      mimeType: 'image/png',
      filename: 'big.png',
      size: 15 * 1024 * 1024,
      source: 'file',
      payload: '/uploads/big-1.png',
      caption: null,
    };
    const copy: AttachmentView = { ...original, id: 'b', mimeType: 'image/jpeg', size: 1024, payload: '/uploads/copy.jpeg' };
    expect(dropDescribeCopyTwins([original, copy])).toEqual([original]);
  });

  it('keeps distinct images and different kinds untouched', () => {
    const one: AttachmentView = { id: 'a', kind: 'image', mimeType: 'image/png', filename: 'a.png', size: 10, source: 'file', payload: '/a.png', caption: null };
    const two: AttachmentView = { id: 'b', kind: 'image', mimeType: 'image/png', filename: 'b.png', size: 10, source: 'file', payload: '/b.png', caption: null };
    const sound: AttachmentView = { id: 'c', kind: 'audio', mimeType: 'audio/mpeg', filename: 'a.mp3', size: 10, source: 'file', payload: '/a.mp3', caption: null };
    expect(dropDescribeCopyTwins([one, two, sound])).toHaveLength(3);
  });
});

describe('merge idempotency', () => {
  it('does not duplicate an entry a recovery re-run re-delivers', () => {
    const existing: AttachmentView = { id: 'a', kind: 'image', mimeType: 'image/png', filename: 'a.png', size: 10, source: 'file', payload: '/a.png', caption: null };
    const again: AttachmentView = { ...existing, id: 'b' };
    const merged = mergeAttachmentViews([existing], [again]);
    expect(merged).toHaveLength(1);
  });

  it('returns the existing array untouched when nothing is new', () => {
    const existing: AttachmentView[] = [];
    expect(mergeAttachmentViews(existing, [])).toBe(existing);
    expect(mergeAttachmentViews(undefined, [])).toBeUndefined();
  });
});

describe('history pairing (attachments_result recovery)', () => {
  /** Helper: all views paired onto one message, matched first then fresh. */
  function paired(
    pairing: { matched: AttachmentView[]; fresh: AttachmentView[] } | undefined,
  ): string[] {
    return [...(pairing?.matched ?? []), ...(pairing?.fresh ?? [])].map((v) => v.filename);
  }

  it('pairs entries onto stored messages role-ordinally (integer backend ids)', () => {
    const messages = [
      { id: 'm1', role: 'user' },
      { id: 'm2', role: 'assistant' },
      { id: 'm3', role: 'user' },
      { id: 'm4', role: 'assistant' },
    ];
    const entries = [
      wire({ messageId: 1, role: 'user', filename: 'upload.png' }),
      wire({ messageId: 2, role: 'assistant', kind: 'video', mimeType: 'video/mp4', filename: 'clip.mp4' }),
      wire({ messageId: 3, role: 'user', filename: 'second.pdf', kind: 'file', mimeType: 'application/pdf' }),
    ];
    const pairing = pairHistoryAttachments(messages, entries);
    expect([...pairing.keys()].sort()).toEqual(['m1', 'm2', 'm3']);
    expect(paired(pairing.get('m1'))).toEqual(['upload.png']);
    expect(pairing.get('m2')?.fresh[0]?.kind).toBe('video');
    expect(paired(pairing.get('m3'))).toEqual(['second.pdf']);
  });

  it('pairs a sparse history: media lands on the message that owns it, not the first of the role', () => {
    // The review's repro: the entries list only carries the messages WITH
    // attachments, so an image on the third user message must not land on
    // the first one (the backend's Message.id is a nanosecond timestamp, so
    // the id itself indexes nothing).
    const messages = [
      { id: 'm1', role: 'user' },
      { id: 'm2', role: 'assistant' },
      { id: 'm3', role: 'user' },
      { id: 'm4', role: 'assistant' },
      { id: 'm5', role: 'user' },
      { id: 'm6', role: 'assistant' },
    ];
    const pairing = pairHistoryAttachments(messages, [
      wire({ messageId: 5, role: 'user', filename: 'turn3.png' }),
    ]);
    expect(pairing.has('m1')).toBe(false);
    expect(paired(pairing.get('m5'))).toEqual(['turn3.png']);
  });

  it('pairs a sparse mixed-role history when nothing content-matches', () => {
    const messages = [
      { id: 'u1', role: 'user' },
      { id: 'a1', role: 'assistant' },
      { id: 'u2', role: 'user' },
      { id: 'a2', role: 'assistant' },
      { id: 'u3', role: 'user' },
      { id: 'a3', role: 'assistant' },
    ];
    const pairing = pairHistoryAttachments(messages, [
      wire({ messageId: 11, role: 'user', filename: 'one.png' }),
      wire({ messageId: 12, role: 'assistant', filename: 'two.mp4', kind: 'video', mimeType: 'video/mp4' }),
    ]);
    expect(paired(pairing.get('u3'))).toEqual(['one.png']);
    expect(paired(pairing.get('a3'))).toEqual(['two.mp4']);
  });

  it('content-matches a send-time chip even in a sparse history and marks it matched', () => {
    // The dominant reopen case: the desktop snapshot carries the send-time
    // view (staged payload) on the right message; the history entry is the
    // same logical upload under the backend's uuid path.
    const messages: { id: string; role: string; attachments?: AttachmentView[] }[] = [
      {
        id: 'm1',
        role: 'user',
        attachments: [
          {
            id: 'att-1',
            kind: 'image',
            mimeType: 'image/png',
            filename: 'photo.png',
            size: 340 * 1024,
            source: 'file',
            payload: '/uploads/photo-1.png',
            caption: null,
          },
        ],
      },
      { id: 'm2', role: 'assistant' },
      { id: 'm3', role: 'user' },
    ];
    const pairing = pairHistoryAttachments(messages, [
      wire({ messageId: 7, role: 'user', payload: '/data/uploads/9f8e.png' }),
    ]);
    expect(pairing.size).toBe(1);
    expect(pairing.get('m1')?.matched.map((v) => v.payload)).toEqual(['/data/uploads/9f8e.png']);
    expect(pairing.get('m1')?.fresh).toHaveLength(0);
  });

  it('lands leftovers on the last message of their role when histories drift', () => {
    const messages = [
      { id: 'm1', role: 'user' },
      { id: 'm2', role: 'assistant' },
    ];
    const entries = [
      wire({ messageId: 1, role: 'user', filename: 'first.png' }),
      wire({ messageId: 9, role: 'user', filename: 'orphan.png' }),
    ];
    const pairing = pairHistoryAttachments(messages, entries);
    expect(paired(pairing.get('m1'))).toEqual(['first.png', 'orphan.png']);
    expect(pairing.has('m2')).toBe(false);
  });

  it('drops the describe-copy twin of one wire message but keeps other messages', () => {
    const messages = [
      { id: 'm1', role: 'user' },
      { id: 'm2', role: 'user' },
    ];
    const entries = [
      wire({ messageId: 1, role: 'user', filename: 'big.png', size: 15 * 1024 * 1024 }),
      wire({ messageId: 1, role: 'user', filename: 'big.png', mimeType: 'image/jpeg', size: 1024 }),
      wire({ messageId: 2, role: 'user', filename: 'big.png', size: 15 * 1024 * 1024 }),
    ];
    const pairing = pairHistoryAttachments(messages, entries);
    expect(pairing.get('m1')?.matched).toHaveLength(0);
    expect(pairing.get('m1')?.fresh).toHaveLength(1);
    expect(pairing.get('m2')?.fresh).toHaveLength(1);
  });

  it('skips entries when the snapshot has no message of the entry role', () => {
    const pairing = pairHistoryAttachments([{ id: 'a', role: 'assistant' }], [
      wire({ messageId: 1, role: 'user' }),
    ]);
    expect(pairing.size).toBe(0);
  });
});

describe('recovery merge (same upload, backend path)', () => {
  const staged: AttachmentView = {
    id: 'att-1',
    kind: 'image',
    mimeType: 'image/png',
    filename: 'photo.png',
    size: 340 * 1024,
    source: 'file',
    payload: '/uploads/photo-1.png',
    caption: null,
  };

  it('refreshes the payload of the matching view in place (id and position kept)', () => {
    const { views, changed } = mergeRecoveredViews([staged], [
      { ...staged, id: 'att-9', payload: '/data/uploads/9f8e.png' },
    ]);
    expect(changed).toBe(true);
    expect(views).toHaveLength(1);
    expect(views?.[0]?.id).toBe('att-1');
    expect(views?.[0]?.payload).toBe('/data/uploads/9f8e.png');
  });

  it('adopts the backend caption and keeps the view when nothing differs', () => {
    const backend = { ...staged, id: 'att-9', payload: '/data/uploads/9f8e.png', caption: 'ride trace' };
    const once = mergeRecoveredViews([staged], [backend]);
    expect(once.views?.[0]?.caption).toBe('ride trace');
    // Idempotent: the re-delivered entry matches the refreshed view and
    // changes nothing (the existing array comes back untouched).
    const again = mergeRecoveredViews(once.views, [backend]);
    expect(again.changed).toBe(false);
    expect(again.views).toBe(once.views);
  });

  it('appends unmatched entries and dedupes them on a re-run', () => {
    const fresh = { ...staged, id: 'att-2', filename: 'clip.mp4', mimeType: 'video/mp4', payload: '/data/media/clip.mp4' };
    const first = mergeRecoveredViews([staged], [fresh]);
    expect(first.views).toHaveLength(2);
    const second = mergeRecoveredViews(first.views, [fresh]);
    expect(second.views).toHaveLength(2);
    expect(second.changed).toBe(false);
  });

  it('claims one existing view per incoming view (the same file sent twice)', () => {
    const firstSend: AttachmentView = { ...staged, id: 'att-1', payload: '/uploads/one.png' };
    const secondSend: AttachmentView = { ...staged, id: 'att-2', payload: '/uploads/two.png' };
    const { views } = mergeRecoveredViews([firstSend, secondSend], [
      { ...staged, id: 'x', payload: '/data/uploads/aaa.png' },
      { ...staged, id: 'y', payload: '/data/uploads/bbb.png' },
    ]);
    expect(views?.map((v) => v.payload)).toEqual(['/data/uploads/aaa.png', '/data/uploads/bbb.png']);
    expect(views?.map((v) => v.id)).toEqual(['att-1', 'att-2']);
  });

  it('leaves the existing set untouched when the incoming list is empty', () => {
    expect(mergeRecoveredViews([staged], [])).toEqual({ views: [staged], changed: false });
    expect(mergeRecoveredViews(undefined, [])).toEqual({ views: undefined, changed: false });
  });
});

describe('snapshot round trip', () => {
  it('strips a view down to the stored fields and rehydrates it', () => {
    const view = attachmentViewFromWire(
      wire({ caption: 'a descent trace', kind: 'video', mimeType: 'video/quicktime', filename: 'clip.mov', size: 2048 }),
    );
    const stored: StoredAttachment = toStoredAttachment(view);
    expect(stored).toEqual({
      kind: 'video',
      mimeType: 'video/quicktime',
      filename: 'clip.mov',
      size: 2048,
      source: 'file',
      payload: '/data/media/photo.png',
      caption: 'a descent trace',
    });
    const rehydrated = attachmentViewFromStored(stored);
    expect(rehydrated.kind).toBe('video');
    expect(rehydrated.payload).toBe(view.payload);
    expect(rehydrated.id).not.toBe(view.id);
  });
});

describe('lightbox deep link parsing', () => {
  it('parses the mockup shapes', () => {
    expect(parseLightboxDeepLink('#/chat')).toBeNull();
    expect(parseLightboxDeepLink('#thread=t6&lightbox=image')).toBe('image');
    expect(parseLightboxDeepLink('#thread=t6&lightbox=video')).toBe('video');
    expect(parseLightboxThread('#thread=t6&lightbox=image')).toBe('t6');
    expect(parseLightboxThread('#lightbox=video')).toBeNull();
  });
});
