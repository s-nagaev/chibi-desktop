import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it } from 'vitest';

import MessageBubble from './MessageBubble.svelte';
import type { ChatMessage } from './state.svelte';

// Same conventions as ChatScreen.test.ts: shared Svelte runtime, one target
// per test, unmount in afterEach.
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

describe('MessageBubble tool-call removal regression', () => {
  /** An assistant message carrying `n` tool calls, as the transcript stores them. */
  function messageWithCalls(n: number): ChatMessage {
    return {
      id: 'm-1',
      role: 'assistant',
      content: 'Answer text.',
      createdAt: Date.now(),
      streaming: false,
      lost: false,
      toolCalls: Array.from({ length: n }, (_, i) => ({
        id: `r-1:${i}`,
        name: `tool-${i}`,
        args: { path: `/tmp/${i}` },
        running: false,
        ok: true,
        resultPreview: `ok ${i}`,
      })),
    };
  }

  it('renders no tool-call markup in the bubble even when the message has tool calls', () => {
    instance = mount(MessageBubble, {
      target: target(),
      props: { message: messageWithCalls(12) },
    });
    flushSync();

    expect(document.body.querySelector('[data-testid="tool-group"]')).toBeNull();
    expect(document.body.querySelector('[data-testid="tool-call"]')).toBeNull();
    expect(document.body.querySelector('.tool-name')).toBeNull();
    expect(document.body.textContent).toContain('Answer text.');
  });
});

describe('MessageBubble terminal error strip', () => {
  function messageWithError(code: string): ChatMessage {
    return {
      id: 'm-err',
      role: 'assistant',
      content: 'Partial answer.',
      createdAt: Date.now(),
      streaming: false,
      lost: false,
      error: { code, message: 'Request cancelled.' },
    };
  }

  it('renders the cancelled marker as a clean muted strip without the raw code', () => {
    instance = mount(MessageBubble, {
      target: target(),
      props: { message: messageWithError('cancelled') },
    });
    flushSync();
    const strip = document.body.querySelector('[data-testid="msg-error"]');
    expect(strip).not.toBeNull();
    // The clean path renders the plain "Cancelled" label: no `code:` prefix,
    // no bold marker line, so the placeholder never reads as a failure.
    expect(strip?.textContent?.trim()).toBe('Cancelled');
    expect(strip?.querySelector('b')).toBeNull();
    // Muted notice, not the red error strip.
    expect(strip?.classList.contains('msg-notice')).toBe(true);
    expect(strip?.classList.contains('msg-error')).toBe(false);
  });

  it('renders the superseded marker as a muted notice with the newer-prompt copy', () => {
    instance = mount(MessageBubble, {
      target: target(),
      props: { message: messageWithError('superseded') },
    });
    flushSync();
    const strip = document.body.querySelector('[data-testid="msg-error"]');
    expect(strip).not.toBeNull();
    // The replaced turn is not a failure: no raw code, no red strip, and the
    // copy says what happened instead of the internal code.
    expect(strip?.textContent?.trim()).toBe('Interrupted by a newer prompt');
    expect(strip?.querySelector('b')).toBeNull();
    expect(strip?.classList.contains('msg-notice')).toBe(true);
    expect(strip?.classList.contains('msg-error')).toBe(false);
  });

  it('renders other terminal codes with the code prefix on the error strip', () => {
    instance = mount(MessageBubble, {
      target: target(),
      props: { message: messageWithError('upstream_timeout') },
    });
    flushSync();
    const strip = document.body.querySelector('[data-testid="msg-error"]');
    expect(strip?.classList.contains('msg-error')).toBe(true);
    expect(strip?.classList.contains('msg-notice')).toBe(false);
    expect(strip?.querySelector('b')?.textContent).toBe('upstream_timeout');
  });
});
