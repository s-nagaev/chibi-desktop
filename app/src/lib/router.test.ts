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
