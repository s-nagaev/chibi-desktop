import { describe, expect, it } from 'vitest';

import {
  ATTACHMENT_CAPS_BYTES,
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_REFERENCE_IMAGE_BYTES,
  basename,
  blobToBase64,
  buildRequestAttachments,
  canAddDescribeCopy,
  capErrorFor,
  formatBytes,
  guessMimeTypeFromName,
  kindFromMimeType,
  needsDescribeCopy,
  planPicks,
  progressLabel,
  renderDescribeCopy,
  uploadPercent,
  wireEntryCount,
} from './attachments';
import type { ComposerAttachment, DescribeCopyImage, DescribeCopySurface } from './attachments';

function chip(overrides: Partial<ComposerAttachment> = {}): ComposerAttachment {
  return {
    id: 'chip-1',
    sourcePath: '/Users/dev/picks/photo.png',
    filename: 'photo.png',
    kind: 'image',
    mimeType: 'image/png',
    state: 'ready',
    staged: { path: '/data/uploads/-10000000000000000/42/photo-abc.png', size: 1024 },
    ...overrides,
  };
}

describe('mime and kind classification', () => {
  it('guesses the mime type from common extensions and falls back to octet-stream', () => {
    expect(guessMimeTypeFromName('screenshot.png')).toBe('image/png');
    expect(guessMimeTypeFromName('voice-note.m4a')).toBe('audio/x-m4a');
    expect(guessMimeTypeFromName('clip.MOV')).toBe('video/quicktime');
    expect(guessMimeTypeFromName('archive.zip')).toBe('application/octet-stream');
    expect(guessMimeTypeFromName('no-extension')).toBe('application/octet-stream');
    expect(guessMimeTypeFromName('trailing.')).toBe('application/octet-stream');
  });

  it('derives the attachment kind from the mime type like the backend', () => {
    expect(kindFromMimeType('image/png')).toBe('image');
    expect(kindFromMimeType('image/jpeg; charset=binary')).toBe('image');
    expect(kindFromMimeType('audio/mpeg')).toBe('audio');
    expect(kindFromMimeType('video/quicktime')).toBe('video');
    expect(kindFromMimeType('application/pdf')).toBe('file');
    expect(kindFromMimeType('image/x-unknown')).toBe('file');
  });
});

describe('size caps', () => {
  it('accepts sizes at the cap and rejects above it with a human message', () => {
    expect(capErrorFor('image', ATTACHMENT_CAPS_BYTES.image)).toBeNull();
    const message = capErrorFor('image', ATTACHMENT_CAPS_BYTES.image + 1);
    expect(message).toContain('exceeds the 20.0 MB image limit');
    expect(capErrorFor('audio', ATTACHMENT_CAPS_BYTES.audio + 1)).toContain('25.0 MB audio');
    expect(capErrorFor('video', ATTACHMENT_CAPS_BYTES.video + 1)).toContain('200.0 MB video');
    expect(capErrorFor('file', ATTACHMENT_CAPS_BYTES.file + 1)).toContain('50.0 MB file');
  });

  it('formats chip sizes the mockup way', () => {
    expect(formatBytes(340 * 1024)).toBe('340 KB');
    expect(formatBytes(3.1 * 1024 * 1024)).toBe('3.1 MB');
    expect(formatBytes(512)).toBe('512 B');
  });
});

describe('pick planning', () => {
  it('deduplicates paths already staged for this draft', () => {
    const existing = [{ sourcePath: '/picks/a.png' }];
    const plan = planPicks(['/picks/a.png', '/picks/b.png'], existing);
    expect(plan.accepted).toEqual(['/picks/b.png']);
    expect(plan.rejected).toEqual([{ path: '/picks/a.png', reason: 'already attached' }]);
  });

  it('enforces the per-message cap of 20 attachments', () => {
    const existing = Array.from({ length: MAX_ATTACHMENTS_PER_MESSAGE }, (_, i) => ({
      sourcePath: `/picks/${i}.png`,
    }));
    const plan = planPicks(['/picks/new.png'], existing);
    expect(plan.accepted).toEqual([]);
    expect(plan.rejected[0].reason).toContain('at most 20 attachments');
  });

  it('accepts up to the remaining headroom in one batch', () => {
    const existing = Array.from({ length: 18 }, (_, i) => ({ sourcePath: `/picks/${i}.png` }));
    const plan = planPicks(['/picks/a.png', '/picks/b.png', '/picks/c.png'], existing);
    expect(plan.accepted).toEqual(['/picks/a.png', '/picks/b.png']);
    expect(plan.rejected).toEqual([
      { path: '/picks/c.png', reason: 'at most 20 attachments per message' },
    ]);
  });
});

describe('describe-copy decision', () => {
  it('asks for a copy only for vision-eligible oversized images', () => {
    expect(needsDescribeCopy('image/png', MAX_REFERENCE_IMAGE_BYTES + 1)).toBe(true);
    expect(needsDescribeCopy('image/jpeg', MAX_REFERENCE_IMAGE_BYTES + 1)).toBe(true);
    expect(needsDescribeCopy('image/webp', MAX_REFERENCE_IMAGE_BYTES + 1)).toBe(true);
    expect(needsDescribeCopy('image/png', MAX_REFERENCE_IMAGE_BYTES)).toBe(false);
    expect(needsDescribeCopy('image/gif', MAX_REFERENCE_IMAGE_BYTES + 1)).toBe(false);
    expect(needsDescribeCopy('application/pdf', MAX_REFERENCE_IMAGE_BYTES + 1)).toBe(false);
    expect(needsDescribeCopy(undefined, MAX_REFERENCE_IMAGE_BYTES + 1)).toBe(false);
  });
});

describe('request metadata', () => {
  it('builds one spec per ready chip and null for an empty draft', () => {
    expect(buildRequestAttachments([])).toBeNull();
    expect(buildRequestAttachments([chip({ state: 'copying' })])).toBeNull();

    const specs = buildRequestAttachments([chip()]);
    expect(specs).toEqual([
      {
        path: '/data/uploads/-10000000000000000/42/photo-abc.png',
        filename: 'photo.png',
        mimeType: 'image/png',
        size: 1024,
      },
    ]);
  });

  it('skips error chips and deduplicates a re-registered staged path', () => {
    const duplicate = chip({
      id: 'chip-2',
      staged: { path: '/data/uploads/-10000000000000000/42/photo-abc.png', size: 1024 },
    });
    const error = chip({ id: 'chip-3', state: 'error', error: 'exceeds the 20.0 MB image limit' });
    const specs = buildRequestAttachments([chip(), duplicate, error]);
    expect(specs).toHaveLength(1);
  });

  it('appends the flagged describe-copy entry of an oversized image', () => {
    const oversized = chip({
      filename: 'photo.png',
      staged: { path: '/data/uploads/-10000000000000000/42/photo-big.png', size: 15_728_640 },
      describeCopy: { path: '/data/uploads/-10000000000000000/42/photo-x.jpeg', size: 4_000_000 },
    });
    const specs = buildRequestAttachments([oversized]);
    expect(specs).toEqual([
      {
        path: '/data/uploads/-10000000000000000/42/photo-big.png',
        filename: 'photo.png',
        mimeType: 'image/png',
        size: 15_728_640,
      },
      {
        path: '/data/uploads/-10000000000000000/42/photo-x.jpeg',
        filename: 'photo.png',
        mimeType: 'image/jpeg',
        size: 4_000_000,
        describeCopy: true,
      },
    ]);
  });
});

describe('describe-copy rendering (mocked canvas)', () => {
  class FakeSurface implements DescribeCopySurface {
    constructor(
      private readonly size: number,
      readonly width: number,
      readonly height: number,
    ) {}
    drawImage(_source: DescribeCopyImage, _width: number, _height: number): void {}
    async toBlob(_quality: number): Promise<Blob> {
      return new Blob([new Uint8Array(this.size)], { type: 'image/jpeg' });
    }
  }

  it('returns the first rung that fits the cap', async () => {
    const image: DescribeCopyImage = { width: 4000, height: 3000 };
    const sizes = [1_000, 500];
    const blob = await renderDescribeCopy(image, MAX_REFERENCE_IMAGE_BYTES, (width, height) => {
      const size = sizes.shift() ?? 100;
      return new FakeSurface(size, width, height);
    });
    expect(blob).not.toBeNull();
    expect(blob?.size).toBe(1_000);
  });

  it('walks the quality-then-dimension ladder and returns the first fitting rung', async () => {
    const image: DescribeCopyImage = { width: 1000, height: 800 };
    const created: { width: number; height: number }[] = [];
    // First four rungs overshoot, the half-size rung fits.
    const sizes = [20_000_000, 15_000_000, 12_000_000, 8_000_000];
    const blob = await renderDescribeCopy(image, MAX_REFERENCE_IMAGE_BYTES, (width, height) => {
      created.push({ width, height });
      const size = sizes.shift() ?? 100;
      return new FakeSurface(size, width, height);
    });
    expect(blob?.size).toBe(8_000_000);
    // The first two rungs keep the full dimensions (quality-only), the third
    // downscales to 3/4 and the fitting fourth to 1/2.
    expect(created[0].width).toBe(1000);
    expect(created[1].width).toBe(1000);
    expect(created[2].width).toBe(750);
    expect(created[2].height).toBe(600);
    expect(created[3].width).toBe(500);
    expect(created[3].height).toBe(400);
  });

  it('gives up (null) when even the smallest rung exceeds the cap', async () => {
    const blob = await renderDescribeCopy(
      { width: 900, height: 900 },
      MAX_REFERENCE_IMAGE_BYTES,
      (width, height) => new FakeSurface(50_000_000, width, height),
    );
    expect(blob).toBeNull();
  });

  it('keeps at least a one-pixel canvas at extreme downscale', async () => {
    let smallest = { width: Number.MAX_SAFE_INTEGER, height: Number.MAX_SAFE_INTEGER };
    await renderDescribeCopy({ width: 10, height: 10 }, MAX_REFERENCE_IMAGE_BYTES, (width, height) => {
      if (width < smallest.width) smallest = { width, height };
      return new FakeSurface(50_000_000, width, height);
    });
    expect(smallest.width).toBeGreaterThanOrEqual(1);
    expect(smallest.height).toBeGreaterThanOrEqual(1);
  });
});

describe('base64 payload', () => {
  it('encodes bytes the way the shell decodes them', async () => {
    const payload = await blobToBase64(new Blob([new Uint8Array([104, 105])]));
    expect(payload).toBe(btoa('hi'));
  });
});

describe('basename', () => {
  it('strips posix and windows directories', () => {
    expect(basename('/Users/dev/picks/photo.png')).toBe('photo.png');
    expect(basename('C:\\Users\\dev\\photo.png')).toBe('photo.png');
    expect(basename('photo.png')).toBe('photo.png');
  });
});

describe('wire-entry budget', () => {
  const staged = { path: '/data/uploads/-10000000000000000/42/photo.png', size: 1024 };
  const copy = { path: '/data/uploads/-10000000000000000/42/photo-x.jpeg', size: 512 };

  it('counts every live chip plus saved describe copies (error chips excluded)', () => {
    expect(wireEntryCount([])).toBe(0);
    // Only an error chip contributes nothing: it never reaches the wire
    // unless retried (the retry is budget-guarded separately).
    expect(wireEntryCount([chip({ state: 'error' })])).toBe(0);
    // A copying chip already holds its wire slot from the moment it starts.
    expect(wireEntryCount([chip({ state: 'copying' })])).toBe(1);
    expect(wireEntryCount([chip({ state: 'copying' }), chip()])).toBe(2);
    expect(wireEntryCount([chip({ describeCopy: copy })])).toBe(2);
    expect(wireEntryCount([chip({ describeCopy: copy }), chip({ state: 'copying' })])).toBe(3);
  });


  it('admits a describe copy only while the wire list stays within the cap', () => {
    expect(canAddDescribeCopy(MAX_ATTACHMENTS_PER_MESSAGE - 1, 0)).toBe(true);
    expect(canAddDescribeCopy(MAX_ATTACHMENTS_PER_MESSAGE, 0)).toBe(false);
    // Saves already in flight hold their slot before the entry exists.
    expect(canAddDescribeCopy(MAX_ATTACHMENTS_PER_MESSAGE - 2, 1)).toBe(true);
    expect(canAddDescribeCopy(MAX_ATTACHMENTS_PER_MESSAGE - 2, 2)).toBe(false);
  });

  it('refuses picks when admitted describe copies leave no wire headroom', () => {
    const existing = Array.from({ length: 10 }, (_, i) => ({
      sourcePath: `/picks/a-${i}.png`,
    }));
    // 10 chips + 10 admitted describe copies = 20 wire entries: the second
    // batch holds no slot, so the whole pick is rejected up front.
    const plan = planPicks(
      Array.from({ length: 10 }, (_, i) => `/picks/b-${i}.png`),
      existing,
      0,
    );
    expect(plan.accepted).toEqual([]);
    expect(plan.rejected).toHaveLength(10);
    expect(plan.rejected[0].reason).toContain('at most 20 attachments');
  });

  it('throws instead of silently trimming an over-budget wire list', () => {
    const oversized = chip({
      staged: { path: '/data/uploads/-10000000000000000/42/photo-big.png', size: 15_728_640 },
      describeCopy: copy,
    });
    const many = Array.from({ length: 19 }, (_, i) =>
      chip({
        id: `chip-${i}`,
        staged: { path: `/data/uploads/-10000000000000000/42/file-${i}.bin`, size: staged.size },
      }),
    );
    // The budget makes this unreachable; if it ever happens, the composer
    // surfaces the error instead of shipping a shorter list than the chips
    // on screen.
    expect(() => buildRequestAttachments([...many, oversized])).toThrow(
      /per-message wire budget/,
    );
  });
});

describe('copying progress', () => {
  it('reports the integer percent (0 without any report yet)', () => {
    expect(uploadPercent(undefined)).toBe(0);
    expect(uploadPercent({ copied: 0, total: 0 })).toBe(0);
    expect(uploadPercent({ copied: 1, total: 3 })).toBe(33);
    expect(uploadPercent({ copied: 5, total: 5 })).toBe(100);
    expect(uploadPercent({ copied: 9, total: 5 })).toBe(100);
  });

  it('formats the mockup line when the units match', () => {
    expect(progressLabel({ copied: 3.1 * 1024 * 1024, total: 5 * 1024 * 1024 })).toBe(
      '62% · 3.1 of 5.0 MB',
    );
  });

  it('keeps per-side units when they differ', () => {
    expect(progressLabel({ copied: 940 * 1024, total: 2 * 1024 * 1024 })).toBe(
      '45% · 940 KB of 2.0 MB',
    );
  });
});
