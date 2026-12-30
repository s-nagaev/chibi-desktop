/**
 * Shared harness for the collections suites: the MockTransport seam, the mount
 * target, the scripted seed set and the store cleanup hooks every test file
 * builds on. Importing this module registers the file-level mock reset and the
 * per-test cleanup (transport state and the collections store must not leak
 * between tests); it is not a test file, the vite test include pattern counts
 * only files ending in .test.ts.
 */

import { flushSync, mount } from 'svelte';
import { afterEach, beforeEach, expect, vi } from 'vitest';

import ChatScreen from '../ChatScreen.svelte';
import { SPLIT_VIEW_STORAGE_KEY } from './splitView.svelte';
import { resetPaneOwnership } from './paneOwnership';
import { transport } from '../../transport';
import { collections } from '../../stores/collections.svelte';
import type { MockTransport } from '../../transport/mock';
import type { CollectionMeta, StoredCollection } from '../../transport/types';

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

export const META: CollectionMeta = {
  id: 'col-1',
  title: 'Reads',
  createdAt: 10,
  updatedAt: 20,
  entryCount: 1,
};

export const STORED: StoredCollection = {
  id: 'col-1',
  title: 'Reads',
  createdAt: 10,
  updatedAt: 20,
  messages: [
    {
      id: 'e1',
      forwardedAt: 30,
      sourceThreadId: 'thread-a',
      sourceThreadTitle: 'Chat A',
      provenance: 'agent',
      message: {
        id: 'm1',
        role: 'assistant',
        content: 'Forwarded answer',
        createdAt: 25,
      },
    },
  ],
};

export function seedCollections(): void {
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
    .respond('collection_list', [META])
    .respond('collection_load', STORED)
    .respond('collection_save', META)
    .respond('thread_save', { id: 't', title: 'x', createdAt: 0, updatedAt: 0, messageCount: 2 })
    .respond('get_cwd', undefined);
}

export async function mountChat(): Promise<ReturnType<typeof mount>> {
  const instance = mount(ChatScreen, { target: target() });
  flushSync();
  await vi.waitFor(() => {
    expect(document.body.querySelector('[data-testid="collection-item"]')).not.toBeNull();
  });
  return instance;
}

afterEach(() => {
  collections.close();
  collections.resetRevisions();
  resetPaneOwnership();
  vi.restoreAllMocks();
});
