import { describe, expect, it } from 'vitest';

import { PlaybackStore } from './playback.svelte';

/** Fresh store instance per test (the singleton is app state, tests share nothing). */
function fresh(): PlaybackStore {
  return new PlaybackStore();
}

describe('PlaybackStore', () => {
  it('starts a channel from play()', () => {
    const store = fresh();
    store.play('asset://x/audio.mp3', { kind: 'audio', label: 'voice.ogg', ownerChatId: 't-1' });

    expect(store.kind).toBe('audio');
    expect(store.src).toBe('asset://x/audio.mp3');
    expect(store.label).toBe('voice.ogg');
    expect(store.ownerChatId).toBe('t-1');
    expect(store.position).toBe(0);
    expect(store.playing).toBe(true);
  });

  it('replaces the channel entirely on a different src (latest-wins)', () => {
    const store = fresh();
    store.play('asset://x/audio.mp3', { kind: 'audio', label: 'voice.ogg', ownerChatId: 't-1' });
    store.setPosition(12);
    store.setDuration(90);

    store.play('asset://x/clip.mp4', { kind: 'video', label: 'clip.mp4', ownerChatId: 't-2' });

    expect(store.kind).toBe('video');
    expect(store.src).toBe('asset://x/clip.mp4');
    expect(store.label).toBe('clip.mp4');
    expect(store.ownerChatId).toBe('t-2');
    expect(store.position).toBe(0);
    expect(store.duration).toBe(0);
    expect(store.playing).toBe(true);
  });

  it('resumes the same src keeping position, unless startPosition is given', () => {
    const store = fresh();
    store.play('asset://x/audio.mp3', { kind: 'audio', label: 'voice.ogg', ownerChatId: 't-1' });
    store.setPosition(42);
    store.setDuration(180);

    store.play('asset://x/audio.mp3', { kind: 'audio', label: 'voice.ogg', ownerChatId: 't-1' });
    expect(store.position).toBe(42);
    expect(store.duration).toBe(180);
    expect(store.playing).toBe(true);

    store.play('asset://x/audio.mp3', {
      kind: 'audio',
      label: 'voice.ogg',
      ownerChatId: 't-1',
      startPosition: 7,
    });
    expect(store.position).toBe(7);
  });

  it('flips playing on togglePause', () => {
    const store = fresh();
    store.play('asset://x/audio.mp3', { kind: 'audio', label: 'voice.ogg', ownerChatId: 't-1' });
    expect(store.playing).toBe(true);

    store.togglePause();
    expect(store.playing).toBe(false);

    store.togglePause();
    expect(store.playing).toBe(true);
  });

  it('clamps seek to [0, duration] when the duration is known', () => {
    const store = fresh();
    store.play('asset://x/audio.mp3', { kind: 'audio', label: 'voice.ogg', ownerChatId: 't-1' });
    store.setDuration(60);

    store.seek(30);
    expect(store.position).toBe(30);

    store.seek(-5);
    expect(store.position).toBe(0);

    store.seek(100);
    expect(store.position).toBe(60);
  });

  it('clamps seek to [0, position] while the duration is unknown', () => {
    const store = fresh();
    store.play('asset://x/audio.mp3', { kind: 'audio', label: 'voice.ogg', ownerChatId: 't-1' });
    store.setPosition(25);

    store.seek(100);
    expect(store.position).toBe(25);

    store.seek(10);
    expect(store.position).toBe(10);
  });

  it('clears the whole channel on stop()', () => {
    const store = fresh();
    store.play('asset://x/audio.mp3', { kind: 'audio', label: 'voice.ogg', ownerChatId: 't-1' });
    store.setPosition(15);
    store.setDuration(120);

    store.stop();

    expect(store.kind).toBeNull();
    expect(store.src).toBe('');
    expect(store.label).toBe('');
    expect(store.ownerChatId).toBeNull();
    expect(store.position).toBe(0);
    expect(store.duration).toBe(0);
    expect(store.playing).toBe(false);
  });
});
