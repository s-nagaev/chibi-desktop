import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import PlaybackChannel from './PlaybackChannel.svelte';
import { playback } from '../stores/playback.svelte';

/**
 * The playback channel element follows the store and reports element events
 * back into it. jsdom implements no real playback (play() is not
 * implemented, currentTime/duration stay inert), so the element state is
 * driven with spy mocks and synthetic media events, per the
 * bubble-attachments test precedent.
 */

const AUDIO_URI = 'asset://localhost/voice';
const VIDEO_URI = 'asset://localhost/clip';

function target(): HTMLElement {
  document.body.innerHTML = '';
  const div = document.createElement('div');
  document.body.appendChild(div);
  return div;
}

function audioEl(): HTMLAudioElement {
  const el = document.body.querySelector('[data-testid="playback-audio"]');
  expect(el).not.toBeNull();
  return el as HTMLAudioElement;
}

function videoEl(): HTMLVideoElement {
  const el = document.body.querySelector('[data-testid="playback-video"]');
  expect(el).not.toBeNull();
  return el as HTMLVideoElement;
}

/** Pin a read/write media property on the element for synthetic events. */
function pinTime(el: HTMLMediaElement, time: number): void {
  Object.defineProperty(el, 'currentTime', {
    get: () => time,
    set: () => {},
    configurable: true,
  });
}

function pinDuration(el: HTMLMediaElement, duration: number): void {
  Object.defineProperty(el, 'duration', {
    get: () => duration,
    set: () => {},
    configurable: true,
  });
}

function fire(el: HTMLMediaElement, type: string): void {
  el.dispatchEvent(new Event(type));
}

/**
 * Lets deferred media work land: element play() calls and the track-end
 * auto-advance are scheduled on macrotasks (two hops for the advance: the
 * store transition, then the element play the new state triggers).
 */
async function flushDeferred(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
}

let instance: ReturnType<typeof mount> | null = null;

beforeEach(() => {
  playback.stop();
});

afterEach(() => {
  if (instance !== null) unmount(instance);
  instance = null;
  playback.stop();
  document.body.innerHTML = '';
});

describe('playback channel element', () => {
  it('loads and plays the audio element when an audio channel starts', async () => {
    instance = mount(PlaybackChannel, { target: target() });
    const audio = audioEl();
    const video = videoEl();
    const playSpy = vi.spyOn(audio, 'play').mockImplementation(() => Promise.resolve());

    playback.play(AUDIO_URI, { kind: 'audio', label: 'voice.ogg', ownerChatId: 't-1' });
    flushSync();
    await flushDeferred();

    expect(playSpy).toHaveBeenCalledTimes(1);
    expect(audio.getAttribute('src')).toBe(AUDIO_URI);
    expect(video.getAttribute('src')).toBeNull();
  });

  it('starts a new channel at the requested startPosition', () => {
    instance = mount(PlaybackChannel, { target: target() });
    const audio = audioEl();
    let seekedTo: number | null = null;
    Object.defineProperty(audio, 'currentTime', {
      get: () => 0,
      set: (value: number) => {
        seekedTo = value;
      },
      configurable: true,
    });
    vi.spyOn(audio, 'play').mockImplementation(() => Promise.resolve());

    playback.play(AUDIO_URI, {
      kind: 'audio',
      label: 'voice.ogg',
      ownerChatId: 't-1',
      startPosition: 7,
    });
    flushSync();

    expect(seekedTo).toBe(7);
  });

  it('reports timeupdate and loadedmetadata back into the store', () => {
    instance = mount(PlaybackChannel, { target: target() });
    const audio = audioEl();
    vi.spyOn(audio, 'play').mockImplementation(() => Promise.resolve());
    playback.play(AUDIO_URI, { kind: 'audio', label: 'voice.ogg', ownerChatId: 't-1' });
    flushSync();

    pinDuration(audio, 180);
    pinTime(audio, 12.5);
    fire(audio, 'loadedmetadata');
    fire(audio, 'timeupdate');
    flushSync();

    expect(playback.duration).toBe(180);
    expect(playback.position).toBe(12.5);
    // The element-reported position is an echo, it must not re-seek the element.
    expect(audio.currentTime).toBe(12.5);
  });

  it('reflects a store seek on the element', () => {
    instance = mount(PlaybackChannel, { target: target() });
    const audio = audioEl();
    vi.spyOn(audio, 'play').mockImplementation(() => Promise.resolve());
    playback.play(AUDIO_URI, { kind: 'audio', label: 'voice.ogg', ownerChatId: 't-1' });
    flushSync();
    pinDuration(audio, 60);
    fire(audio, 'loadedmetadata');

    let seekedTo: number | null = null;
    Object.defineProperty(audio, 'currentTime', {
      get: () => seekedTo ?? 0,
      set: (value: number) => {
        seekedTo = value;
      },
      configurable: true,
    });

    playback.seek(30);
    flushSync();

    expect(seekedTo).toBe(30);
  });

  it('pauses and resumes when the store toggles playing', async () => {
    instance = mount(PlaybackChannel, { target: target() });
    const audio = audioEl();
    const playSpy = vi.spyOn(audio, 'play').mockImplementation(() => Promise.resolve());
    const pauseSpy = vi.spyOn(audio, 'pause').mockImplementation(() => {});
    playback.play(AUDIO_URI, { kind: 'audio', label: 'voice.ogg', ownerChatId: 't-1' });
    flushSync();
    await flushDeferred();
    expect(playSpy).toHaveBeenCalledTimes(1);

    playback.togglePause();
    flushSync();
    expect(pauseSpy).toHaveBeenCalled();

    playback.togglePause();
    flushSync();
    await flushDeferred();
    expect(playSpy).toHaveBeenCalledTimes(2);
  });

  it('clears the channel when the element fires ended', () => {
    instance = mount(PlaybackChannel, { target: target() });
    const audio = audioEl();
    const pauseSpy = vi.spyOn(audio, 'pause').mockImplementation(() => {});
    vi.spyOn(audio, 'play').mockImplementation(() => Promise.resolve());
    playback.play(AUDIO_URI, { kind: 'audio', label: 'voice.ogg', ownerChatId: 't-1' });
    flushSync();

    fire(audio, 'ended');
    flushSync();

    expect(playback.kind).toBeNull();
    expect(playback.src).toBe('');
    expect(pauseSpy).toHaveBeenCalled();
  });

  it('advances the element to the next queued audio on a natural end', async () => {
    instance = mount(PlaybackChannel, { target: target() });
    const audio = audioEl();
    const playSpy = vi.spyOn(audio, 'play').mockImplementation(() => Promise.resolve());
    const NEXT_URI = 'asset://localhost/next';
    playback.play(AUDIO_URI, { kind: 'audio', label: 'voice.ogg', ownerChatId: 't-1' });
    playback.setQueue('t-1', [
      { src: AUDIO_URI, label: 'voice.ogg' },
      { src: NEXT_URI, label: 'next.ogg' },
    ]);
    flushSync();
    await flushDeferred();
    expect(playSpy).toHaveBeenCalledTimes(1);

    fire(audio, 'ended');
    flushSync();
    await flushDeferred();

    expect(playback.src).toBe(NEXT_URI);
    expect(playback.label).toBe('next.ogg');
    expect(playback.position).toBe(0);
    expect(audio.getAttribute('src')).toBe(NEXT_URI);
    expect(playSpy).toHaveBeenCalledTimes(2);
  });

  it('stops instead of advancing a finished video, queue or not', () => {
    instance = mount(PlaybackChannel, { target: target() });
    const video = videoEl();
    vi.spyOn(video, 'play').mockImplementation(() => Promise.resolve());
    playback.play(VIDEO_URI, { kind: 'video', label: 'clip.mp4', ownerChatId: 't-1' });
    playback.setQueue('t-1', [{ src: AUDIO_URI, label: 'voice.ogg' }]);
    flushSync();

    fire(video, 'ended');
    flushSync();

    expect(playback.kind).toBeNull();
    expect(playback.src).toBe('');
  });

  it('stops the previous element when the kind switches from audio to video', async () => {
    instance = mount(PlaybackChannel, { target: target() });
    const audio = audioEl();
    const video = videoEl();
    const audioPlay = vi.spyOn(audio, 'play').mockImplementation(() => Promise.resolve());
    const audioPause = vi.spyOn(audio, 'pause').mockImplementation(() => {});
    const videoPlay = vi.spyOn(video, 'play').mockImplementation(() => Promise.resolve());

    playback.play(AUDIO_URI, { kind: 'audio', label: 'voice.ogg', ownerChatId: 't-1' });
    flushSync();
    await flushDeferred();
    expect(audioPlay).toHaveBeenCalledTimes(1);

    playback.play(VIDEO_URI, { kind: 'video', label: 'clip.mp4', ownerChatId: 't-1' });
    flushSync();
    await flushDeferred();

    expect(videoPlay).toHaveBeenCalledTimes(1);
    expect(video.getAttribute('src')).toBe(VIDEO_URI);
    expect(audioPause).toHaveBeenCalled();
    expect(audio.getAttribute('src')).toBeNull();
  });

  it('stops both elements when the store is stopped externally', () => {
    instance = mount(PlaybackChannel, { target: target() });
    const video = videoEl();
    const pauseSpy = vi.spyOn(video, 'pause').mockImplementation(() => {});
    vi.spyOn(video, 'play').mockImplementation(() => Promise.resolve());
    playback.play(VIDEO_URI, { kind: 'video', label: 'clip.mp4', ownerChatId: 't-1' });
    flushSync();

    playback.stop();
    flushSync();

    expect(pauseSpy).toHaveBeenCalled();
    expect(video.getAttribute('src')).toBeNull();
  });
});
