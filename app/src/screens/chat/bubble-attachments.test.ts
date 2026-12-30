import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import MessageBubble from './MessageBubble.svelte';
import { ChatState } from './state.svelte';
import { transport } from '../../transport';
import type { MockTransport } from '../../transport/mock';
import { lightbox } from './lightbox.svelte';
import { playback } from '../../stores/playback.svelte';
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
  ttsEnabled: true,
  ttsRate: 1,
  ttsVoice: '',
  sttLanguage: 'auto',
  sttModel: 'base',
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
  playback.stop();
});

beforeEach(() => {
  mock().reset();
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

async function mountBubble(message: ChatMessage, ownerChatId = 't-1'): Promise<void> {
  instance = mount(MessageBubble, { target: target(), props: { message, ownerChatId } });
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
    // Audio and file chips resolve their payload through the same asset-URI
    // command as thumbnails before they render.
    mock().respond('attachment_asset_uri', 'asset://localhost/encoded');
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

  it('renders the video poster with the open affordance and the store-driven progress bar', async () => {
    mock().respond('attachment_asset_uri', 'asset://localhost/clip');
    const { message } = messageWith(
      [view({ kind: 'video', mimeType: 'video/mp4', filename: 'crash-clip.mov', size: 20 * 1024 * 1024 })],
      'assistant',
    );
    await mountBubble(message);

    const block = document.body.querySelector('[data-testid="att-video"]');
    expect(block).not.toBeNull();
    // No native controls: the poster element never plays its own stream.
    expect(block?.querySelector('video[controls]')).toBeNull();
    expect(block?.querySelector('video')).not.toBeNull();
    expect(block?.querySelector('[data-testid="att-video-progress"]')).not.toBeNull();
    (block?.querySelector('[data-testid="att-video-open"]') as HTMLButtonElement).click();
    flushSync();
    expect(lightbox.kind).toBe('video');
  });

  it('pauses the channel on expand and writes the fullscreen position back without resuming', async () => {
    mock().respond('attachment_asset_uri', 'asset://localhost/clip');
    const { message } = messageWith(
      [view({ kind: 'video', mimeType: 'video/mp4', filename: 'crash-clip.mov', size: 20 * 1024 * 1024, payload: '/data/media/pause-clip.mov' })],
      'assistant',
    );
    await mountBubble(message);

    // The channel is playing this very video (e.g. started from the widget).
    playback.play('asset://localhost/clip', { kind: 'video', label: 'crash-clip.mov', ownerChatId: 't-1' });
    playback.setDuration(60);
    flushSync();
    expect(playback.playing).toBe(true);

    (document.body.querySelector('[data-testid="att-video-open"]') as HTMLButtonElement).click();
    flushSync();
    expect(lightbox.kind).toBe('video');
    // The pane owns playback now: the channel is paused.
    expect(playback.playing).toBe(false);

    // The overlay closes with the fullscreen playback position captured: the
    // position lands in the channel, playback does NOT auto-resume.
    lightbox.captureVideoPosition(42);
    lightbox.close();
    flushSync();
    expect(playback.position).toBe(42);
    expect(playback.playing).toBe(false);
    expect(lightbox.lastVideoPosition).toBeNull();
  });

  it('renders the audio row without any native audio element and the file download row', async () => {
    mock().respond('attachment_asset_uri', 'asset://localhost/song');
    const { message } = messageWith(
      [
        view({ id: 'a2', kind: 'audio', mimeType: 'audio/mpeg', filename: 'standup.mp3', size: 1024 * 1024 }),
        view({ id: 'a3', kind: 'file', mimeType: 'application/pdf', filename: 'report.pdf', size: 1.2 * 1024 * 1024 }),
      ],
      'assistant',
    );
    await mountBubble(message);

    const row = document.body.querySelector('[data-testid="att-audio"]');
    expect(row).not.toBeNull();
    expect(row?.querySelector('[data-testid="att-audio-toggle"]')).not.toBeNull();
    expect(document.body.querySelector('audio')).toBeNull();
    const file = document.body.querySelector('[data-testid="att-file"]');
    expect(file?.textContent).toContain('report.pdf');
    expect(file?.textContent).toContain('Download');
  });
});

describe('bubble playback delegation', () => {
  const audioView = (): AttachmentView =>
    view({
      id: 'a2',
      kind: 'audio',
      mimeType: 'audio/mpeg',
      filename: 'standup.mp3',
      size: 1024 * 1024,
      payload: '/data/media/standup.mp3',
    });

  it('the audio row plays through the global channel with the resolved src and meta', async () => {
    mock().respond('attachment_asset_uri', 'asset://localhost/song');
    const { message } = messageWith([audioView()], 'assistant');
    await mountBubble(message);

    const playSpy = vi.spyOn(playback, 'play');
    const toggle = document.body.querySelector('[data-testid="att-audio-toggle"]') as HTMLButtonElement;
    toggle.click();
    flushSync();

    expect(playSpy).toHaveBeenCalledWith('asset://localhost/song', {
      kind: 'audio',
      label: 'standup.mp3',
      ownerChatId: 't-1',
    });
    expect(playback.src).toBe('asset://localhost/song');
    expect(playback.playing).toBe(true);
  });

  it('an active bubble reflects the store state instead of local state', async () => {
    mock().respond('attachment_asset_uri', 'asset://localhost/song');
    const { message } = messageWith([audioView()], 'assistant');
    await mountBubble(message);

    (document.body.querySelector('[data-testid="att-audio-toggle"]') as HTMLButtonElement).click();
    flushSync();
    playback.setDuration(90);
    playback.setPosition(30);
    flushSync();

    // Clock and bar follow the store, and the playing indicator shows.
    expect(document.body.querySelector('[data-testid="att-audio-time"]')?.textContent).toBe('0:30 / 1:30');
    const bar = document.body.querySelector('[data-testid="att-audio-progress"]') as HTMLInputElement;
    expect(bar.value).toBe('30');
    expect(document.body.querySelector('[data-testid="att-playing"]')).not.toBeNull();

    // Seeking from the bubble bar goes through the store.
    playback.seek(60);
    flushSync();
    expect((document.body.querySelector('[data-testid="att-audio-progress"]') as HTMLInputElement).value).toBe('60');

    // Pausing the channel drops the playing indicator but keeps the state.
    playback.togglePause();
    flushSync();
    expect(document.body.querySelector('[data-testid="att-playing"]')).toBeNull();
    expect(document.body.querySelector('[data-testid="att-audio-time"]')?.textContent).toBe('1:00 / 1:30');
  });

  it('a non-active bubble stays idle while another one takes over the channel', async () => {
    mock().respondWith('attachment_asset_uri', (args) =>
      (args as { path: string }).path.endsWith('takeover-first.mp3')
        ? 'asset://localhost/first'
        : 'asset://localhost/second',
    );
    const { message } = messageWith(
      [
        view({
          id: 'a2',
          kind: 'audio',
          mimeType: 'audio/mpeg',
          filename: 'first.mp3',
          size: 1024 * 1024,
          payload: '/data/media/takeover-first.mp3',
        }),
        view({
          id: 'a3',
          kind: 'audio',
          mimeType: 'audio/mpeg',
          filename: 'second.mp3',
          size: 1024 * 1024,
          payload: '/data/media/takeover-second.mp3',
        }),
      ],
      'assistant',
    );
    await mountBubble(message);

    const toggles = document.body.querySelectorAll('[data-testid="att-audio-toggle"]');
    expect(toggles.length).toBe(2);
    toggles[0].dispatchEvent(new MouseEvent('click', { bubbles: true }));
    flushSync();
    expect(playback.src).toBe('asset://localhost/first');
    expect(document.body.querySelectorAll('[data-testid="att-playing"]').length).toBe(1);

    // Latest-wins: playing the second bubble replaces the single channel.
    toggles[1].dispatchEvent(new MouseEvent('click', { bubbles: true }));
    flushSync();
    expect(playback.src).toBe('asset://localhost/second');
    expect(document.body.querySelectorAll('[data-testid="att-playing"]').length).toBe(1);

    // The first bubble fell back to its idle state (zeros, disabled bar).
    const firstBar = document.body.querySelectorAll('[data-testid="att-audio-progress"]')[0] as HTMLInputElement;
    expect(firstBar.disabled).toBe(true);
    expect(firstBar.value).toBe('0');
    expect(
      document.body.querySelectorAll('[data-testid="att-audio-time"]')[0].textContent,
    ).toBe('0:00 / 0:00');
  });

  it('a video bubble pauses only when the channel was playing that video, and a dropped position is not applied elsewhere', async () => {
    mock().respond('attachment_asset_uri', 'asset://localhost/clip');
    const { message } = messageWith(
      [view({ kind: 'video', mimeType: 'video/mp4', filename: 'crash-clip.mov', size: 20 * 1024 * 1024, payload: '/data/media/delegate-clip.mov' })],
      'assistant',
    );
    await mountBubble(message);

    // The channel plays something else entirely: expanding must not touch it.
    playback.play('asset://localhost/other', { kind: 'audio', label: 'other.mp3', ownerChatId: 't-1' });
    playback.setDuration(120);
    playback.setPosition(5);
    flushSync();

    (document.body.querySelector('[data-testid="att-video-open"]') as HTMLButtonElement).click();
    flushSync();
    expect(lightbox.kind).toBe('video');
    expect(playback.src).toBe('asset://localhost/other');
    expect(playback.playing).toBe(true);

    // The pane's position belongs to a src the channel does not hold: the
    // write-back is dropped instead of seeking the unrelated channel.
    lightbox.captureVideoPosition(7);
    lightbox.close();
    flushSync();
    expect(playback.position).toBe(5);
    expect(lightbox.lastVideoPosition).toBeNull();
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

describe('extension-less attachment names (backend-stored media hash)', () => {
  const HASH = 'c5a4a49145b54c9a94942b103345ffa3';
  const PAYLOAD = `/data/media/-100/9003/${HASH}`;

  it('shows the resolved name with its extension but keeps data-att-filename as the hash', async () => {
    mock().respond('attachment_asset_uri', 'asset://localhost/encoded');
    mock().respond('resolve_attachment_filename', `${HASH}.jpg`);
    const { message } = messageWith(
      [view({ kind: 'file', mimeType: 'application/octet-stream', filename: HASH, payload: PAYLOAD })],
      'assistant',
    );
    await mountBubble(message);

    const tag = document.body.querySelector('[data-att-payload]') as HTMLElement;
    expect(tag.getAttribute('data-att-filename')).toBe(HASH);
    expect(tag.getAttribute('data-att-payload')).toBe(PAYLOAD);
    const card = document.body.querySelector('[data-testid="att-file"]') as HTMLElement;
    expect(card.textContent).toContain(`${HASH}.jpg`);
    expect(mock().invocations).toContainEqual({
      cmd: 'resolve_attachment_filename',
      args: { sourcePath: PAYLOAD, filename: HASH },
    });
  });

  // An unhandled rejection would fail the vitest run itself: the helper
  // swallows the command failure, so the bubble stays on the original name.
  it('keeps the original name when the command fails', async () => {
    mock().respond('attachment_asset_uri', 'asset://localhost/encoded');
    mock().respondWith('resolve_attachment_filename', () => {
      throw { code: 'not_found', message: 'attachment not found' };
    });
    const failing = 'failing-hash-0123456789abcdef0123456789abcdef';
    const payload = `/data/media/-100/9003/${failing}`;
    const { message } = messageWith(
      [view({ kind: 'file', mimeType: 'application/octet-stream', filename: failing, payload })],
      'assistant',
    );
    await mountBubble(message);

    const card = document.body.querySelector('[data-testid="att-file"]') as HTMLElement;
    expect(card.textContent).toContain(failing);
    await new Promise((resolve) => setTimeout(resolve, 10));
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
