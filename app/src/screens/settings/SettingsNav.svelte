<script lang="ts">
  /**
   * Settings nav rail: the global search box, the app-level links and one
   * link per backend dotenv section with its visible-row chip. The nav owns
   * the scroll behaviour (anchor scroll and the keep-matches-on-screen
   * follow during a global search); the screen drives deep links through the
   * exported `scrollToSection` handle.
   */
  import type { SettingsModel } from './model.svelte';
  import { SECTIONS } from './registry';
  import { navCount, sectionVisible as isSectionVisible, visibleRowCount } from './settingsActions';

  interface Props {
    model: SettingsModel;
    /** Per-section filter strings (owned by the screen, bound by the sections). */
    filters: Record<string, string>;
    /** Global search query (bound by the search input here). */
    globalQuery?: string;
  }

  let { model, filters, globalQuery = $bindable('') }: Props = $props();

  let activeNav = $state('sec-backend');

  const hasQuery = $derived(globalQuery.trim() !== '');
  const totalMatches = $derived(
    SECTIONS.reduce((n, s) => n + visibleRowCount(s, globalQuery, filters[s.id] ?? '', model), 0),
  );

  /** Scroll one section into view and mark its nav link active. */
  export function scrollToSection(id: string): void {
    activeNav = id;
    document.getElementById(id)?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
  }

  function sectionShown(s: (typeof SECTIONS)[number]): boolean {
    return isSectionVisible(s, globalQuery, filters[s.id] ?? '', model);
  }

  // While a global search is active, keep the first section with visible rows
  // on screen so matches are never left off-viewport.
  let followedSection = '';
  $effect(() => {
    if (!hasQuery) {
      followedSection = '';
      return;
    }
    const first = SECTIONS.find((s) => visibleRowCount(s, globalQuery, filters[s.id] ?? '', model) > 0);
    if (first && first.id !== followedSection) {
      followedSection = first.id;
      scrollToSection(`sec-${first.id}`);
    }
  });
</script>

<nav class="settings-nav" aria-label="Settings sections">
  <div class="nav-search">
    <div class="global-search">
      <svg width="12" height="12" viewBox="0 0 14 14" fill="none" aria-hidden="true"><circle cx="6" cy="6" r="4.2" stroke="currentColor" stroke-width="1.3"/><path d="M9.2 9.2l3 3" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>
      <input
        class="text-input"
        type="text"
        spellcheck="false"
        placeholder="Search all settings…"
        aria-label="Search all settings"
        data-testid="global-search"
        bind:value={globalQuery}
        onkeydown={(e) => {
          if (e.key === 'Escape') {
            globalQuery = '';
            e.currentTarget.blur();
          }
        }}
      />
      {#if globalQuery !== ''}
        <button type="button" class="clear-btn" aria-label="Clear search" data-testid="clear-global-search" onclick={() => (globalQuery = '')}>✕</button>
      {/if}
    </div>
    {#if hasQuery}
      <div class="global-search-meta" data-testid="global-search-meta">
        {#if totalMatches > 0}
          <span class="nav-count">{totalMatches}</span> matching keys
        {:else}
          <span data-testid="global-no-matches">No matches</span>
        {/if}
      </div>
    {/if}
  </div>
  <div>
    <div class="nav-group-title">Application</div>
    <button type="button" class="nav-link" class:active={activeNav === 'sec-backend'} onclick={() => scrollToSection('sec-backend')}>Backend runtime</button>
    <button type="button" class="nav-link" class:active={activeNav === 'sec-appearance'} onclick={() => scrollToSection('sec-appearance')}>Appearance</button>
    <button type="button" class="nav-link" class:active={activeNav === 'sec-voice'} onclick={() => scrollToSection('sec-voice')}>Voice</button>
    <button type="button" class="nav-link" class:active={activeNav === 'sec-about'} onclick={() => scrollToSection('sec-about')}>About</button>
  </div>
  <div>
    <div class="nav-group-title">Backend settings</div>
    {#each SECTIONS as s (s.id)}
      {#if sectionShown(s)}
        <button type="button" class="nav-link" class:active={activeNav === `sec-${s.id}`} onclick={() => scrollToSection(`sec-${s.id}`)}>
          <span>{s.title}</span>
          <span class="nav-count">{navCount(s, globalQuery, filters[s.id] ?? '', model)}</span>
        </button>
      {/if}
    {/each}
  </div>
</nav>

<style>
  .global-search {
    position: relative;
  }
  .global-search svg {
    position: absolute;
    left: 10px;
    top: 50%;
    transform: translateY(-50%);
    color: var(--text-faint);
    pointer-events: none;
  }
  .global-search .text-input {
    width: 100%;
    padding-left: 30px;
    padding-right: 28px;
  }
  .global-search .clear-btn {
    position: absolute;
    right: 5px;
    top: 50%;
    transform: translateY(-50%);
    padding: 2px 6px;
    font-size: 11px;
    line-height: 1;
    color: var(--text-faint);
    border-radius: var(--r-sm);
  }
  .global-search .clear-btn:hover {
    color: var(--text-primary);
    background: var(--bg-elevated);
  }
  .nav-search {
    display: flex;
    flex-direction: column;
    gap: 4px;
    margin-bottom: -4px;
  }
  .global-search-meta {
    display: flex;
    align-items: baseline;
    gap: 5px;
    font-size: 10px;
    color: var(--text-secondary);
    padding: 0 10px;
  }
  .global-search-meta .nav-count {
    font-size: 11px;
    color: var(--accent-text);
  }

  .settings-nav {
    position: sticky;
    top: calc(var(--topbar-h) + var(--sp-4));
    display: flex;
    flex-direction: column;
    gap: var(--sp-4);
  }
  .nav-group-title {
    font-size: 10px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.09em;
    color: var(--text-faint);
    padding: 0 10px;
    margin-bottom: 4px;
  }
  .nav-link {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--sp-2);
    padding: 5px 10px;
    border-radius: var(--r-md);
    font-size: var(--fs-sm);
    color: var(--text-secondary);
    width: 100%;
    text-align: left;
  }
  .nav-link:hover {
    background: var(--bg-elevated);
    color: var(--text-primary);
  }
  .nav-link.active {
    background: var(--bg-elevated);
    color: var(--text-primary);
  }
  .nav-count {
    font-family: var(--font-mono);
    font-size: 10px;
    color: var(--text-faint);
  }
  .nav-link.active .nav-count {
    color: var(--accent-text);
  }

  @media (max-width: 900px) {
    .settings-nav {
      display: none;
    }
  }
</style>
