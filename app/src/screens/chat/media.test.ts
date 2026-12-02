import { describe, expect, it } from 'vitest';

import type { AttachmentWire, StoredAttachment } from '../../transport/types';
import {
  attachmentViewFromStored,
  attachmentViewFromWire,
  dropDescribeCopyTwins,
  mergeAttachmentViews,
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
    expect(pairing.get('m1')?.map((v) => v.filename)).toEqual(['upload.png']);
    expect(pairing.get('m2')?.[0]?.kind).toBe('video');
    expect(pairing.get('m3')?.[0]?.filename).toBe('second.pdf');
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
    expect(pairing.get('m1')?.map((v) => v.filename)).toEqual(['first.png', 'orphan.png']);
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
    expect(pairing.get('m1')).toHaveLength(1);
    expect(pairing.get('m2')).toHaveLength(1);
  });

  it('skips entries when the snapshot has no message of the entry role', () => {
    const pairing = pairHistoryAttachments([{ id: 'a', role: 'assistant' }], [
      wire({ messageId: 1, role: 'user' }),
    ]);
    expect(pairing.size).toBe(0);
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
