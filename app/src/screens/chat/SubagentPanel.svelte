<script lang="ts">
  /**
   * Subagent status panel (mockup `.sub-row`, design-doc §8.1): fed by
   * `backend://agent_event`, enriched by `delegate_task` `tool_event` frames
   * (the delegation's `subagent_name` label, model and ok flag). Honest
   * states only: running (spinner + live timer), done and error (pills);
   * there is no queued state (the backend never queues a delegation) and no
   * Retry (users never drive subagents directly).
   */
  import type { ChatState, SubagentRow } from './state.svelte';

  let { chat }: { chat: ChatState } = $props();

  let collapsed = $state(false);

  const summary = $derived(chat.subagentSummary);

  /** Ticks every second while at least one row is running, for the timers. */
  let now = $state(Date.now());
  $effect(() => {
    if (!chat.subagentRows.some((r) => r.state === 'running')) return;
    const timer = setInterval(() => (now = Date.now()), 1000);
    return () => clearInterval(timer);
  });

  /** m:ss wall-clock time a row has been running. */
  function elapsed(row: SubagentRow): string {
    const seconds = Math.max(0, Math.floor((now - (row.startedAt ?? now)) / 1000));
    return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
  }

  /** Secondary line: the failure reason on error rows, the model otherwise. */
  function subtitle(row: SubagentRow): string | null {
    if (row.state === 'error' && row.error) return row.error;
    return row.model !== null && row.model !== row.name ? row.model : null;
  }
</script>

{#if chat.subagentRows.length > 0}
  <section class="subagents" class:collapsed aria-label="Subagent activity" data-testid="subagents-panel">
    <button
      type="button"
      class="subagents-toggle"
      aria-expanded={!collapsed}
      onclick={() => (collapsed = !collapsed)}
    >
      <span class="chev" aria-hidden="true">
        <svg width="10" height="10" viewBox="0 0 10 10" fill="none"><path d="M2 3.5l3 3 3-3" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>
      </span>
      Subagents
      <span class="sub-summary" data-testid="subagents-summary">
        <b>{summary.running} running</b> &middot; {summary.done} done &middot; {summary.error} error
      </span>
    </button>
    {#if !collapsed}
      <div class="subagents-body">
        {#each chat.subagentRows as row (row.id ?? row.name)}
          <div class="sub-row" class:is-done={row.state === 'done'} class:is-error={row.state === 'error'} data-state={row.state} data-testid="sub-row">
            {#if row.state === 'running'}
              <span class="spinner" aria-hidden="true"></span>
            {:else if row.state === 'error'}
              <span class="dot dot-err" title="error"></span>
            {:else}
              <span class="dot dot-ok" title="done"></span>
            {/if}
            <span class="sub-name">{row.name}</span>
            {#if subtitle(row) !== null}
              <span class="sub-model">{subtitle(row)}</span>
            {/if}
            <span class="sub-spacer"></span>
            {#if row.state === 'running'}
              <span class="sub-time">{elapsed(row)}</span>
            {/if}
            <span class="sub-state {row.state}">
              {#if row.state === 'running'}<span class="pill-dot" aria-hidden="true"></span>{/if}
              {row.state}
            </span>
          </div>
        {/each}
      </div>
    {/if}
  </section>
{/if}

<style>
  .subagents {
    flex: none;
    max-width: 780px;
    margin: 0 auto var(--sp-2);
    border: 1px solid var(--border);
    border-radius: var(--r-lg);
    background: var(--bg-panel);
    overflow: hidden;
  }

  .subagents-toggle {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    width: 100%;
    padding: 8px 12px;
    font-size: var(--fs-xs);
    font-weight: 600;
    color: var(--text-secondary);
    text-align: left;
    user-select: none;
  }

  .subagents-toggle:hover {
    background: var(--bg-elevated);
  }

  .chev {
    transition: transform 0.15s ease;
    color: var(--text-faint);
    line-height: 0;
  }

  .collapsed .chev {
    transform: rotate(-90deg);
  }

  .sub-summary {
    font-weight: 400;
    color: var(--text-faint);
  }

  .sub-summary b {
    color: var(--text-muted);
    font-weight: 500;
  }

  .subagents-body {
    display: flex;
    flex-direction: column;
    /* The panel is `flex: none`: with the page no longer scrolling, a long
       run list must scroll inside itself or it clips the composer. */
    max-height: 30vh;
    overflow-y: auto;
    overscroll-behavior: contain;
  }

  .sub-row {
    display: flex;
    align-items: center;
    gap: var(--sp-3);
    padding: 7px 12px;
    border-top: 1px solid var(--border);
    font-size: var(--fs-xs);
  }

  .sub-row.is-done,
  .sub-row.is-error {
    opacity: 0.85;
  }

  .sub-name {
    font-family: var(--font-mono);
    font-weight: 600;
    color: var(--text-primary);
    flex: none;
  }

  .sub-model {
    color: var(--text-muted);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .sub-spacer {
    flex: 1;
  }

  .sub-time {
    font-family: var(--font-mono);
    color: var(--text-faint);
    flex: none;
    min-width: 34px;
    text-align: right;
  }

  .sub-state {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    flex: none;
    padding: 2px 9px;
    border-radius: var(--r-full);
    border: 1px solid var(--border-strong);
    font-family: var(--font-mono);
    color: var(--text-muted);
  }

  .sub-state.running {
    color: var(--accent-text);
    border-color: var(--accent-ring);
    background: var(--accent-dim);
  }

  .sub-state.done {
    color: var(--success);
    border-color: var(--success-border);
  }

  .sub-state.error {
    color: var(--danger);
    border-color: var(--danger-border);
    background: var(--danger-bg);
  }

  .pill-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--accent);
  }

  .dot-err {
    background: var(--danger);
  }

  .spinner {
    width: 11px;
    height: 11px;
    flex: none;
    border-radius: 50%;
    border: 2px solid var(--accent-dim);
    border-top-color: var(--accent);
    animation: sub-spin 0.8s linear infinite;
  }

  @keyframes sub-spin {
    to { transform: rotate(360deg); }
  }
</style>
