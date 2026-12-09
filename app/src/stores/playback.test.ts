import { describe, expect, it } from 'vitest';

import { PlaybackStore } from './playback.svelte';

/** Fresh store instance per test (the singleton is app state, tests share nothing). */
function fresh(): PlaybackStore {
  return new PlaybackStore();
}

/** Lets one deferred macrotask (the scheduled auto-advance) fire. */
const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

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

  it('noteVideoStart bumps the collision counter without touching the channel', () => {
    const store = fresh();
    expect(store.playSeq).toBe(0);

    store.noteVideoStart();
    expect(store.playSeq).toBe(1);
    // The store state stays idle: the video owner is the lightbox pane or
    // the poster, only the speech collision watcher consumes the bump.
    expect(store.kind).toBeNull();
    expect(store.src).toBe('');
    expect(store.playing).toBe(false);

    store.play('asset://x/clip.mp4', { kind: 'video', label: 'clip.mp4', ownerChatId: 't-1' });
    store.noteVideoStart();
    expect(store.playSeq).toBe(3);
  });
});

describe('PlaybackStore audio queue (auto-advance)', () => {
  it('defers the auto-advance past the ended handler', async () => {
    const store = fresh();
    store.play('asset://x/one.ogg', { kind: 'audio', label: 'one.ogg', ownerChatId: 't-1' });
    store.setQueue('t-1', [
      { src: 'asset://x/one.ogg', label: 'one.ogg' },
      { src: 'asset://x/two.ogg', label: 'two.ogg' },
    ]);

    store.handleEnded();

    // Nothing moved synchronously inside the media event handler.
    expect(store.src).toBe('asset://x/one.ogg');
    expect(store.playing).toBe(true);

    await tick();

    expect(store.src).toBe('asset://x/two.ogg');
    expect(store.playing).toBe(true);
  });

  it('a direct play() cancels a still-pending auto-advance', async () => {
    const store = fresh();
    store.play('asset://x/one.ogg', { kind: 'audio', label: 'one.ogg', ownerChatId: 't-1' });
    store.setQueue('t-1', [
      { src: 'asset://x/one.ogg', label: 'one.ogg' },
      { src: 'asset://x/two.ogg', label: 'two.ogg' },
    ]);
    store.handleEnded();

    store.play('asset://y/other.ogg', { kind: 'audio', label: 'other.ogg', ownerChatId: 't-2' });
    await tick();

    expect(store.src).toBe('asset://y/other.ogg');
    expect(store.ownerChatId).toBe('t-2');
  });

  it('advances to the next queued audio track on a natural end', async () => {
    const store = fresh();
    store.play('asset://x/one.ogg', { kind: 'audio', label: 'one.ogg', ownerChatId: 't-1' });
    store.setQueue('t-1', [
      { src: 'asset://x/one.ogg', label: 'one.ogg' },
      { src: 'asset://x/two.ogg', label: 'two.ogg' },
      { src: 'asset://x/three.ogg', label: 'three.ogg' },
    ]);
    store.setPosition(10);
    store.setDuration(30);

    store.handleEnded();
    await tick();

    expect(store.kind).toBe('audio');
    expect(store.src).toBe('asset://x/two.ogg');
    expect(store.label).toBe('two.ogg');
    expect(store.ownerChatId).toBe('t-1');
    // The next track starts from the beginning, not from the old clock.
    expect(store.position).toBe(0);
    expect(store.duration).toBe(0);
    expect(store.playing).toBe(true);
  });

  it('stops when the finished audio is the last queued track', () => {
    const store = fresh();
    store.play('asset://x/three.ogg', { kind: 'audio', label: 'three.ogg', ownerChatId: 't-1' });
    store.setQueue('t-1', [
      { src: 'asset://x/one.ogg', label: 'one.ogg' },
      { src: 'asset://x/three.ogg', label: 'three.ogg' },
    ]);

    store.handleEnded();

    expect(store.kind).toBeNull();
    expect(store.src).toBe('');
    expect(store.ownerChatId).toBeNull();
    expect(store.playing).toBe(false);
  });

  it('never advances a video: a finished video stops even with a queue registered', () => {
    const store = fresh();
    store.play('asset://x/clip.mp4', { kind: 'video', label: 'clip.mp4', ownerChatId: 't-1' });
    store.setQueue('t-1', [
      { src: 'asset://x/one.ogg', label: 'one.ogg' },
      { src: 'asset://x/two.ogg', label: 'two.ogg' },
    ]);

    store.handleEnded();

    expect(store.kind).toBeNull();
    expect(store.src).toBe('');
    expect(store.playing).toBe(false);
  });

  it('a take-over from another chat advances within that chat own queue', async () => {
    const store = fresh();
    store.play('asset://x/one.ogg', { kind: 'audio', label: 'one.ogg', ownerChatId: 't-1' });
    store.setQueue('t-1', [
      { src: 'asset://x/one.ogg', label: 'one.ogg' },
      { src: 'asset://x/two.ogg', label: 'two.ogg' },
    ]);
    // Take-over: playback moves to a different chat with its own audio list.
    store.play('asset://y/b-one.ogg', { kind: 'audio', label: 'b-one.ogg', ownerChatId: 't-2' });
    store.setQueue('t-2', [
      { src: 'asset://y/b-one.ogg', label: 'b-one.ogg' },
      { src: 'asset://y/b-two.ogg', label: 'b-two.ogg' },
    ]);

    store.handleEnded();
    await tick();

    expect(store.src).toBe('asset://y/b-two.ogg');
    expect(store.ownerChatId).toBe('t-2');
    // The first chat queue stays intact and scoped to its own id.
    expect(store.queueFor('t-1').map((e) => e.src)).toEqual([
      'asset://x/one.ogg',
      'asset://x/two.ogg',
    ]);
  });

  it('stops when the finished audio src is not in the registered queue', () => {
    const store = fresh();
    store.play('asset://x/stale.ogg', { kind: 'audio', label: 'stale.ogg', ownerChatId: 't-1' });
    store.setQueue('t-1', [{ src: 'asset://x/one.ogg', label: 'one.ogg' }]);

    store.handleEnded();

    expect(store.kind).toBeNull();
  });

  it('clears the queue state on stop(), so a replay does not advance', () => {
    const store = fresh();
    store.play('asset://x/one.ogg', { kind: 'audio', label: 'one.ogg', ownerChatId: 't-1' });
    store.setQueue('t-1', [
      { src: 'asset://x/one.ogg', label: 'one.ogg' },
      { src: 'asset://x/two.ogg', label: 'two.ogg' },
    ]);
    expect(store.queueFor('t-1')).toHaveLength(2);

    store.stop();
    expect(store.queueFor('t-1')).toHaveLength(0);

    // A fresh playback after the stop has no queue to advance into.
    store.play('asset://x/one.ogg', { kind: 'audio', label: 'one.ogg', ownerChatId: 't-1' });
    store.handleEnded();
    expect(store.kind).toBeNull();
  });
});
