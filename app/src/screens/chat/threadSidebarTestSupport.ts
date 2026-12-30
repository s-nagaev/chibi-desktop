/**
 * Shared harness for the ThreadSidebar suites: the MockTransport seam, the
 * mount target, the scripted seed set and the DOM probes every test file
 * builds on. Importing this module also registers the file-level mock reset
 * (transport state must not leak between tests); it is not itself a test
 * file: the vite test include pattern counts only files ending in .test.ts.
 */

import { flushSync, mount } from 'svelte';
import { beforeEach, expect, vi } from 'vitest';

import ChatScreen from '../ChatScreen.svelte';
import { SPLIT_VIEW_STORAGE_KEY } from './splitView.svelte';
import { transport } from '../../transport';
import { threads } from '../../stores/threads.svelte';
import type { MockTransport } from '../../transport/mock';
import type { StoredThread, ThreadMeta } from '../../transport/types';

export const mock = () => transport as MockTransport;
beforeEach(() => {
  mock().reset();
});

export function target(): HTMLElement {
  document.body.innerHTML = '';
  // The shell restores the split view layout from persistence at mount; a
  // layout an earlier test left behind would send restore() through its
  // async thread-load path and race the synchronous DOM queries below.
  localStorage.removeItem(SPLIT_VIEW_STORAGE_KEY);
  const div = document.createElement('div');
  document.body.appendChild(div);
  return div;
}

export const SEED_SETTINGS = {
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

export function meta(id: string, messageCount: number): ThreadMeta {
  return { id, title: id, createdAt: 0, updatedAt: 0, messageCount };
}

export function stored(id: string, messages: { id: string; content: string }[]): StoredThread {
  return {
    id,
    title: id,
    createdAt: 0,
    messages: messages.map((m) => ({ ...m, role: 'user' as const })),
  };
}

/**
 * Mount with an empty sidebar projection: the mount-time auto-resume
 * (`openMostRecentThread`) must be a no-op, otherwise it races the test's own
 * thread opens and switches under their feet. The real list is published
 * right after the mount settles.
 */
export function seed(): void {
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
    .respond('thread_save', { ...meta('t', 0), title: 't' })
    .respond('get_cwd', undefined);
}

export async function mountChat(): Promise<ReturnType<typeof mount>> {
  const instance = mount(ChatScreen, { target: target() });
  flushSync();
  // Let the (no-op) startup auto-resume settle before the list lands.
  await new Promise((resolve) => setTimeout(resolve, 0));
  flushSync();
  return instance;
}

export function row(id: string): HTMLElement {
  const item = [...document.body.querySelectorAll('[data-testid="thread-item"]')].find(
    (n) => n.textContent?.includes(id) ?? false,
  );
  expect(item, `row for ${id}`).toBeDefined();
  return item as HTMLElement;
}

export function rowContainer(id: string): HTMLElement {
  // The flags live on the row wrapper, a sibling of the open button.
  return row(id).closest('.thread') as HTMLElement;
}

export async function openThread(id: string, snapshot: StoredThread): Promise<void> {
  mock().respond('thread_load', snapshot);
  await vi.waitFor(() => expect(row(id)).toBeDefined());
  // `openThread` closes with a get_cwd; the increment is the honest "the
  // switch has settled" signal (the title may already show the id).
  const opens = mock().invocations.filter((i) => i.cmd === 'get_cwd').length;
  row(id).click();
  await vi.waitFor(() => {
    expect(mock().invocations.filter((i) => i.cmd === 'get_cwd').length).toBeGreaterThan(opens);
  });
}

export async function send(prompt: string, requestId: string): Promise<void> {
  const input = document.body.querySelector('[data-testid="composer-input"]') as HTMLTextAreaElement;
  input.value = prompt;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  flushSync();
  mock().respond('send_request', { requestId });
  (document.body.querySelector('[data-testid="send-btn"]') as HTMLButtonElement).click();
  await vi.waitFor(() => {
    expect(mock().invocations.some((i) => i.cmd === 'send_request')).toBe(true);
  });
  // The pending correlation registers when the ack resolves; the streaming
  // pill is the observable that the turn is fully in flight.
  await vi.waitFor(() => {
    expect(document.body.querySelector('[data-testid="generating-pill"]')).not.toBeNull();
  });
  flushSync();
}

/** Re-script the sidebar projection and force the refresh the store would do. */
export async function republish(threadList: ThreadMeta[]): Promise<void> {
  mock().respond('thread_list', threadList);
  await threads.refresh();
  flushSync();
}
