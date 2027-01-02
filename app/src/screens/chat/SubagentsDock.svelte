<script lang="ts">
  /**
   * The subagents dock (mockup `.dock` with `.srow-group` rows): a pure view
   * of `chat.dock.subs`, the store's own row array. Each row carries its
   * permanent `#sa-xxxx` tag, the parsed task line, the delegated model, a
   * live timer, the countdown and the state pill; the subagent's tool calls
   * nest under their own row. A vanished row plays its fade from a detached
   * copy handed over by the store-driven `DockVanish` (D6).
   */
  import { fmtDur } from './dockFormat';
  import { DOCK_VISIBLE_ROWS } from './dockLayout';
  import { DockVanish, dockClock } from './dockTimers.svelte';
  import type { ChatState } from './state.svelte';
  import type { DockRowState, DockSubRow } from './state.types';
  import ToolDockRow from './ToolDockRow.svelte';

  let { chat }: { chat: ChatState } = $props();

  let collapsed = $state(false);
  let body: HTMLDivElement | undefined = $state();

  const subs = $derived(chat.dock.subs);
  const vanish = new DockVanish<DockSubRow>();

  /**
   * An empty dock renders nothing at all: no head, no zero counts. Rows still
   * playing their fade keep the section alive until the fade ends.
   */
  const shown = $derived(subs.length > 0 || vanish.rows.length > 0);

  /** Head summary: the mockup's `R running · D done · E err`, plus stale. */
  const summary = $derived.by(() => {
    let running = 0;
    let done = 0;
    let err = 0;
    let stale = 0;
    for (const sub of subs) {
      if (sub.state === 'running') running += 1;
      else if (sub.state === 'done') done += 1;
      else if (sub.state === 'error') err += 1;
      else stale += 1;
    }
    const base = `${running} running \u00b7 ${done} done \u00b7 ${err} err`;
    return stale > 0 ? `${base} \u00b7 ${stale} stale` : base;
  });

  function dotClass(state: DockRowState): string {
    if (state === 'running') return 'dot-run';
    if (state === 'error') return 'dot-err';
    if (state === 'stale') return 'dot-warn';
    return 'dot-ok';
  }

  /** A stale row has no accent and no spinner: it is a restored, dead row. */
  function pillClass(state: DockRowState): string {
    if (state === 'running') return 'state-pill running';
    if (state === 'error') return 'state-pill error';
    if (state === 'done') return 'state-pill done';
    return 'state-pill';
  }

  /** Running rows count up; a terminal row keeps its frozen elapsed time. */
  function durationText(sub: DockSubRow): string {
    if (sub.state === 'running') return fmtDur(dockClock.now - sub.startedAt);
    return fmtDur((sub.endedAt ?? sub.startedAt) - sub.startedAt);
  }

  /** The task line, or the short failure reason on an error row. */
  function taskLine(sub: DockSubRow): string {
    if (sub.state === 'error' && sub.error) return sub.error;
    return sub.task ?? '';
  }

  /** Hover text: the failure reason on an error row, the state otherwise. */
  function title(sub: DockSubRow): string {
    if (sub.state === 'error' && sub.error) return sub.error;
    return sub.state;
  }

  /** Tick while the dock has subagent rows live; the release clears it. */
  $effect(() => {
    if (subs.length === 0) return;
    return dockClock.retain(chat);
  });

  /** Keep a row that just expired as a fading copy for DOCK_FADE_MS. */
  $effect(() => {
    vanish.sync(chat.threadId, subs);
  });

  $effect(() => () => vanish.destroy());

  // The dock body follows the newest subagent row and the newest nested call
  // while the reader is at the bottom; scrolling up pauses the follow (the
  // mockup's appendWithAutoscroll predicate). The fade list never scrolls.
  let pinned = $state(true);

  function atBottom(el: HTMLElement): boolean {
    return el.scrollTop + el.clientHeight >= el.scrollHeight - 4;
  }

  $effect(() => {
    const el = body;
    if (!el) return;
    // A fresh body starts pinned: its newest row is the reading position until
    // the reader scrolls away from it.
    pinned = true;
    const onScroll = (): void => {
      pinned = atBottom(el);
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => el.removeEventListener('scroll', onScroll);
  });

  let seenSubs = 0;
  let seenSubId = '';
  let seenCalls = 0;
  let seenCallId = '';
  $effect(() => {
    const count = subs.length;
    const lastSubId = count > 0 ? subs[count - 1].id : '';
    let calls = 0;
    let lastCallId = '';
    for (const sub of subs) {
      calls += sub.calls.length;
      for (const call of sub.calls) lastCallId = call.id;
    }
    const grew =
      count > seenSubs ||
      (lastSubId !== '' && lastSubId !== seenSubId) ||
      calls > seenCalls ||
      (lastCallId !== '' && lastCallId !== seenCallId);
    seenSubs = count;
    seenSubId = lastSubId;
    seenCalls = calls;
    seenCallId = lastCallId;
    const el = body;
    if (!el || !grew || !pinned) return;
    el.scrollTop = el.scrollHeight;
  });

</script>

{#snippet subGroupMarkup(sub: DockSubRow, fading: boolean)}
  <div
    class="srow-group"
    class:vanish={fading}
    data-testid={fading ? 'subagent-row-vanish' : 'subagent-row-group'}
    data-sub-id={sub.id}
  >
    <div class="srow" data-testid="subagent-row" data-state={sub.state}>
      <span class="dot {dotClass(sub.state)}" title={title(sub)}></span>
      <span class="sub-name">{sub.name}</span>
      <span class="sub-id">#{sub.tag}</span>
      <span class="sub-task">{taskLine(sub)}</span>
      {#if sub.model}<span class="sub-model">{sub.model}</span>{/if}
      <span class="sub-time" data-role="dur">{durationText(sub)}</span>
      {#if sub.expiresAt !== undefined}
        <span class="t-exp" data-role="exp">disappears in {fmtDur(sub.expiresAt - dockClock.now)}</span>
      {/if}
      <span class={pillClass(sub.state)} data-role="pill" title={title(sub)}>
        {#if sub.state === 'running'}<span class="spinner" aria-hidden="true"></span>{/if}{sub.state}
      </span>
    </div>
    {#if sub.calls.length > 0}
      <div class="nested" data-testid="subagent-calls">
        {#each sub.calls as call (call.id)}<ToolDockRow row={call} nested />{/each}
      </div>
    {/if}
  </div>
{/snippet}

{#if shown}
<section
  class="dock"
  class:collapsed
  aria-label="Subagents dock"
  data-testid="subagents-dock"
  data-visible-rows={DOCK_VISIBLE_ROWS}
>
  <button
    type="button"
    class="dock-head"
    aria-expanded={!collapsed}
    onclick={() => (collapsed = !collapsed)}
    data-testid="subagents-head"
  >
    <span class="dock-icon" aria-hidden="true">
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" /><circle cx="9" cy="7" r="4" /><path d="M23 21v-2a4 4 0 0 0-3-3.87" /><path d="M16 3.13a4 4 0 0 1 0 7.75" /></svg>
    </span>
    <span class="chev" aria-hidden="true">
      <svg width="9" height="9" viewBox="0 0 9 9" fill="none"><path d="M2.5 1.5l4 3-4 3" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" /></svg>
    </span>
    <span class="dock-title">Subagents</span>
    <span class="dock-count" data-testid="subagents-count">{subs.length}</span>
    <span class="dock-sep"></span>
    <span class="dock-summary" data-testid="subagents-summary">{summary}</span>
  </button>
  <div class="dock-body" data-testid="subagents-body" bind:this={body}>
    {#each subs as sub (sub.id)}
      {@render subGroupMarkup(sub, false)}
    {/each}
    {#each vanish.rows as sub (sub.id)}
      {@render subGroupMarkup(sub, true)}
    {/each}
  </div>
</section>
{/if}
