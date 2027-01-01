<script lang="ts">
  /**
   * The main-agent tool-call dock (the redesigned bottom zone, mockup
   * `.dock`): a pure view of `chat.dock.tools`, the store's own row array.
   * Nothing here copies, filters or reorders rows; D6 removal is store-driven
   * (a vanished row plays its fade from a detached copy, never by mutating
   * the store). One shared clock drives every live timer.
   */
  import { DockVanish, dockClock } from './dockTimers.svelte';
  import { DOCK_VISIBLE_ROWS } from './dockLayout';
  import type { ChatState } from './state.svelte';
  import type { DockToolRow } from './state.types';
  import ToolDockRow from './ToolDockRow.svelte';
  import { formatToolArgs } from './toolArgs';

  let { chat }: { chat: ChatState } = $props();

  let collapsed = $state(false);
  let body: HTMLDivElement | undefined = $state();

  const rows = $derived(chat.dock.tools);
  const vanish = new DockVanish<DockToolRow>();

  /**
   * An empty dock renders nothing at all: no head, no zero count. Rows still
   * playing their fade keep the section alive until the fade ends.
   */
  const shown = $derived(rows.length > 0 || vanish.rows.length > 0);

  /** The newest running row, the head's summary subject (mockup `runningTool`). */
  const running = $derived.by(() => {
    for (let i = rows.length - 1; i >= 0; i--) {
      if (rows[i].state === 'running') return rows[i];
    }
    return undefined;
  });

  /** Rows whose state is no longer running, the head's `N finished` count. */
  const finished = $derived(rows.filter((row) => row.state !== 'running').length);

  /** Tick while the dock has rows live; the release clears the interval. */
  $effect(() => {
    if (rows.length === 0) return;
    return dockClock.retain(chat);
  });

  /** Keep a row that just expired as a fading copy for DOCK_FADE_MS. */
  $effect(() => {
    vanish.sync(chat.threadId, rows);
  });

  $effect(() => () => vanish.destroy());

  // The dock body follows its newest row while the reader is at the bottom;
  // scrolling up pauses the follow (same predicate as the mockup's
  // appendWithAutoscroll). Only a newly arrived row may move the viewport: the
  // fade list and a row's expiry never write `scrollTop`.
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

  let seen = 0;
  let seenLast = '';
  $effect(() => {
    const count = rows.length;
    const lastId = count > 0 ? rows[count - 1].id : '';
    const grew = count > seen || (lastId !== '' && lastId !== seenLast);
    seen = count;
    seenLast = lastId;
    const el = body;
    if (!el || !grew || !pinned) return;
    el.scrollTop = el.scrollHeight;
  });
</script>

{#if shown}
<section
  class="dock"
  class:collapsed
  aria-label="Tool calls dock"
  data-testid="tool-calls-dock"
  data-visible-rows={DOCK_VISIBLE_ROWS}
>
  <button
    type="button"
    class="dock-head"
    aria-expanded={!collapsed}
    onclick={() => (collapsed = !collapsed)}
    data-testid="tool-calls-head"
  >
    <span class="dock-icon" aria-hidden="true">
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z" /></svg>
    </span>
    <span class="chev" aria-hidden="true">
      <svg width="9" height="9" viewBox="0 0 9 9" fill="none"><path d="M2.5 1.5l4 3-4 3" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" /></svg>
    </span>
    <span class="dock-title">Tool calls</span>
    <span class="dock-count" data-testid="tool-calls-count">{rows.length}</span>
    <span class="dock-sep"></span>
    <span class="dock-summary" data-testid="tool-calls-summary">{#if running}<b>{running.name}</b> {formatToolArgs(running.args)}{:else if rows.length > 0}{finished} finished{:else}idle{/if}</span>
  </button>
  <div class="dock-body" data-testid="tool-calls-body" bind:this={body}>
    {#each rows as row (row.id)}
      <ToolDockRow {row} />
    {/each}
    {#each vanish.rows as row (row.id)}
      <div class="vanish" data-testid="tool-row-vanish">
        <ToolDockRow {row} />
      </div>
    {/each}
  </div>
</section>
{/if}
