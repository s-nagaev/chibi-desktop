<script lang="ts">
  /**
   * Thread sidebar (mockup `.sidebar`): list from the threads store, day
   * grouping, new chat, open, delete (inline confirm) and rename (context
   * menu + inline edit). The store owns persistence CRUD; this component
   * only calls it.
   */
  import { onMount } from 'svelte';

  import { threads } from '../../stores/threads.svelte';
  import type { ThreadMeta } from '../../transport/types';
  import type { ChatState } from './state.svelte';
  import StatusBar from './StatusBar.svelte';

  let { chat }: { chat: ChatState } = $props();

  onMount(() => {
    // A failed mount-time refresh (transport not ready, etc.) must not become
    // an unhandled rejection in the webview; the sidebar shows the empty state.
    threads.refresh().catch(() => {});
  });

  interface Group {
    label: string;
    items: ThreadMeta[];
  }

  const groups = $derived.by<Group[]>(() => {
    const today = startOfDay(Date.now());
    const yesterday = today - 86_400_000;
    const buckets: Record<string, ThreadMeta[]> = { Today: [], Yesterday: [], Earlier: [] };
    for (const thread of threads.list) {
      const key = thread.updatedAt >= today
        ? 'Today'
        : thread.updatedAt >= yesterday
          ? 'Yesterday'
          : 'Earlier';
      buckets[key].push(thread);
    }
    return (['Today', 'Yesterday', 'Earlier'] as const)
      .map((label) => ({ label, items: buckets[label] }))
      .filter((group) => group.items.length > 0);
  });

  function startOfDay(ts: number): number {
    const d = new Date(ts);
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  }

  async function open(id: string): Promise<void> {
    await chat.openThread(id);
  }

  // --- Inline delete confirmation -----------------------------------------

  let confirmingId = $state<string | null>(null);

  function askDelete(id: string): void {
    confirmingId = id;
  }

  function cancelDelete(): void {
    confirmingId = null;
  }

  async function remove(id: string): Promise<void> {
    confirmingId = null;
    try {
      await threads.delete(id);
    } catch {
      // Deletion failed (transport error, etc.); keep the row as-is.
      return;
    }
    if (chat.threadId === id) chat.newThread();
  }

  // --- Context menu + inline rename ---------------------------------------

  let menuFor = $state<ThreadMeta | null>(null);
  let menuX = $state(0);
  let menuY = $state(0);
  let editingId = $state<string | null>(null);
  let editValue = $state('');

  function openMenu(thread: ThreadMeta, event: MouseEvent): void {
    menuFor = thread;
    menuX = event.clientX;
    menuY = event.clientY;
  }

  function closeMenu(): void {
    menuFor = null;
  }

  function startRename(thread: ThreadMeta): void {
    closeMenu();
    editingId = thread.id;
    editValue = effectiveTitle(thread);
  }

  function cancelRename(): void {
    editingId = null;
  }

  /**
   * The visible title of a row: the open thread follows the chat state
   * (override-aware), every other row the store entry.
   */
  function effectiveTitle(thread: ThreadMeta): string {
    return thread.id === chat.threadId ? chat.title : thread.title;
  }

  async function commitRename(id: string): Promise<void> {
    // Enter already committed (the input unmounted): the trailing blur of the
    // removal must be a no-op.
    if (editingId !== id) return;
    editingId = null;
    const thread = threads.list.find((t) => t.id === id);
    const title = editValue.trim();
    if (!thread || title === '' || title === effectiveTitle(thread)) return;
    if (id === chat.threadId) {
      await chat.rename(title);
      return;
    }
    try {
      const stored = await threads.load(id);
      await threads.save({ ...stored, title });
    } catch {
      // Transport failure keeps the previous title; nothing to undo locally.
    }
  }

  /** jsdom has no real focus events: focus and select on mount. */
  function autofocus(node: HTMLInputElement): void {
    node.focus();
    node.select();
  }

  function meta(thread: ThreadMeta): string {
    const model = thread.lastModel ? ` \u00b7 ${thread.lastModel}` : '';
    return `${thread.messageCount} messages${model}`;
  }
</script>

<svelte:window
  onpointerdown={(event) => {
    const target = event.target as Element | null;
    if (menuFor !== null && !target?.closest('[data-thread-menu]')) {
      menuFor = null;
    }
    // A pointerdown inside the armed row must not disarm it: pointerdown
    // fires before the click that lands on the confirm/cancel buttons.
    if (target?.closest('[data-confirming]')) return;
    confirmingId = null;
  }}
  onkeydown={(event) => {
    if (event.key !== 'Escape' || editingId !== null) return;
    menuFor = null;
    confirmingId = null;
  }}
/>

<aside class="sidebar" aria-label="Threads">
  <div class="sidebar-header">
    <div class="logo">c</div>
    <div class="app-title">chibi<small>desktop</small></div>
  </div>

  <button type="button" class="new-chat" onclick={() => chat.newThread()} data-testid="new-chat">
    <svg width="14" height="14" viewBox="0 0 14 14" fill="none"><path d="M7 2v10M2 7h10" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>
    New chat
  </button>

  <nav class="thread-scroll">
    {#each groups as group (group.label)}
      <div class="thread-group">{group.label}</div>
      {#each group.items as thread (thread.id)}
        <div class="thread" class:active={thread.id === chat.threadId} data-confirming={confirmingId === thread.id ? 'true' : undefined}>
          <button
            type="button"
            class="thread-open"
            onclick={() => open(thread.id)}
            oncontextmenu={(event) => openMenu(thread, event)}
            data-testid="thread-item"
          >
            {#if editingId === thread.id}
              <input
                class="t-edit"
                data-testid="thread-rename-input"
                bind:value={editValue}
                use:autofocus
                onkeydown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    void commitRename(thread.id);
                  } else if (event.key === 'Escape') {
                    cancelRename();
                  }
                }}
                onblur={() => void commitRename(thread.id)}
              />
            {:else}
              <span class="t-title">{effectiveTitle(thread)}</span>
            {/if}
            <span class="t-meta">{meta(thread)}</span>
          </button>
          {#if confirmingId === thread.id}
            <button
              type="button"
              class="thread-confirm-del"
              title="Delete thread"
              aria-label="Confirm delete thread {thread.title}"
              onclick={() => remove(thread.id)}
              data-testid="thread-delete-confirm"
            >
              <svg width="11" height="11" viewBox="0 0 11 11" fill="none"><path d="M2 5.5h7" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>
            </button>
            <button
              type="button"
              class="thread-cancel-del"
              title="Keep thread"
              aria-label="Cancel delete thread {thread.title}"
              onclick={() => cancelDelete()}
              data-testid="thread-delete-cancel"
            >
              <svg width="11" height="11" viewBox="0 0 11 11" fill="none"><path d="M2 5.5h7M5.5 2v7" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>
            </button>
          {:else}
            <button
              type="button"
              class="thread-delete"
              title="Delete thread"
              aria-label="Delete thread {thread.title}"
              onclick={() => askDelete(thread.id)}
              data-testid="thread-delete"
            >
              <svg width="11" height="11" viewBox="0 0 11 11" fill="none"><path d="M2 2l7 7M9 2l-7 7" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>
            </button>
          {/if}
        </div>
      {/each}
    {/each}
    {#if threads.list.length === 0 && !threads.loading}
      <p class="thread-empty">No saved threads yet.</p>
    {/if}
  </nav>

  <StatusBar />
</aside>

{#if menuFor !== null}
  <div
    class="ctx-menu"
    role="menu"
    data-thread-menu=""
    data-testid="thread-context-menu"
    style="left: {menuX}px; top: {menuY}px;"
  >
    <button
      type="button"
      class="ctx-item"
      role="menuitem"
      onclick={() => menuFor !== null && startRename(menuFor)}
      data-testid="thread-rename-action"
    >
      Rename
    </button>
  </div>
{/if}

<style>
  .sidebar {
    width: var(--sidebar-w);
    flex: none;
    display: flex;
    flex-direction: column;
    background: var(--bg-sidebar);
    border-right: 1px solid var(--border);
    min-height: 0;
  }

  .sidebar-header {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    padding: var(--sp-4);
    padding-bottom: var(--sp-3);
  }

  .logo {
    width: 26px;
    height: 26px;
    flex: none;
    display: grid;
    place-items: center;
    border-radius: 8px;
    background: var(--accent);
    color: var(--accent-ink);
    font-weight: 700;
    font-size: 15px;
  }

  .app-title {
    font-size: var(--fs-lg);
    font-weight: 650;
    letter-spacing: -0.01em;
  }

  .app-title small {
    display: block;
    font-size: var(--fs-xs);
    font-weight: 400;
    color: var(--text-faint);
    letter-spacing: 0;
  }

  .new-chat {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    margin: 0 var(--sp-3) var(--sp-3);
    padding: 9px 12px;
    border: 1px dashed var(--border-strong);
    border-radius: var(--r-md);
    color: var(--text-secondary);
    font-size: var(--fs-sm);
    font-weight: 500;
  }

  .new-chat:hover {
    border-color: var(--accent);
    color: var(--accent-text);
    background: var(--accent-dim);
  }

  .thread-scroll {
    flex: 1;
    overflow-y: auto;
    padding: 0 var(--sp-3);
    min-height: 0;
    overscroll-behavior: contain;
  }

  .thread-group {
    font-size: var(--fs-xs);
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.09em;
    color: var(--text-faint);
    padding: var(--sp-3) var(--sp-2) var(--sp-1);
  }

  .thread {
    display: flex;
    align-items: center;
    border-radius: var(--r-md);
    color: var(--text-secondary);
  }

  .thread:hover {
    background: var(--bg-panel);
    color: var(--text-primary);
  }

  .thread.active {
    background: var(--bg-elevated);
    color: var(--text-primary);
  }

  .thread-open {
    flex: 1;
    min-width: 0;
    text-align: left;
    padding: 8px 10px;
  }

  .thread.active .t-title {
    color: var(--accent-text);
  }

  .t-title {
    display: block;
    font-size: var(--fs-sm);
    font-weight: 500;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .t-edit {
    display: block;
    width: 100%;
    min-width: 0;
    padding: 1px 4px;
    border: 1px solid var(--accent);
    border-radius: var(--r-sm);
    background: var(--bg-elevated);
    color: var(--text-primary);
    font-size: var(--fs-sm);
    font-weight: 500;
  }

  .t-edit:focus {
    outline: none;
  }

  .thread-delete,
  .thread-confirm-del,
  .thread-cancel-del {
    flex: none;
    padding: 6px;
    border-radius: var(--r-sm);
    color: var(--text-faint);
    line-height: 0;
    visibility: hidden;
  }

  .thread:hover .thread-delete,
  .thread.active .thread-delete,
  .thread[data-confirming] .thread-confirm-del,
  .thread[data-confirming] .thread-cancel-del {
    visibility: visible;
  }

  .thread-delete:hover {
    color: var(--danger);
    background: var(--danger-bg);
  }

  .thread-confirm-del {
    color: var(--danger);
  }

  .thread-confirm-del:hover {
    color: var(--danger);
    background: var(--danger-bg);
  }

  .thread-cancel-del:hover {
    color: var(--text-primary);
    background: var(--bg-panel);
  }

  .ctx-menu {
    position: fixed;
    z-index: 60;
    min-width: 120px;
    padding: 4px;
    background: var(--bg-elevated);
    border: 1px solid var(--border-strong);
    border-radius: var(--r-md);
    box-shadow: 0 8px 24px rgb(0 0 0 / 35%);
  }

  .ctx-item {
    display: block;
    width: 100%;
    text-align: left;
    padding: 6px 10px;
    border-radius: var(--r-sm);
    color: var(--text-secondary);
    font-size: var(--fs-sm);
  }

  .ctx-item:hover {
    background: var(--bg-panel);
    color: var(--text-primary);
  }

  .thread-empty {
    padding: var(--sp-3) var(--sp-2);
    font-size: var(--fs-xs);
    color: var(--text-faint);
  }
</style>
