import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it } from 'vitest';

import MessageBubble from './MessageBubble.svelte';
import { ChatState } from './state.svelte';
import type { ChatMessage, ToolCall } from './state.svelte';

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

function call(n: number, running = false): ToolCall {
  return {
    id: `r-1:${n}`,
    name: `tool-${n}`,
    args: { path: `/tmp/${n}` },
    running,
    ...(running ? {} : { ok: true, resultPreview: `ok ${n}` }),
  };
}

/** An assistant message with `n` settled tool calls, held by a live ChatState. */
function stateWithCalls(n: number): { chat: ChatState; message: ChatMessage } {
  const chat = new ChatState();
  chat.messages.push({
    id: 'm-1',
    role: 'assistant',
    content: 'Answer text.',
    createdAt: Date.now(),
    streaming: false,
    lost: false,
    toolCalls: Array.from({ length: n }, (_, i) => call(i)),
  });
  return { chat, message: chat.messages[0] };
}

/**
 * jsdom has no layout engine: scrollHeight/clientHeight are 0 and scrollTop
 * never moves. Stub them on the live group scroller so the test can drive the
 * reader's position with real scroll events (same trick as
 * ChatScreen.test.ts's conversation box). `grow` changes the content height
 * without a scroll event (a row appeared); `scrollTo` moves the reader and
 * dispatches the event.
 */
function geometry(
  scroller: HTMLElement,
  initialContent: number,
  initialTop = 0,
): { top(): number; grow(content: number): void; scrollTo(top: number): void } {
  let content = initialContent;
  let top = initialTop;
  Object.defineProperty(scroller, 'scrollHeight', { configurable: true, get: () => content });
  Object.defineProperty(scroller, 'clientHeight', { configurable: true, get: () => 194 });
  Object.defineProperty(scroller, 'scrollTop', {
    configurable: true,
    get: () => top,
    set: (value: number) => {
      top = value;
    },
  });
  return {
    top: () => top,
    grow: (c) => {
      content = c;
    },
    scrollTo: (t) => {
      top = t;
      scroller.dispatchEvent(new Event('scroll'));
      flushSync();
    },
  };
}

function scroller(): HTMLElement {
  return document.body.querySelector('[data-testid="tool-group-scroll"]') as HTMLElement;
}

describe('MessageBubble grouped tool-call bubble', () => {
  it('renders all tool calls inside one group container', () => {
    const { message } = stateWithCalls(12);
    instance = mount(MessageBubble, { target: target(), props: { message } });
    flushSync();

    const groups = document.body.querySelectorAll('[data-testid="tool-group"]');
    expect(groups.length).toBe(1);
    expect(document.body.querySelectorAll('[data-testid="tool-call"]').length).toBe(12);
    // Rows live inside the single scroll container, not loose in the bubble.
    expect(groups[0].querySelectorAll('[data-testid="tool-call"]').length).toBe(12);
  });

  it('renders no group when the message has no tool calls', () => {
    const { message } = stateWithCalls(0);
    instance = mount(MessageBubble, { target: target(), props: { message } });
    flushSync();
    expect(document.body.querySelector('[data-testid="tool-group"]')).toBeNull();
  });

  it('follows the newest row by default and on every appended row', () => {
    const { message } = stateWithCalls(11);
    instance = mount(MessageBubble, { target: target(), props: { message } });
    flushSync();
    const box = geometry(scroller(), 480);

    // A new row grows the group; the pinned view follows it to the bottom.
    message.toolCalls = [...(message.toolCalls ?? []), call(11, true)];
    flushSync();
    expect(box.top()).toBe(480);

    box.grow(520);
    message.toolCalls = [...(message.toolCalls ?? []), call(12)];
    flushSync();
    expect(box.top()).toBe(520);
  });

  it('pauses the follow when the reader scrolls up inside the bubble', () => {
    const { message } = stateWithCalls(11);
    instance = mount(MessageBubble, { target: target(), props: { message } });
    flushSync();
    const box = geometry(scroller(), 480);

    message.toolCalls = [...(message.toolCalls ?? []), call(11, true)];
    flushSync();
    expect(box.top()).toBe(480);

    // Reader scrolls up to the first row: the follow must stop.
    box.scrollTo(0);
    message.toolCalls = [...(message.toolCalls ?? []), call(12, true)];
    flushSync();
    expect(box.top()).toBe(0);
  });

  it('resumes the follow once the reader is back at the bottom', () => {
    const { message } = stateWithCalls(11);
    instance = mount(MessageBubble, { target: target(), props: { message } });
    flushSync();
    const box = geometry(scroller(), 480);

    box.scrollTo(0); // scrolled up: follow paused
    box.scrollTo(286); // back at the bottom (480 - 286 - 194 = 0): follow resumes
    message.toolCalls = [...(message.toolCalls ?? []), call(11, true)];
    flushSync();
    expect(box.top()).toBe(480);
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
