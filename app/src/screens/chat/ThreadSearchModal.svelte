<script lang="ts">
  /**
   * Thread search modal (roadmap item 2): client-local filter over the
   * threads store, nothing on the wire. Titles filter instantly against the
   * loaded list; the message bodies are searched by the local `thread_search`
   * command a moment after typing stops. Same modal language as
   * ConfirmDialog (scrim backdrop + centered panel), results grouped by age
   * exactly like the sidebar. A result click opens the thread via
   * `openThread` and closes the modal; Escape and a backdrop click just
   * close.
   */
  import { groupThreadsByAge } from '../../stores/groupThreads';
  import { threads } from '../../stores/threads.svelte';
  import { transport } from '../../transport';
  import type { ThreadHit } from '../../transport/types';
  import type { ChatState } from './state.svelte';
  import { splitView } from './splitView.svelte';
  import { filterThreadsByTitle, formatRelativeAge, mergeSearchResults } from './searchThreads';

  /** Typing pause before the local content search runs. */
  const SEARCH_DEBOUNCE_MS = 250;

  let { chat, onclose }: { chat: ChatState; onclose: () => void } = $props();

  let query = $state('');
  /** Content hits of the query the local search last answered. */
  let contentHits = $state<ThreadHit[]>([]);

  const results = $derived(
    mergeSearchResults(filterThreadsByTitle(threads.list, query), contentHits),
  );
  const groups = $derived(groupThreadsByAge(results));

  /**
   * Debounced content search. Title filtering above stays instant; the local
   * search answers shortly after typing stops. Each run takes a token, and a
   * response only lands while its token is the newest and its query still
   * matches what is typed, so an out-of-order answer can never replace fresher
   * results. A failed search leaves the title matches standing.
   */
  let searchToken = 0;

  $effect(() => {
    const current = query.trim();
    const token = ++searchToken;
    if (current === '') {
      contentHits = [];
      return;
    }
    const timer = setTimeout(() => {
      void (async () => {
        try {
          const hits = await transport.invoke('thread_search', { query: current });
          if (token === searchToken && query.trim() === current) contentHits = hits;
        } catch {
          // A failed or unanswered search must never break the modal or the
          // title results; the rows already on screen simply stay.
        }
      })();
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  });

  async function open(threadId: string): Promise<void> {
    try {
      // Route through the split view when panes exist: the thread opens in
      // the active chat pane, the nearest chat pane, or a new chat pane when
      // the layout has no chat at all (a sidebar over a lone collection
      // pane). A standalone mounted sidebar keeps using its own chat.
      if (splitView.panes.length > 0) {
        await splitView.openInActivePane(threadId);
      } else {
        await chat.openThread(threadId);
      }
    } catch {
      // A broken snapshot keeps the modal open so the user can pick another.
      return;
    }
    onclose();
  }

  /** jsdom has no real focus events: focus and select on mount. */
  function autofocus(node: HTMLInputElement): void {
    node.focus();
    node.select();
  }
</script>

<svelte:window
  onkeydown={(event) => {
    if (event.key === 'Escape') onclose();
  }}
/>

<div
  class="search-backdrop"
  data-testid="search-backdrop"
  role="presentation"
  onclick={(event) => {
    if (event.currentTarget === event.target) onclose();
  }}
  onkeydown={(event) => {
    if (event.key === 'Escape') onclose();
  }}
>
  <div class="search-modal" role="dialog" aria-modal="true" aria-label="Search threads">
    <input
      class="search-input"
      type="text"
      placeholder="Search threads…"
      aria-label="Search threads"
      bind:value={query}
      use:autofocus
      data-testid="search-input"
    />
    <div class="search-results">
      {#each groups as group (group.key)}
        <div class="search-group">{group.label}</div>
        {#each group.threads as thread (thread.id)}
          <button
            type="button"
            class="search-result"
            onclick={() => void open(thread.id)}
            data-testid="search-result"
          >
            <span class="r-main">
              <span class="r-title">{thread.title}</span>
              {#if thread.snippet}
                <span class="r-snippet" data-testid="search-snippet">{thread.snippet}</span>
              {/if}
            </span>
            <span class="r-age">{formatRelativeAge(thread.updatedAt)}</span>
          </button>
        {/each}
      {/each}
      {#if results.length === 0}
        <p class="search-empty" data-testid="search-empty">
          {query.trim() === '' ? 'No saved threads yet.' : `No threads match "${query.trim()}".`}
        </p>
      {/if}
    </div>
  </div>
</div>

<style>
  .search-backdrop {
    position: fixed;
    inset: 0;
    z-index: 70;
    display: grid;
    place-items: start center;
    padding-top: 12vh;
    background: var(--scrim);
    animation: search-backdrop-in 0.12s ease;
  }

  .search-modal {
    width: min(480px, calc(100vw - 48px));
    max-height: 60vh;
    display: flex;
    flex-direction: column;
    background: var(--bg-panel);
    border: 1px solid var(--border-strong);
    border-radius: var(--r-lg);
    box-shadow: var(--shadow-pop);
    animation: search-modal-in 0.12s ease;
    overflow: hidden;
  }

  @keyframes search-backdrop-in {
    from {
      opacity: 0;
    }
  }

  @keyframes search-modal-in {
    from {
      opacity: 0;
      transform: translateY(6px) scale(0.97);
    }
  }

  .search-input {
    flex: none;
    margin: var(--sp-3);
    padding: 8px 12px;
    border: 1px solid var(--border-strong);
    border-radius: var(--r-md);
    background: var(--bg-elevated);
    color: var(--text-primary);
    font-size: var(--fs-md);
  }

  .search-input:focus {
    outline: none;
    border-color: var(--accent);
  }

  .search-results {
    flex: 1;
    overflow-y: auto;
    padding: 0 var(--sp-3) var(--sp-3);
    min-height: 0;
    overscroll-behavior: contain;
  }

  .search-group {
    font-size: var(--fs-xs);
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.09em;
    color: var(--text-faint);
    padding: var(--sp-2) var(--sp-2) var(--sp-1);
  }

  .search-result {
    display: flex;
    align-items: baseline;
    gap: var(--sp-2);
    width: 100%;
    text-align: left;
    padding: 8px 10px;
    border-radius: var(--r-md);
    color: var(--text-secondary);
  }

  .search-result:hover {
    background: var(--bg-panel);
    color: var(--text-primary);
  }

  .r-main {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .r-title {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: var(--fs-sm);
    font-weight: 500;
  }

  /* Content match excerpt (roadmap item 2): a muted second line, same
     ellipsis discipline as the title. */
  .r-snippet {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: var(--fs-xs);
    color: var(--text-faint);
  }

  .r-age {
    flex: none;
    font-size: var(--fs-xs);
    color: var(--text-faint);
  }

  .search-empty {
    padding: var(--sp-3) var(--sp-2);
    font-size: var(--fs-sm);
    color: var(--text-faint);
  }
</style>
