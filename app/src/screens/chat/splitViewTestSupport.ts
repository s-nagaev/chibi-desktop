import { beforeEach, expect } from 'vitest';

import { transport } from '../../transport';
import type { MockTransport } from '../../transport/mock';
import type { StoredThread } from '../../transport/types';
import {
  SPLIT_VIEW_STORAGE_KEY,
  SplitViewStore,
  type ViewPane,
} from './splitView.svelte';
import { resetPaneOwnership } from './paneOwnership';

export const mock = () => transport as MockTransport;

export const READY_SEED = {
  protocolVersion: 1,
  commands: [],
  models: false,
  subagents: false,
  toolEvents: false,
};

export function storedThread(id: string, title: string): StoredThread {
  return {
    id,
    title,
    createdAt: 1_000,
    messages: [{ id: `${id}-m1`, role: 'user', content: 'question' }],
    lastModel: null,
  };
}

export function seedThreads(threadsById: Record<string, StoredThread>): void {
  mock()
    .respond('get_ready_info', READY_SEED)
    .respond('get_cwd', undefined)
    .respond('thread_list', [])
    .respondWith('thread_load', (raw) => {
      const args = raw as { threadId: string };
      const stored = threadsById[args.threadId];
      if (!stored) throw new Error(`no snapshot for ${args.threadId}`);
      return stored;
    })
    .respondWith('thread_save', (raw) => {
      const args = raw as { thread: StoredThread };
      return {
        id: args.thread.id,
        title: args.thread.title,
        createdAt: args.thread.createdAt ?? 0,
        updatedAt: Date.now(),
        messageCount: args.thread.messages.length,
      };
    });
}

/** The thread id of a chat pane; '' for a file pane (it has no thread). */
export function chatId(pane: ViewPane): string {
  return pane.kind === 'chat' ? pane.chat.threadId : '';
}

/** The thread id the store's active pane shows; '' for a file pane. */
export function activeThreadId(store: SplitViewStore): string {
  const pane = store.activePane;
  return pane !== null && pane.kind === 'chat' ? pane.chat.threadId : '';
}

/** The collection id of a pane; '' for a chat or file pane. */
export function collectionIdOf(pane: ViewPane | null | undefined): string {
  return pane !== null && pane !== undefined && pane.kind === 'collection'
    ? pane.collectionId
    : '';
}

/** A fresh store restored against an empty persistence (one blank pane). */
export async function blankStore(threadsById: Record<string, StoredThread> = {}): Promise<SplitViewStore> {
  seedThreads(threadsById);
  const store = new SplitViewStore(transport);
  await store.restore();
  return store;
}

export function persistedData(): {
  version: number;
  panes: { kind: string; threadId?: string; path?: string; collectionId?: string }[];
  activeIndex: number;
  widths: number[];
  sidebarCollapsed: boolean;
} {
  const raw = localStorage.getItem(SPLIT_VIEW_STORAGE_KEY);
  expect(raw).not.toBeNull();
  return JSON.parse(raw as string);
}

beforeEach(() => {
  mock().reset();
  resetPaneOwnership();
  localStorage.clear();
});
