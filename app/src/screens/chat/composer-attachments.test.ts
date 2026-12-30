import { flushSync, mount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import Composer from './Composer.svelte';
import { ChatState } from './state.svelte';
import { transport } from '../../transport';
import type { MockTransport } from '../../transport/mock';
import type { StagedUpload } from '../../transport/types';

// Composer-level upload tests: the mock transport scripts the three staging
// commands; every chip state of the approved mockup (ready / copying / error)
// is asserted on the DOM.
const mock = () => transport as MockTransport;

const STAGED_PATH = '/Users/dev/chibi-bot/data/uploads/-10000000000000000/42/photo-abc123.png';
const COPY_PATH = '/Users/dev/chibi-bot/data/uploads/-10000000000000000/42/photo-def456.jpeg';

function target(): HTMLElement {
  document.body.innerHTML = '';
  const div = document.createElement('div');
  document.body.appendChild(div);
  return div;
}

function chips(): HTMLElement[] {
  return [...document.body.querySelectorAll('[data-testid="att-chip"]')] as HTMLElement[];
}

function chipState(index: number): string {
  return chips()[index]?.getAttribute('data-state') ?? '';
}

/** Drain the async staging chain: repeated macrotask ticks + sync flushes. */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
    flushSync();
  }
}

/** jsdom lacks the canvas stack: stub the seams the describe-copy render uses. */
function stubCanvasSeams(): void {
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, blob: async () => new Blob([new Uint8Array(4)]) })));
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn(async () => ({ width: 6000, height: 4000, close: () => {} })),
  );
  class FakeOffscreenCanvas {
    constructor(
      public width: number,
      public height: number,
    ) {}
    getContext(): { drawImage: () => void } | null {
      return { drawImage: () => {} };
    }
    async convertToBlob(): Promise<Blob> {
      return new Blob([new Uint8Array(1024)], { type: 'image/jpeg' });
    }
  }
  vi.stubGlobal('OffscreenCanvas', FakeOffscreenCanvas);
}

/** The staged path the stage_upload script answers for a picked path. */
function stagedFor(pick: string): string {
  return `/Users/dev/chibi-bot/data/uploads/-10000000000000000/42/${pick.split('/').pop()}-abc.png`;
}

function describeCopyScripts(): ReturnType<MockTransport['respond']> {
  return mock()
    .respondWith('stage_upload', (args) => ({
      path: stagedFor((args as { sourcePath: string }).sourcePath),
      size: 15 * 1024 * 1024,
    }))
    .respondWith(
      'attachment_asset_uri',
      (args) => `asset://localhost/${encodeURIComponent(String(args))}`,
    )
    .respondWith('save_describe_copy', (args) => ({
      path: `/Users/dev/chibi-bot/data/uploads/-10000000000000000/42/copy-${(args as { filename: string }).filename}.jpeg`,
      size: 1024,
    }));
}

async function mountComposer(media: boolean): Promise<ChatState> {
  const chat = new ChatState(transport);
  chat.mediaEnabled = media;
  mount(Composer, { target: target(), props: { chat, models: [], advertised: [] } });
  return chat;
}

const SEED_SETTINGS = {
  theme: 'claude',
  fontSize: 14,
  fontFamily: 'system',
  backendBin: null,
  ttsEnabled: true,
  ttsRate: 1,
  ttsVoice: '',
  sttLanguage: 'auto',
  sttModel: 'base',
  window: { width: 1280, height: 800, maximized: false },
};

beforeEach(() => {
  mock().reset();
  mock().invocations.length = 0;
  mock().autoPump = true;
  mock()
    .respond('get_connection_state', { state: 'connected', mock: true })
    .respond('get_ready_info', { protocolVersion: 1, commands: [], models: false, media: true })
    .respond('get_app_settings', SEED_SETTINGS)
    .respond('thread_save', {
      id: 't',
      title: 'New chat',
      createdAt: 1,
      updatedAt: 1,
      messageCount: 0,
    })
    .respond('thread_list', [])
    .respond('send_request', { requestId: 'r1' });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('upload affordance gating', () => {
  it('hides the attach button when the backend lacks the media capability', async () => {
    await mountComposer(false);
    flushSync();
    expect(document.body.querySelector('[data-testid="attach-btn"]')).toBeNull();
  });

  it('shows the attach button on a media-capable backend', async () => {
    await mountComposer(true);
    flushSync();
    expect(document.body.querySelector('[data-testid="attach-btn"]')).not.toBeNull();
  });
});

describe('staging pipeline', () => {
  it('stages a picked image into a ready chip with thumbnail and size', async () => {
    mock()
      .respond('pick_upload_files', ['/Users/dev/picks/screenshot.png'])
      .respond('stage_upload', { path: STAGED_PATH, size: 340 * 1024 })
      .respond('attachment_asset_uri', 'asset://localhost/encoded');
    await mountComposer(true);
    flushSync();

    (document.body.querySelector('[data-testid="attach-btn"]') as HTMLButtonElement).click();
    await settle();

    const chip = chips()[0];
    expect(chip).toBeDefined();
    expect(chipState(0)).toBe('ready');
    expect(chip.textContent).toContain('screenshot.png');
    expect(chip.textContent).toContain('340 KB');
    const thumb = chip.querySelector('img.att-thumb') as HTMLImageElement;
    expect(thumb?.src).toContain('asset://localhost/encoded');
    // The staged copy was asked for exactly once, with the minted thread id.
    const stage = mock().invocations.find((i) => i.cmd === 'stage_upload');
    expect(stage?.args).toEqual({ sourcePath: '/Users/dev/picks/screenshot.png', threadId: expect.any(String) });
  });

  it('marks an over-cap file as an error chip and discards the staged copy', async () => {
    mock()
      .respond('pick_upload_files', ['/Users/dev/picks/movie.mov'])
      .respond('stage_upload', { path: COPY_PATH, size: 201 * 1024 * 1024 })
      .respond('discard_upload', undefined);
    await mountComposer(true);
    flushSync();

    (document.body.querySelector('[data-testid="attach-btn"]') as HTMLButtonElement).click();
    await settle();

    expect(chipState(0)).toBe('error');
    expect(chips()[0].textContent).toContain('exceeds the 200.0 MB video limit');
    const discard = mock().invocations.find((i) => i.cmd === 'discard_upload');
    expect(discard?.args).toEqual({ path: COPY_PATH });
  });

  it('removes a ready chip and discards its staged copy', async () => {
    mock()
      .respond('pick_upload_files', ['/Users/dev/picks/report.pdf'])
      .respond('stage_upload', { path: STAGED_PATH, size: 1024 })
      .respond('discard_upload', undefined);
    await mountComposer(true);
    flushSync();

    (document.body.querySelector('[data-testid="attach-btn"]') as HTMLButtonElement).click();
    await settle();
    expect(chipState(0)).toBe('ready');

    (chips()[0].querySelector('[data-testid="att-remove"]') as HTMLButtonElement).click();
    await settle();

    expect(chips()).toHaveLength(0);
    expect(mock().invocations.some((i) => i.cmd === 'discard_upload')).toBe(true);
  });

  it('discards the describe copy together with the staged file when a chip is removed', async () => {
    stubCanvasSeams();
    mock()
      .respond('pick_upload_files', ['/Users/dev/picks/huge.png'])
      .respond('stage_upload', { path: STAGED_PATH, size: 15 * 1024 * 1024 })
      .respond('attachment_asset_uri', 'asset://localhost/encoded')
      .respond('save_describe_copy', { path: COPY_PATH, size: 1024 })
      .respond('discard_upload', undefined);
    await mountComposer(true);
    flushSync();

    (document.body.querySelector('[data-testid="attach-btn"]') as HTMLButtonElement).click();
    await settle();
    expect(chipState(0)).toBe('ready');
    expect(chips()[0].textContent).toContain('vision copy');

    (chips()[0].querySelector('[data-testid="att-remove"]') as HTMLButtonElement).click();
    await settle();

    expect(chips()).toHaveLength(0);
    const discarded = mock()
      .invocations.filter((i) => i.cmd === 'discard_upload')
      .map((i) => (i.args as { path: string }).path);
    expect(discarded).toContain(STAGED_PATH);
    expect(discarded).toContain(COPY_PATH);
  });

  it('deduplicates a second pick of the same file', async () => {
    mock()
      .respond('pick_upload_files', ['/Users/dev/picks/photo.png'])
      .respond('stage_upload', { path: STAGED_PATH, size: 1024 });
    await mountComposer(true);
    flushSync();

    const attach = document.body.querySelector('[data-testid="attach-btn"]') as HTMLButtonElement;
    attach.click();
    await settle();
    attach.click();
    await settle();

    expect(chips()).toHaveLength(1);
    expect(mock().invocations.filter((i) => i.cmd === 'stage_upload')).toHaveLength(1);
  });
});

describe('sending attachments', () => {
  it('sends Request.attachments with the staged upload and clears the draft', async () => {
    mock()
      .respond('pick_upload_files', ['/Users/dev/picks/screenshot.png'])
      .respond('stage_upload', { path: STAGED_PATH, size: 340 * 1024 })
      .respond('attachment_asset_uri', 'asset://localhost/encoded');
    const chat = await mountComposer(true);
    flushSync();

    (document.body.querySelector('[data-testid="attach-btn"]') as HTMLButtonElement).click();
    await settle();

    const input = document.body.querySelector('[data-testid="composer-input"]') as HTMLTextAreaElement;
    input.value = 'look at this';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    (document.body.querySelector('[data-testid="send-btn"]') as HTMLButtonElement).click();
    await settle();

    const send = mock().invocations.find((i) => i.cmd === 'send_request');
    expect(send?.args).toMatchObject({
      prompt: 'look at this',
      threadId: chat.threadId,
      attachments: [
        {
          path: STAGED_PATH,
          filename: 'screenshot.png',
          mimeType: 'image/png',
          size: 340 * 1024,
        },
      ],
    });
    expect(chips()).toHaveLength(0);
    expect(chat.messages[0]?.content).toBe('look at this');
  });

  it('sends an attachment-only turn with an empty prompt', async () => {
    mock()
      .respond('pick_upload_files', ['/Users/dev/picks/screenshot.png'])
      .respond('stage_upload', { path: STAGED_PATH, size: 340 * 1024 })
      .respond('attachment_asset_uri', 'asset://localhost/encoded');
    await mountComposer(true);
    flushSync();

    (document.body.querySelector('[data-testid="attach-btn"]') as HTMLButtonElement).click();
    await settle();
    expect(
      (document.body.querySelector('[data-testid="send-btn"]') as HTMLButtonElement).disabled,
    ).toBe(false);

    (document.body.querySelector('[data-testid="send-btn"]') as HTMLButtonElement).click();
    await settle();

    const send = mock().invocations.find((i) => i.cmd === 'send_request');
    expect(send?.args).toMatchObject({ prompt: '', attachments: [expect.objectContaining({ path: STAGED_PATH })] });
  });

  it('keeps the draft when the submit fails so the send can be retried', async () => {
    mock()
      .respond('pick_upload_files', ['/Users/dev/picks/screenshot.png'])
      .respond('stage_upload', { path: STAGED_PATH, size: 340 * 1024 })
      .respond('attachment_asset_uri', 'asset://localhost/encoded')
      .respond('send_request', new Error('not_connected'));
    await mountComposer(true);
    flushSync();

    (document.body.querySelector('[data-testid="attach-btn"]') as HTMLButtonElement).click();
    await settle();
    const input = document.body.querySelector('[data-testid="composer-input"]') as HTMLTextAreaElement;
    input.value = 'look at this';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    (document.body.querySelector('[data-testid="send-btn"]') as HTMLButtonElement).click();
    await settle();

    expect(chips()).toHaveLength(1);
  });

  it('disables send while a copy is still in flight', async () => {
    let releaseStage: (value: unknown) => void = () => {};
    mock()
      .respond('pick_upload_files', ['/Users/dev/picks/screenshot.png'])
      .respondWith('stage_upload', () => {
        // The deferred copy: the answer never resolves until the test releases.
        return new Promise((resolve) => (releaseStage = resolve)) as unknown as StagedUpload;
      });
    await mountComposer(true);
    flushSync();

    (document.body.querySelector('[data-testid="attach-btn"]') as HTMLButtonElement).click();
    await settle();

    expect(chipState(0)).toBe('copying');
    expect(
      (document.body.querySelector('[data-testid="send-btn"]') as HTMLButtonElement).disabled,
    ).toBe(true);

    releaseStage({ path: STAGED_PATH, size: 1024 });
    await settle();
    expect(
      (document.body.querySelector('[data-testid="send-btn"]') as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  it('shows the determinate copying percent from the upload://progress events', async () => {
    let releaseStage: (value: unknown) => void = () => {};
    const PICKED = '/Users/dev/picks/screenshot.png';
    mock()
      .respond('pick_upload_files', [PICKED])
      .respondWith('stage_upload', () => {
        return new Promise((resolve) => (releaseStage = resolve)) as unknown as StagedUpload;
      });
    await mountComposer(true);
    flushSync();

    (document.body.querySelector('[data-testid="attach-btn"]') as HTMLButtonElement).click();
    await settle();
    expect(chipState(0)).toBe('copying');
    // No report yet: the honest indeterminate state.
    expect(document.body.querySelector('[data-testid="att-progress"]')).toBeNull();
    expect(chips()[0].textContent).toContain('Copying…');

    // The command streams the copy and emits the percent steps.
    mock().emit('upload://progress', { sourcePath: PICKED, copied: 1024 * 1024, total: 2 * 1024 * 1024 });
    flushSync();
    const progress = document.body.querySelector('[data-testid="att-progress"]');
    expect(progress?.textContent).toContain('50% · 1.0 of 2.0 MB');
    const bar = chips()[0].querySelector('.att-bar.determinate i') as HTMLElement;
    expect(bar?.style.width).toBe('50%');

    mock().emit('upload://progress', { sourcePath: PICKED, copied: 2 * 1024 * 1024, total: 2 * 1024 * 1024 });
    flushSync();
    expect(document.body.querySelector('[data-testid="att-progress"]')?.textContent).toContain(
      '100% · 2.0 of 2.0 MB',
    );

    releaseStage({ path: STAGED_PATH, size: 2 * 1024 * 1024 });
    await settle();
    expect(chipState(0)).toBe('ready');
    // The staged chip never keeps the copying progress line.
    expect(document.body.querySelector('[data-testid="att-progress"]')).toBeNull();
  });

  it('keeps the wire-entry cap: 11 oversized images send 20 entries, not 22', async () => {
    // jsdom lacks the canvas stack: stub the seams the describe-copy render
    // uses (same trio as the describe-copy flow test above).
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, blob: async () => new Blob([new Uint8Array(4)]) })));
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async () => ({ width: 6000, height: 4000, close: () => {} })),
    );
    class FakeOffscreenCanvas {
      constructor(
        public width: number,
        public height: number,
      ) {}
      getContext(): { drawImage: () => void } | null {
        return { drawImage: () => {} };
      }
      async convertToBlob(): Promise<Blob> {
        return new Blob([new Uint8Array(1024)], { type: 'image/jpeg' });
      }
    }
    vi.stubGlobal('OffscreenCanvas', FakeOffscreenCanvas);

    const picks = Array.from({ length: 11 }, (_, i) => `/Users/dev/picks/big-${i}.png`);
    const stagedFor = (pick: string) =>
      `/Users/dev/chibi-bot/data/uploads/-10000000000000000/42/${pick.split('/').pop()}-abc.png`;
    mock()
      .respond('pick_upload_files', picks)
      .respondWith('stage_upload', (args) => ({
        path: stagedFor((args as { sourcePath: string }).sourcePath),
        size: 15 * 1024 * 1024,
      }))
      .respondWith('attachment_asset_uri', (args) => `asset://localhost/${encodeURIComponent(String(args))}`)
      .respondWith('save_describe_copy', (args) => ({
        path: `/Users/dev/chibi-bot/data/uploads/-10000000000000000/42/copy-${(args as { filename: string }).filename}.jpeg`,
        size: 1024,
      }));
    const chat = await mountComposer(true);
    flushSync();

    (document.body.querySelector('[data-testid="attach-btn"]') as HTMLButtonElement).click();
    await settle();

    // 11 oversized images would make 22 wire entries: the copy budget stops
    // the synthetic copies where the cap is reached exactly (11 originals +
    // 9 copies = 20 entries on the wire).
    expect(chips()).toHaveLength(11);
    const saves = mock().invocations.filter((i) => i.cmd === 'save_describe_copy');
    expect(saves).toHaveLength(9);

    const input = document.body.querySelector('[data-testid="composer-input"]') as HTMLTextAreaElement;
    input.value = 'big batch';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    (document.body.querySelector('[data-testid="send-btn"]') as HTMLButtonElement).click();
    await settle();

    const send = mock().invocations.find((i) => i.cmd === 'send_request');
    const attachments = (send?.args as { attachments: { describeCopy?: boolean }[] }).attachments;
    expect(attachments).toHaveLength(20);
    expect(attachments.filter((entry) => entry.describeCopy)).toHaveLength(9);
    expect(chat.messages[0]?.content).toBe('big batch');
  });

  it('refuses a second pick once describe copies filled the budget and never trims at send', async () => {
    // The reviewer's two-step repro: 10 oversized images, then 10 more. The
    // first batch admits 10 describe copies (20 wire entries), so the second
    // pick holds no slot and must be refused up front, visibly.
    stubCanvasSeams();
    const first = Array.from({ length: 10 }, (_, i) => `/Users/dev/picks/a-${i}.png`);
    const second = Array.from({ length: 10 }, (_, i) => `/Users/dev/picks/b-${i}.png`);
    describeCopyScripts().respond('pick_upload_files', first);
    const chat = await mountComposer(true);
    flushSync();

    const attach = document.body.querySelector('[data-testid="attach-btn"]') as HTMLButtonElement;
    attach.click();
    await settle();
    expect(chips()).toHaveLength(10);
    expect(mock().invocations.filter((i) => i.cmd === 'save_describe_copy')).toHaveLength(10);

    mock().respond('pick_upload_files', second);
    attach.click();
    await settle();

    expect(chips()).toHaveLength(10);
    expect(mock().invocations.filter((i) => i.cmd === 'save_describe_copy')).toHaveLength(10);
    expect(document.body.querySelector('[data-testid="composer-notice"]')?.textContent).toContain(
      '10 files not attached: at most 20 attachments per message',
    );

    // The send carries exactly what the chips show: no silent trim, no drops.
    const input = document.body.querySelector('[data-testid="composer-input"]') as HTMLTextAreaElement;
    input.value = 'two batches';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    (document.body.querySelector('[data-testid="send-btn"]') as HTMLButtonElement).click();
    await settle();

    const send = mock().invocations.find((i) => i.cmd === 'send_request');
    const attachments = (send?.args as { attachments: { path: string; describeCopy?: boolean }[] })
      .attachments;
    expect(attachments).toHaveLength(20);
    expect(attachments.filter((a) => a.describeCopy)).toHaveLength(10);
    const originals = attachments.filter((a) => !a.describeCopy).map((a) => a.path);
    expect(new Set(originals).size).toBe(10);
    expect(chat.messages[0]?.content).toBe('two batches');
  });

  it('keeps the budget across staggered staging: chips outrank copies and nothing drops', async () => {
    // The reviewer's staggered probe: one pick of 20 oversized images whose
    // staging copies resolve one at a time. Every live chip holds its wire
    // slot from the copying state, so the budget is already full and no
    // describe copy is admitted (chips take priority over copies).
    stubCanvasSeams();
    const picks = Array.from({ length: 20 }, (_, i) => `/Users/dev/picks/big-${i}.png`);
    const release = new Map<string, (value: unknown) => void>();
    describeCopyScripts()
      .respond('pick_upload_files', picks)
      .respondWith('stage_upload', (args) => {
        const sourcePath = (args as { sourcePath: string }).sourcePath;
        return new Promise((resolve) => {
          release.set(sourcePath, resolve);
        }) as unknown as StagedUpload;
      });
    await mountComposer(true);
    flushSync();

    (document.body.querySelector('[data-testid="attach-btn"]') as HTMLButtonElement).click();
    await settle();
    expect(chips()).toHaveLength(20);

    for (const pick of picks) {
      release.get(pick)!({ path: stagedFor(pick), size: 15 * 1024 * 1024 });
      await settle();
    }

    expect(mock().invocations.filter((i) => i.cmd === 'save_describe_copy')).toHaveLength(0);
    expect(chips()).toHaveLength(20);

    const input = document.body.querySelector('[data-testid="composer-input"]') as HTMLTextAreaElement;
    input.value = 'staggered';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    (document.body.querySelector('[data-testid="send-btn"]') as HTMLButtonElement).click();
    await settle();

    const send = mock().invocations.find((i) => i.cmd === 'send_request');
    const attachments = (send?.args as { attachments: { filename: string; describeCopy?: boolean }[] })
      .attachments;
    // The wire list matches the chips one to one: nothing dropped, nothing
    // silently trimmed.
    expect(attachments).toHaveLength(20);
    expect(attachments.every((a) => !a.describeCopy)).toBe(true);
    expect(attachments.map((a) => a.filename)).toEqual(
      picks.map((pick) => pick.split('/').pop()),
    );
    expect(chips()).toHaveLength(0);
  });
});

describe('describe-copy flow', () => {
  it('writes the flagged jpeg copy of an oversized image and sends both entries', async () => {
    // jsdom has neither fetch-for-asset nor the canvas stack: stub the three
    // seams the webview provides (fetch, createImageBitmap, OffscreenCanvas).
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, blob: async () => new Blob([new Uint8Array(4)]) })));
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async () => ({ width: 6000, height: 4000, close: () => {} })),
    );
    class FakeOffscreenCanvas {
      constructor(
        public width: number,
        public height: number,
      ) {}
      getContext(): { drawImage: () => void } | null {
        return { drawImage: () => {} };
      }
      async convertToBlob(): Promise<Blob> {
        return new Blob([new Uint8Array(1024)], { type: 'image/jpeg' });
      }
    }
    vi.stubGlobal('OffscreenCanvas', FakeOffscreenCanvas);

    mock()
      .respond('pick_upload_files', ['/Users/dev/picks/huge.png'])
      .respond('stage_upload', { path: STAGED_PATH, size: 15 * 1024 * 1024 })
      .respond('attachment_asset_uri', 'asset://localhost/encoded')
      .respond('save_describe_copy', { path: COPY_PATH, size: 1024 });
    await mountComposer(true);
    flushSync();

    (document.body.querySelector('[data-testid="attach-btn"]') as HTMLButtonElement).click();
    await settle();

    expect(chipState(0)).toBe('ready');
    expect(chips()[0].textContent).toContain('vision copy');
    expect(mock().invocations.some((i) => i.cmd === 'save_describe_copy')).toBe(true);

    const input = document.body.querySelector('[data-testid="composer-input"]') as HTMLTextAreaElement;
    input.value = 'what is in the picture?';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    (document.body.querySelector('[data-testid="send-btn"]') as HTMLButtonElement).click();
    await settle();

    const send = mock().invocations.find((i) => i.cmd === 'send_request');
    expect(send?.args).toMatchObject({
      attachments: [
        expect.objectContaining({ path: STAGED_PATH, mimeType: 'image/png' }),
        expect.objectContaining({ path: COPY_PATH, mimeType: 'image/jpeg', describeCopy: true }),
      ],
    });
  });

  it('discards the landing copy when its chip was removed while the save was in flight', async () => {
    stubCanvasSeams();
    // Block the save until the test removes the chip: the copy lands after
    // the chip is gone, and the composer must discard it instead of keeping
    // an orphaned file in the uploads dir.
    let releaseCopy: (value: StagedUpload) => void = () => {};
    const lateCopy = new Promise<StagedUpload>((resolve) => {
      releaseCopy = resolve;
    });
    mock()
      .respond('pick_upload_files', ['/Users/dev/picks/huge.png'])
      .respond('stage_upload', { path: STAGED_PATH, size: 15 * 1024 * 1024 })
      .respond('attachment_asset_uri', 'asset://localhost/encoded')
      .respondWith('save_describe_copy', () => lateCopy)
      .respond('discard_upload', undefined);
    await mountComposer(true);
    flushSync();

    (document.body.querySelector('[data-testid="attach-btn"]') as HTMLButtonElement).click();
    await settle();
    expect(chipState(0)).toBe('ready');
    // The save is in flight and blocked: no vision copy on the chip yet.
    expect(mock().invocations.some((i) => i.cmd === 'save_describe_copy')).toBe(true);
    expect(chips()[0].textContent).not.toContain('vision copy');

    (chips()[0].querySelector('[data-testid="att-remove"]') as HTMLButtonElement).click();
    await settle();
    expect(chips()).toHaveLength(0);

    releaseCopy({ path: COPY_PATH, size: 1024 });
    await settle();

    // The chip stays gone and both the staged file and the late copy are
    // discarded (no orphan remains in the uploads dir).
    expect(chips()).toHaveLength(0);
    const discarded = mock()
      .invocations.filter((i) => i.cmd === 'discard_upload')
      .map((i) => (i.args as { path: string }).path);
    expect(discarded).toContain(STAGED_PATH);
    expect(discarded).toContain(COPY_PATH);
  });
});
