<script lang="ts">
  /**
   * One backend dotenv settings section (`SectionDef`-driven): the section
   * head with its key count chip and key filter, the card with the provider
   * group dividers and one `SettingsRow` per visible key, and the no-match
   * note when the section filter empties the card.
   */
  import type { SettingsModel } from './model.svelte';
  import type { SectionDef } from './registry';
  import SettingsRow from './SettingsRow.svelte';
  import {
    providerDefCount,
    providerSetCount,
    rowHidden,
    sectionKeys,
    showProviderDividers,
    visibleRowCount,
  } from './settingsActions';

  interface Props {
    model: SettingsModel;
    section: SectionDef;
    globalQuery: string;
    /** This section's own key filter. */
    filter: string;
    /** Filter input writes back to the screen's per-section filter record. */
    onfilter: (value: string) => void;
  }

  let { model, section, globalQuery, filter, onfilter }: Props = $props();

  const s = $derived(section);
  const hasQuery = $derived(globalQuery.trim() !== '');
  const visibleCount = $derived(visibleRowCount(section, globalQuery, filter, model));
  const dividers = $derived(showProviderDividers(model, globalQuery, filter));
  const rows = $derived(sectionKeys(section, model));
  const setCount = $derived(providerSetCount(model));
  const defCount = $derived(providerDefCount(model));
</script>

<section class="section" id={`sec-${s.id}`} data-testid={`section-${s.id}`}>
  <div class="section-head">
    <div class="section-title-row">
      <span class="section-title">{s.title}</span>
      <span class="section-count" data-testid={`count-${s.id}`}>
        {s.keys.length} keys · {s.keys.filter((d) => model.isSet(d)).length} set · {s.keys.filter((d) => !model.isSet(d)).length} default
      </span>
    </div>
    <p class="section-desc">{s.desc}</p>
    {#if s.searchable && !hasQuery}
      <div class="search-wrap">
        <svg width="12" height="12" viewBox="0 0 14 14" fill="none" aria-hidden="true"><circle cx="6" cy="6" r="4.2" stroke="currentColor" stroke-width="1.3"/><path d="M9.2 9.2l3 3" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>
        <input
          class="text-input"
          type="text"
          spellcheck="false"
          placeholder={`Filter keys… (${s.keys.length})`}
          aria-label={`Filter ${s.title} keys`}
          data-testid={`filter-${s.id}`}
          value={filter}
          oninput={(e) => onfilter(e.currentTarget.value)}
        />
      </div>
    {/if}
  </div>

  <div class="card">
    {#if s.id === 'providers' && dividers}
      <div class="group-divider" data-testid="group-divider-set">
        <span class="group-label">Configured</span>
        <span class="group-count">{setCount}</span>
      </div>
    {/if}
    {#each rows as d, i (d.k)}
      {#if !rowHidden(d, globalQuery, filter, model)}
        <SettingsRow {model} {d} {hasQuery} />
        {#if s.id === 'providers' && dividers && model.isSet(d) && !(model.providerOrder[i + 1] && model.isSet(model.providerOrder[i + 1]))}
          <div class="group-divider" data-testid="group-divider-default">
            <span class="group-label">Available</span>
            <span class="group-count">{defCount}</span>
          </div>
        {/if}
      {/if}
    {/each}
  </div>

  {#if s.searchable && filter.trim() !== '' && visibleCount === 0}
    <div class="no-match" data-testid={`no-match-${s.id}`}>No keys match the filter.</div>
  {/if}
</section>

<style>
  .section {
    margin-bottom: var(--sp-6);
    scroll-margin-top: calc(var(--topbar-h) + var(--sp-4));
  }
  .section-head {
    margin-bottom: var(--sp-3);
  }
  .section-title-row {
    display: flex;
    align-items: baseline;
    gap: var(--sp-3);
    flex-wrap: wrap;
  }
  .section-title {
    font-size: var(--fs-xs);
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.09em;
    color: var(--text-faint);
  }
  .section-count {
    font-family: var(--font-mono);
    font-size: var(--fs-xs);
    color: var(--text-secondary);
  }
  .section-desc {
    font-size: var(--fs-xs);
    color: var(--text-secondary);
    line-height: 1.5;
    margin-top: 3px;
  }
  .card {
    background: var(--bg-panel);
    border: 1px solid var(--border);
    border-radius: var(--r-lg);
    overflow: hidden;
  }
  .search-wrap {
    position: relative;
    margin-top: var(--sp-2);
    max-width: 420px;
  }
  .search-wrap svg {
    position: absolute;
    left: 10px;
    top: 50%;
    transform: translateY(-50%);
    color: var(--text-faint);
    pointer-events: none;
  }
  .search-wrap .text-input {
    padding-left: 30px;
  }
  .no-match {
    padding: var(--sp-4) var(--sp-5);
    font-size: var(--fs-sm);
    color: var(--text-secondary);
  }
  .group-divider {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 6px var(--sp-5);
    border-top: 1px solid var(--border);
    border-bottom: 1px solid var(--border);
    background: var(--bg-elevated);
  }
  .group-divider:first-child {
    border-top: none;
  }
  .group-label {
    font-size: 9.5px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.09em;
    color: var(--text-faint);
  }
  .group-count {
    font-family: var(--font-mono);
    font-size: 10px;
    color: var(--text-faint);
  }
</style>
