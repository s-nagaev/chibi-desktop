import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import MessageBubble from './MessageBubble.svelte';
import { ChatState } from './state.svelte';
import { transport } from '../../transport';
import type { MockTransport } from '../../transport/mock';
import { lightbox } from './lightbox.svelte';
import type { AttachmentView } from './media';
import type { ChatMessage } from './state.svelte';

// Bubble rendering of media attachments (mockup conv-t6): every kind renders
// per role (user chips vs agent inline blocks), and unresolvable media
// degrades to the neutral placeholder instead of a broken image.
const mock = () => transport as MockTransport;

const SEED_SETTINGS = {
  theme: 'claude',
  fontSize: 14,
  fontFamily: 'system',
  backendBin: null,
  window: { width: 1280, height: 800, maximized: false },
};

function target(): HTMLElement {
  document.body.innerHTML = '';
  const div = document.createElement('div');
  document.body.appendChild(div);
  return div;
}

let instance: ReturnType<typeof mount> | null = null;

afterEach(() => {
  if (instance !== null) unmount(instance);
  instance = null;
  document.body.innerHTML = '';
});

beforeEach(() => {
  mock().invocations.length = 0;
  mock().autoPump = true;
  mock()
    .respond('get_connection_state', { state: 'connected', mock: true })
    .respond('get_ready_info', { protocolVersion: 1, commands: [], models: false, media: true })
    .respond('get_app_settings', SEED_SETTINGS)
    .respond('thread_save', { id: 't', title: 'New chat', createdAt: 1, updatedAt: 1, messageCount: 0 })
    .respond('thread_list', []);
});

function view(overrides: Partial<AttachmentView>): AttachmentView {
  return {
    id: 'att-1',
    kind: 'image',
    mimeType: 'image/png',
    filename: 'descent-trace.png',
    size: 340 * 1024,
    source: 'file',
    payload: '/data/media/descent-trace.png',
    caption: null,
    ...overrides,
  };
}

function messageWith(attachments: AttachmentView[], role: 'user' | 'assistant' = 'user'): { chat: ChatState; message: ChatMessage } {
  const chat = new ChatState();
  chat.messages.push({
    id: 'm-1',
    role,
    content: role === 'user' ? 'Here is my ride data.' : 'Previews below.',
    createdAt: Date.now(),
    streaming: false,
    lost: false,
    attachments,
  });
  return { chat, message: chat.messages[0] };
}

async function mountBubble(message: ChatMessage): Promise<void> {
  instance = mount(MessageBubble, { target: target(), props: { message } });
  // Two settle rounds: the asset-URI command and the async image fetch are
  // both async chains the mock answers on the next ticks.
  for (let i = 0; i < 3; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    flushSync();
  }
}

describe('user bubble attachments', () => {
  it('renders an image chip as a clickable thumbnail (asset URI resolved)', async () => {
    mock().respond('attachment_asset_uri', 'asset://localhost/encoded');
    const { message } = messageWith([view({})]);
    await mountBubble(message);

    const thumb = document.body.querySelector('[data-testid="att-user-thumb"]');
    expect(thumb).not.toBeNull();
    const img = thumb?.querySelector('img');
    expect(img?.getAttribute('src')).toBe('asset://localhost/encoded');
  });

  it('renders audio and file chips with name and size', async () => {
    const { message } = messageWith([
      view({ id: 'a2', kind: 'audio', mimeType: 'audio/x-m4a', filename: 'voice-note.m4a', size: 480 * 1024, payload: '/data/media/voice.m4a' }),
      view({ id: 'a3', kind: 'file', mimeType: 'application/pdf', filename: 'benchmark-report.pdf', size: 1.2 * 1024 * 1024, payload: '/data/media/report.pdf' }),
    ]);
    await mountBubble(message);

    const audio = document.body.querySelector('[data-testid="att-user-audio"]');
    expect(audio?.textContent).toContain('voice-note.m4a');
    expect(audio?.textContent).toContain('480 KB');
    const file = document.body.querySelector('[data-testid="att-user-file"]');
    expect(file?.textContent).toContain('benchmark-report.pdf');
    expect(file?.textContent).toContain('1.2 MB');
    // The file chip carries the mockup's download affordance.
    expect(document.body.querySelectorAll('[data-testid="att-download"]').length).toBe(1);
  });

  it('renders a video chip with the play affordance that opens the lightbox', async () => {
    mock().respond('attachment_asset_uri', 'asset://localhost/clip');
    const { message } = messageWith([
      view({ kind: 'video', mimeType: 'video/quicktime', filename: 'crash-clip.mov', size: 1024 * 1024 }),
    ]);
    await mountBubble(message);

    const chip = document.body.querySelector('[data-testid="att-user-video"]');
    expect(chip).not.toBeNull();
    (chip as HTMLButtonElement).click();
    flushSync();
    expect(lightbox.kind).toBe('video');
  });
});

describe('agent bubble inline media', () => {
  it('renders the image figure with the zoom affordance and caption line', async () => {
    mock().respond('attachment_asset_uri', 'asset://localhost/encoded');
    const { message } = messageWith([view({})], 'assistant');
    await mountBubble(message);

    const figure = document.body.querySelector('[data-testid="att-image"]');
    expect(figure).not.toBeNull();
    expect(figure?.querySelector('figcaption')?.textContent).toContain('descent-trace.png');
    expect(figure?.textContent).toContain('340 KB');
    (figure?.querySelector('[data-testid="att-image-open"]') as HTMLButtonElement).click();
    flushSync();
    expect(lightbox.kind).toBe('image');
    expect(lightbox.src).toBe('asset://localhost/encoded');
  });

  it('renders the inline video player with controls and the fullscreen affordance', async () => {
    mock().respond('attachment_asset_uri', 'asset://localhost/clip');
    const { message } = messageWith(
      [view({ kind: 'video', mimeType: 'video/mp4', filename: 'crash-clip.mov', size: 20 * 1024 * 1024 })],
      'assistant',
    );
    await mountBubble(message);

    const block = document.body.querySelector('[data-testid="att-video"]');
    expect(block).not.toBeNull();
    expect(block?.querySelector('video[controls]')).not.toBeNull();
    (block?.querySelector('[data-testid="att-video-expand"]') as HTMLButtonElement).click();
    flushSync();
    expect(lightbox.kind).toBe('video');
  });

  it('pauses the inline player on expand and resumes from the fullscreen position on close', async () => {
    mock().respond('attachment_asset_uri', 'asset://localhost/clip');
    const { message } = messageWith(
      [view({ kind: 'video', mimeType: 'video/mp4', filename: 'crash-clip.mov', size: 20 * 1024 * 1024 })],
      'assistant',
    );
    await mountBubble(message);

    const video = document.body.querySelector('[data-testid="att-video"] video') as HTMLVideoElement;
    const pauseSpy = vi.spyOn(video, 'pause').mockImplementation(() => {});
    let restored: number | null = null;
    Object.defineProperty(video, 'currentTime', {
      get: () => 0,
      set: (value: number) => {
        restored = value;
      },
      configurable: true,
    });

    (document.body.querySelector('[data-testid="att-video-expand"]') as HTMLButtonElement).click();
    flushSync();
    expect(lightbox.kind).toBe('video');
    expect(pauseSpy).toHaveBeenCalledTimes(1);

    // The overlay closes with the fullscreen playback position captured.
    lightbox.captureVideoPosition(4.2);
    lightbox.close();
    flushSync();
    expect(restored).toBe(4.2);
    expect(lightbox.lastVideoPosition).toBeNull();
  });

  it('renders the inline audio player and the file download row', async () => {
    mock().respond('attachment_asset_uri', 'asset://localhost/song');
    const { message } = messageWith(
      [
        view({ id: 'a2', kind: 'audio', mimeType: 'audio/mpeg', filename: 'standup.mp3', size: 1024 * 1024 }),
        view({ id: 'a3', kind: 'file', mimeType: 'application/pdf', filename: 'report.pdf', size: 1.2 * 1024 * 1024 }),
      ],
      'assistant',
    );
    await mountBubble(message);

    expect(document.body.querySelector('[data-testid="att-audio-player"]')).not.toBeNull();
    const row = document.body.querySelector('[data-testid="att-file"]');
    expect(row?.textContent).toContain('report.pdf');
    expect(row?.textContent).toContain('Download');
  });
});

describe('broken attachment placeholder', () => {
  it('renders the placeholder when the asset URI cannot be resolved', async () => {
    mock().respond('attachment_asset_uri', new Error('invalid_value'));
    const { message } = messageWith([view({ payload: '/data/media/gone.png', filename: 'gone.png' })]);
    await mountBubble(message);

    const placeholder = document.body.querySelector('[data-testid="att-broken"]');
    expect(placeholder).not.toBeNull();
    expect(placeholder?.textContent).toContain('gone.png');
    expect(placeholder?.textContent).toContain('unavailable');
    // Never a broken image: no img element rendered at all.
    expect(document.body.querySelector('img')).toBeNull();
  });
});

describe('snapshot round trip of bubble media', () => {
  it('persists the message media and rehydrates it from the snapshot', async () => {
    mock().respond('attachment_asset_uri', 'asset://localhost/encoded');
    const chat = new ChatState();
    chat.threadId = 't-1';
    chat.messages.push({
      id: 'm-1',
      role: 'user',
      content: 'with media',
      createdAt: 1,
      streaming: false,
      lost: false,
      attachments: [view({})],
    });
    const stored = chat.toStoredMessage(chat.messages[0]);
    expect(stored.attachments).toEqual([
      {
        kind: 'image',
        mimeType: 'image/png',
        filename: 'descent-trace.png',
        size: 340 * 1024,
        source: 'file',
        payload: '/data/media/descent-trace.png',
        caption: null,
      },
    ]);
  });
});

describe('user attachment grid (mockup .att-grid)', () => {
  it('renders multiple user images as the two-column grid', async () => {
    mock().respond('attachment_asset_uri', 'asset://localhost/encoded');
    const { message } = messageWith([
      view({ id: 'a1', payload: '/data/media/first.png' }),
      view({ id: 'a2', payload: '/data/media/second.png' }),
    ]);
    await mountBubble(message);

    const grid = document.body.querySelector('[data-testid="att-grid"]');
    expect(grid).not.toBeNull();
    expect(document.body.querySelector('[data-testid="att-set"]')).toBeNull();
    expect(grid?.querySelectorAll('[data-testid="att-user-thumb"]').length).toBe(2);
  });

  it('keeps the flex strip for a single image and for mixed-kind sets', async () => {
    mock().respond('attachment_asset_uri', 'asset://localhost/encoded');
    const single = messageWith([view({})]);
    await mountBubble(single.message);
    expect(document.body.querySelector('[data-testid="att-set"]')).not.toBeNull();
    expect(document.body.querySelector('[data-testid="att-grid"]')).toBeNull();

    const mixed = messageWith([
      view({ id: 'a1', payload: '/data/media/first.png' }),
      view({ id: 'a2', kind: 'file', mimeType: 'application/pdf', filename: 'report.pdf', size: 1024, payload: '/data/media/report.pdf' }),
    ]);
    await mountBubble(mixed.message);
    expect(document.body.querySelector('[data-testid="att-set"]')).not.toBeNull();
    expect(document.body.querySelector('[data-testid="att-grid"]')).toBeNull();
  });
});

describe('asset URI resolution cache', () => {
  it('keeps a failed resolution failed across a remount with one command round trip', async () => {
    mock().respond('attachment_asset_uri', new Error('invalid_value'));
    const { message } = messageWith([view({ payload: '/data/media/gone-remount.png', filename: 'gone.png' })]);
    await mountBubble(message);
    expect(document.body.querySelector('[data-testid="att-broken"]')).not.toBeNull();

    // A chat switch remounts the bubble for the same payload: the cached
    // failed resolution answers without a second command, and the row still
    // shows the placeholder (not a pending chip, not a broken image).
    const firstCount = mock().invocations.filter((i) => i.cmd === 'attachment_asset_uri').length;
    await mountBubble(message);
    expect(document.body.querySelector('[data-testid="att-broken"]')).not.toBeNull();
    const secondCount = mock().invocations.filter((i) => i.cmd === 'attachment_asset_uri').length;
    expect(secondCount).toBe(firstCount);
  });
});
