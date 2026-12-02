import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import PlaybackWidget from './PlaybackWidget.svelte';
import { playback } from '../stores/playback.svelte';

/**
 * The topbar widget is a pure store view: jsdom has no media element here,
 * so every scenario drives the `playback` singleton directly (same
 * convention as PlaybackChannel.test.ts) and asserts what the widget
 * renders and which store calls the controls make.
 */

const AUDIO_URI = 'asset://localhost/voice';

function target(): HTMLElement {
  document.body.innerHTML = '';
  const div = document.createElement('div');
  document.body.appendChild(div);
  return div;
}

function widget(): HTMLElement {
  const el = document.body.querySelector('[data-testid="playback-widget"]');
  expect(el, 'playback widget').not.toBeNull();
  return el as HTMLElement;
}

function button(testId: string): HTMLButtonElement {
  const el = widget().querySelector(`[data-testid="${testId}"]`);
  expect(el, testId).not.toBeNull();
  return el as HTMLButtonElement;
}

function seek(): HTMLInputElement {
  return button('playback-seek') as unknown as HTMLInputElement;
}

function text(testId: string): string {
  return widget().querySelector(`[data-testid="${testId}"]`)?.textContent ?? '';
}

function startChannel(): void {
  playback.play(AUDIO_URI, { kind: 'audio', label: 'voice.ogg', ownerChatId: 't-1' });
  flushSync();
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

describe('playback widget', () => {
  it('renders while a channel is active and is absent when idle', () => {
    instance = mount(PlaybackWidget, { target: target() });
    flushSync();
    expect(document.body.querySelector('[data-testid="playback-widget"]')).toBeNull();

    startChannel();
    expect(widget()).not.toBeNull();
    expect(widget().querySelector('.pb-label')?.textContent).toBe('voice.ogg');
  });

  it('unmounts itself when the channel is stopped externally', () => {
    instance = mount(PlaybackWidget, { target: target() });
    startChannel();

    // Take-over of the store state from elsewhere (a bubble stop, channel
    // ended): the widget must follow without any local interaction.
    playback.stop();
    flushSync();
    expect(document.body.querySelector('[data-testid="playback-widget"]')).toBeNull();
  });

  it('toggles pause through the store and reflects the playing state', () => {
    instance = mount(PlaybackWidget, { target: target() });
    startChannel();

    const toggleSpy = vi.spyOn(playback, 'togglePause');
    const pp = button('playback-playpause');
    expect(pp.getAttribute('aria-label')).toBe('Pause');

    pp.click();
    flushSync();
    expect(toggleSpy).toHaveBeenCalledTimes(1);

    playback.playing = false;
    flushSync();
    expect(button('playback-playpause').getAttribute('aria-label')).toBe('Play');
  });

  it('stops the channel through the store and disappears', () => {
    instance = mount(PlaybackWidget, { target: target() });
    startChannel();

    const stopSpy = vi.spyOn(playback, 'stop');
    button('playback-stop').click();
    flushSync();

    expect(stopSpy).toHaveBeenCalledTimes(1);
    expect(playback.src).toBe('');
    expect(document.body.querySelector('[data-testid="playback-widget"]')).toBeNull();
  });

  it('forwards the seek input to the store, which clamps it', () => {
    instance = mount(PlaybackWidget, { target: target() });
    startChannel();
    playback.setDuration(60);
    playback.setPosition(30);
    flushSync();
    expect(seek().max).toBe('60');

    const seekSpy = vi.spyOn(playback, 'seek');
    const input = seek();
    input.value = '100';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();

    // The range input itself clamps the typed value to max (60) before the
    // event fires; the store would clamp too, so both layers agree.
    expect(seekSpy).toHaveBeenCalledWith(60);
    expect(playback.position).toBe(60);
  });

  it('keeps the slider within the unknown-duration clamp (0 to position)', () => {
    instance = mount(PlaybackWidget, { target: target() });
    startChannel();
    playback.setPosition(12);
    flushSync();

    // Duration is still 0: the max is the position, the total text is 0:00.
    expect(seek().max).toBe('12');
    expect(text('playback-time-total')).toBe('0:00');
    expect(text('playback-time-current')).toBe('0:12');

    const input = seek();
    input.value = '99';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    expect(playback.position).toBe(12);
  });

  it('renders current and total time as m:ss from the store', () => {
    instance = mount(PlaybackWidget, { target: target() });
    startChannel();

    playback.setDuration(185);
    playback.setPosition(65.4);
    flushSync();

    expect(text('playback-time-current')).toBe('1:05');
    expect(text('playback-time-total')).toBe('3:05');
  });
});
