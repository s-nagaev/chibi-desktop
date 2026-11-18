import { describe, expect, it } from 'vitest';

import { router } from './router.svelte';

describe('router', () => {
  it('reads the initial route from the hash', () => {
    window.location.hash = '#/settings';
    expect(new (router.constructor as new () => typeof router)().current).toBe('settings');
    window.location.hash = '';
  });

  it('navigates via navigate() and hashchange', () => {
    router.navigate('onboarding');
    expect(router.current).toBe('onboarding');
    expect(window.location.hash).toBe('#/onboarding');

    window.location.hash = '#/chat';
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    expect(router.current).toBe('chat');
  });

  it('falls back to chat for unknown hashes', () => {
    window.location.hash = '#/nope';
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    expect(router.current).toBe('chat');
  });
});

describe('router deep-link anchors', () => {
  it('parses a trailing segment into settingsAnchor and navigate() targets it', () => {
    window.location.hash = '#/settings/theme';
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    expect(router.current).toBe('settings');
    expect(router.settingsAnchor).toBe('theme');

    router.navigate('settings', 'theme');
    expect(window.location.hash).toBe('#/settings/theme');
    expect(router.current).toBe('settings');
    expect(router.settingsAnchor).toBe('theme');
    window.location.hash = '';
  });

  it('clears the anchor on a bare navigation and on unknown hashes', () => {
    router.settingsAnchor = 'theme';
    router.navigate('chat');
    expect(router.settingsAnchor).toBe('');

    window.location.hash = '#/nope';
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    expect(router.current).toBe('chat');
    expect(router.settingsAnchor).toBe('');
  });
});
