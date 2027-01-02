<script lang="ts">
  /**
   * One tool-call row of the bottom docks, shared by the tools dock (top-level
   * rows) and the subagents dock (nested calls under their subagent row).
   * Display only: every value comes from the dock store row, and the live
   * timer/countdown read the shared dock clock. A row is never copied here.
   */
  import { clockTime, fmtDur } from './dockFormat';
  import { dockClock } from './dockTimers.svelte';
  import type { DockToolRow } from './state.types';
  import { formatToolArgs } from './toolArgs';

  let { row, nested = false }: { row: DockToolRow; nested?: boolean } = $props();

  const dotClass = $derived(
    row.state === 'running'
      ? 'dot-run'
      : row.state === 'error'
        ? 'dot-err'
        : row.state === 'stale'
          ? 'dot-warn'
          : 'dot-ok',
  );

  /** A running row counts up; a terminal one shows its frozen elapsed time. */
  const durationText = $derived(
    row.state === 'running'
      ? fmtDur(dockClock.now - row.startedAt)
      : fmtDur((row.endedAt ?? row.startedAt) - row.startedAt),
  );

  /** A stale row has no accent and no spinner: it is a restored, dead row. */
  const pillClass = $derived(
    row.state === 'running'
      ? 'state-pill running'
      : row.state === 'error'
        ? 'state-pill error'
        : row.state === 'done'
          ? 'state-pill done'
          : 'state-pill',
  );

  /** The failure reason is the hover text on an error row, the state otherwise. */
  const title = $derived(row.state === 'error' && row.resultPreview ? row.resultPreview : row.state);
</script>

<div
  class="trow"
  data-testid="tool-row"
  data-tool-id={row.id}
  data-state={row.state}
  data-nested={nested ? 'true' : undefined}
>
  <span class="dot {dotClass}" title={title}></span>
  <span class="tool-name">{row.name}</span>
  <span class="tool-args">{formatToolArgs(row.args)}</span>
  <span class="t-time">{clockTime(row.startedAt)}</span>
  <span class="t-dur" data-role="dur">{durationText}</span>
  {#if !nested && row.expiresAt !== undefined}
    <span class="t-exp" data-role="exp">disappears in {fmtDur(row.expiresAt - dockClock.now)}</span>
  {/if}
  <span class={pillClass} data-role="pill" title={title}>
    {#if row.state === 'running'}<span class="spinner" aria-hidden="true"></span>{/if}{row.state}
  </span>
</div>
