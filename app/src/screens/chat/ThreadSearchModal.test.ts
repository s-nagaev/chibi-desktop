import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { transport } from '../../transport';
import type { MockTransport } from '../../transport/mock';
import type { ThreadMeta } from '../../transport/types';
import type { ChatState } from './state.svelte';
import ThreadSidebar from './ThreadSidebar.svelte';

// Same conventions as ChatScreen.test.ts: shared Svelte runtime + store
// singletons, scripted MockTransport replies. The sidebar is mounted directly
// with a chat-state stub; the search modal only touches `openThread`.
const mock = () => transport as MockTransport;

const DAY = 86_400_000;
const NOW = Date.now();

function meta(id: string, title: string, ageDays: number): ThreadMeta {
  return {
    id,
    title,
    createdAt: NOW - ageDays * DAY,
    updatedAt: NOW - ageDays * DAY,
    messageCount: 2,
  };
}

const THREAD_LIST: ThreadMeta[] = [
  meta('t-today', 'Bridge refactor plan', 0),
  meta('t-week', 'Cycling route notes', 3),
  meta('t-old', 'Old bridge design', 30),
];

function seed(list: ThreadMeta[] = THREAD_LIST): void {
  mock().respond('thread_list', list);
}

function makeChat(): ChatState {
  return {
    threadId: '',
    title: 'New chat',
    forking: false,
    openThread: vi.fn(async () => {}),
    newThread: vi.fn(),
    fork: vi.fn(),
    rename: vi.fn(),
  } as unknown as ChatState;
}

let instance: ReturnType<typeof mount> | null = null;

async function mountSidebar(chat: ChatState = makeChat()): Promise<ChatState> {
  seed();
  document.body.innerHTML = '';
  const div = document.createElement('div');
  document.body.appendChild(div);
  instance = mount(ThreadSidebar, { target: div, props: { chat } });
  flushSync();
  await vi.waitFor(() => {
    expect(document.body.querySelectorAll('[data-testid="thread-item"]').length).toBe(
      THREAD_LIST.length,
    );
  });
  return chat;
}

function openSearch(): void {
  (document.body.querySelector('[data-testid="search-threads"]') as HTMLButtonElement).click();
  flushSync();
}

function searchInput(): HTMLInputElement {
  return document.body.querySelector('[data-testid="search-input"]') as HTMLInputElement;
}

function searchResults(): Element[] {
  return [...document.body.querySelectorAll('[data-testid="search-result"]')];
}

function backdrop(): Element | null {
  return document.body.querySelector('[data-testid="search-backdrop"]');
}

function type(query: string): void {
  const input = searchInput();
  input.value = query;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  flushSync();
}

afterEach(() => {
  if (instance !== null) {
    unmount(instance);
    instance = null;
  }
});

describe('thread search modal', () => {
  it('opens from the sidebar button, focuses the input and lists all threads', async () => {
    await mountSidebar();
    openSearch();

    expect(backdrop()).not.toBeNull();
    expect(document.activeElement).toBe(searchInput());
    expect(searchResults().length).toBe(3);
    // Results are grouped like the sidebar.
    expect([...document.body.querySelectorAll('.search-group')].map((g) => g.textContent)).toEqual([
      'Today',
      'Previous 7 days',
      'Older',
    ]);
  });

  it('opens with the global / shortcut but not while typing in an input', async () => {
    await mountSidebar();

    window.dispatchEvent(new KeyboardEvent('keydown', { key: '/' }));
    flushSync();
    expect(backdrop()).not.toBeNull();

    (window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
    flushSync();
    expect(backdrop()).toBeNull();

    const field = document.createElement('input');
    document.body.appendChild(field);
    field.dispatchEvent(new KeyboardEvent('keydown', { key: '/', bubbles: true }));
    flushSync();
    expect(backdrop()).toBeNull();
  });

  it('filters by a case-insensitive title substring', async () => {
    await mountSidebar();
    openSearch();

    type('BRIDGE');
    expect(searchResults().length).toBe(2);
    expect(searchResults()[0].textContent).toContain('Bridge refactor plan');
    expect(searchResults()[1].textContent).toContain('Old bridge design');

    type('cycling');
    expect(searchResults().length).toBe(1);
    expect(searchResults()[0].textContent).toContain('Cycling route notes');
  });

  it('shows the empty state when nothing matches', async () => {
    await mountSidebar();
    openSearch();

    type('kubernetes');
    expect(searchResults().length).toBe(0);
    expect(document.body.querySelector('[data-testid="search-empty"]')?.textContent).toContain(
      'No threads match',
    );
  });

  it('opens the clicked thread through openThread and closes the modal', async () => {
    const chat = await mountSidebar();
    openSearch();

    type('design');
    (searchResults()[0] as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(chat.openThread).toHaveBeenCalledWith('t-old');
      expect(backdrop()).toBeNull();
    });
  });

  it('closes on Escape', async () => {
    await mountSidebar();
    openSearch();
    expect(backdrop()).not.toBeNull();

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    flushSync();
    expect(backdrop()).toBeNull();
  });

  it('closes on a backdrop click but not on a click inside the panel', async () => {
    await mountSidebar();
    openSearch();

    (backdrop() as HTMLElement).click();
    flushSync();
    expect(backdrop()).toBeNull();

    openSearch();
    searchInput().click();
    flushSync();
    expect(backdrop()).not.toBeNull();
  });
});
