/**
 * File panes phase 1 integration tests: shell-level coverage of the
 * cross-relaunch paths (layout restore with a file pane, a skipped failing
 * approval, the legacy v1 migration) and of independent chat and file pane
 * reads, mounted on the real ChatScreen over MockTransport. Same conventions
 * as collections.test.ts: shared Svelte runtime + store singletons, every
 * test scripts the full seed set it depends on.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import ChatScreen from '../ChatScreen.svelte';
import { SPLIT_VIEW_STORAGE_KEY, splitView } from './splitView.svelte';
import { resetPaneOwnership } from './paneOwnership';
import { collections } from '../../stores/collections.svelte';
import { transport } from '../../transport';
import type { MockTransport } from '../../transport/mock';
import type { StoredThread } from '../../transport/types';

const mock = () => transport as MockTransport;

function target(): HTMLElement {
  document.body.innerHTML = '';
  const div = document.createElement('div');
  document.body.appendChild(div);
  return div;
}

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

function storedThread(id: string, title: string): StoredThread {
  return {
    id,
    title,
    createdAt: 1_000,
    messages: [{ id: `${id}-m1`, role: 'user', content: 'question' }],
    lastModel: null,
  };
}

function mixedLayout(): Record<string, unknown> {
  return {
    version: 2,
    panes: [
      { kind: 'chat', threadId: 'thread-1' },
      { kind: 'file', path: '/tmp/notes.md' },
    ],
    activeIndex: 0,
    widths: [],
    sidebarCollapsed: false,
  };
}

function seed(threads: Record<string, StoredThread>): void {
  mock()
    .respond('get_connection_state', { state: 'connected', mock: true })
    .respond('get_ready_info', {
      protocolVersion: 1,
      commands: [],
      models: false,
      subagents: false,
      toolEvents: false,
    })
    .respond('get_app_settings', SEED_SETTINGS)
    .respond('thread_list', [])
    .respond('group_list', [])
    .respond('collection_list', [])
    .respond('get_cwd', undefined)
    .respond('thread_save', { id: 't', title: 'x', createdAt: 0, updatedAt: 0, messageCount: 2 })
    .respondWith('thread_load', (raw) => {
      const { threadId } = raw as { threadId: string };
      const stored = threads[threadId];
      if (stored === undefined) throw new Error(`no snapshot for ${threadId}`);
      return stored;
    });
}

function scriptFile(content: string): void {
  mock()
    .respondWith('approve_view_file', (raw) => (raw as { path: string }).path)
    .respond('read_text_file', {
      kind: 'text',
      content,
      truncated: false,
      size: content.length,
      mtime: null,
    });
}

function filePaneEls(): HTMLElement[] {
  return [...document.body.querySelectorAll('[data-testid="file-pane"]')] as HTMLElement[];
}

function chatPaneEls(): HTMLElement[] {
  return [...document.body.querySelectorAll('[data-testid="chat-pane"]')] as HTMLElement[];
}

function commands(name: string): { cmd: string; args: unknown }[] {
  return mock().invocations.filter((i) => i.cmd === name);
}

/** Persist a layout before mount, as a previous session would have left it. */
function persistLayout(layout: Record<string, unknown>): void {
  localStorage.setItem(SPLIT_VIEW_STORAGE_KEY, JSON.stringify(layout));
}

beforeEach(() => {
  mock().reset();
  localStorage.clear();
  splitView.teardown();
  resetPaneOwnership();
  mock().invocations.length = 0;
});

afterEach(() => {
  collections.close();
  resetPaneOwnership();
  splitView.teardown();
});

describe('file panes integration across relaunch', () => {
  it('restores a chat pane and a file pane, approving the file before reading it', async () => {
    persistLayout(mixedLayout());
    seed({ 'thread-1': storedThread('thread-1', 'One') });
    scriptFile('hello from the restored file');

    const instance = mount(ChatScreen, { target: target() });
    flushSync();
    await vi.waitFor(() => {
      expect(filePaneEls()).toHaveLength(1);
    });

    expect(chatPaneEls()).toHaveLength(1);
    expect(filePaneEls()[0].textContent).toContain('hello from the restored file');

    const log = mock().invocations;
    const approveIndex = log.findIndex((i) => i.cmd === 'approve_view_file');
    const readIndex = log.findIndex((i) => i.cmd === 'read_text_file');
    expect(approveIndex).toBeGreaterThanOrEqual(0);
    expect(log[approveIndex].args).toEqual({ path: '/tmp/notes.md' });
    expect(readIndex).toBeGreaterThan(approveIndex);

    unmount(instance);
  });

  it('skips a restored file pane whose approval fails and keeps the chat pane', async () => {
    persistLayout(mixedLayout());
    seed({ 'thread-1': storedThread('thread-1', 'One') });
    mock().respondWith('approve_view_file', () => {
      throw new Error('not found');
    });

    const instance = mount(ChatScreen, { target: target() });
    flushSync();
    await vi.waitFor(() => {
      expect(chatPaneEls()).toHaveLength(1);
    });

    // The chat pane survived the skipped file pane and the file pane never
    // rendered nor read anything.
    expect(filePaneEls()).toHaveLength(0);
    expect(commands('read_text_file')).toHaveLength(0);
    expect(splitView.panes.map((p) => p.kind)).toEqual(['chat']);

    unmount(instance);
  });

  it('migrates a legacy v1 layout to chat panes and rewrites it as v3', async () => {
    persistLayout({
      threadIds: ['thread-1', 'thread-2'],
      activeIndex: 0,
      widths: [],
      sidebarCollapsed: false,
    });
    seed({
      'thread-1': storedThread('thread-1', 'One'),
      'thread-2': storedThread('thread-2', 'Two'),
    });

    const instance = mount(ChatScreen, { target: target() });
    flushSync();
    await vi.waitFor(() => {
      expect(chatPaneEls()).toHaveLength(2);
    });

    expect(filePaneEls()).toHaveLength(0);
    expect(commands('approve_view_file')).toHaveLength(0);

    const raw = localStorage.getItem(SPLIT_VIEW_STORAGE_KEY);
    expect(raw).not.toBeNull();
    const persisted = JSON.parse(raw ?? '{}') as { version?: number; panes?: unknown[] };
    expect(persisted.version).toBe(3);
    expect(persisted.panes).toEqual([
      { kind: 'chat', threadId: 'thread-1' },
      { kind: 'chat', threadId: 'thread-2' },
    ]);

    unmount(instance);
  });

  it('opens a shown file in a pane for the visible thread, approving it before reading', async () => {
    persistLayout({
      version: 3,
      panes: [{ kind: 'chat', threadId: 'thread-x' }],
      activeIndex: 0,
      widths: [],
      sidebarCollapsed: false,
    });
    seed({ 'thread-x': storedThread('thread-x', 'Ex') });
    scriptFile('shown by the tool');

    const instance = mount(ChatScreen, { target: target() });
    flushSync();
    await vi.waitFor(() => {
      expect(chatPaneEls()).toHaveLength(1);
    });
    expect(splitView.paneOfThread('thread-x')).not.toBeNull();

    mock().emit('backend://show_file', { threadId: 'thread-x', path: '/tmp/notes.md' });
    flushSync();
    await vi.waitFor(() => {
      expect(filePaneEls()).toHaveLength(1);
    });
    expect(filePaneEls()[0].textContent).toContain('shown by the tool');

    const log = mock().invocations;
    const approveIndex = log.findIndex(
      (i) => i.cmd === 'approve_view_file' && (i.args as { path: string }).path === '/tmp/notes.md',
    );
    const readIndex = log.findIndex((i) => i.cmd === 'read_text_file');
    expect(approveIndex).toBeGreaterThanOrEqual(0);
    expect(readIndex).toBeGreaterThan(approveIndex);

    unmount(instance);
  });

  it('updates the chat transcript on a delta while the file pane content stays unchanged', async () => {
    persistLayout(mixedLayout());
    seed({ 'thread-1': storedThread('thread-1', 'One') });
    scriptFile('hello from the restored file');
    mock().respond('send_request', { requestId: 'r-delta-1' });

    const instance = mount(ChatScreen, { target: target() });
    flushSync();
    await vi.waitFor(() => {
      expect(filePaneEls()).toHaveLength(1);
      expect(commands('read_text_file')).toHaveLength(1);
    });
    const fileBefore = filePaneEls()[0].textContent;

    // Send a turn in the restored chat pane, then push a delta for its request.
    const input = chatPaneEls()[0].querySelector(
      '[data-testid="composer-input"]',
    ) as HTMLTextAreaElement;
    input.value = 'question';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    (chatPaneEls()[0].querySelector('[data-testid="send-btn"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(commands('send_request')).toHaveLength(1);
    });

    mock().emit('backend://delta', {
      requestId: 'r-delta-1',
      threadId: 'thread-1',
      text: 'streamed answer',
    });
    flushSync();
    await vi.waitFor(() => {
      expect(chatPaneEls()[0].textContent).toContain('streamed answer');
    });

    // The file pane was not touched: same content, still one read total.
    expect(filePaneEls()[0].textContent).toBe(fileBefore);
    expect(commands('read_text_file')).toHaveLength(1);

    unmount(instance);
  });
});
