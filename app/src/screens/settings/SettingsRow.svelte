<script lang="ts">
  /**
   * One backend dotenv row of a settings section: the key label with its
   * kind/set chips, the description with the range hint, and the typed
   * editor for the key kind (select, switch, secret with reveal and paste,
   * number, path, csv, text, provider combo). The inline validation error
   * and the search-hit / invalid / is-set states are row classes.
   */
  import { tick } from 'svelte';

  import {
    BUILTIN_PROVIDER_NAMES,
    CUSTOM_OPTION,
    comboOptionValues,
    providerComboState,
    validInstanceNames,
  } from './compat-ui';
  import type { SettingsModel } from './model.svelte';
  import { KIND_LABEL, isFullWidth, type KeyDef } from './registry';
  import { appEnumValue, failoverChainFor, failoverMode, rangeHint } from './settingsActions';

  interface Props {
    model: SettingsModel;
    d: KeyDef;
    /** A global search is active: hits carry the search-hit highlight. */
    hasQuery: boolean;
  }

  let { model, d, hasQuery }: Props = $props();

  // Per-row secret reveal (masked again on blur); the key is the row's own.
  let revealed = $state(false);

  function setKey(key: string, value: string | boolean): void {
    model.setKey(key, value);
  }

  function onAppEnumChange(d: KeyDef, value: string): void {
    model.setAppEnum(d.appKey as 'chromaLocation' | 'storageMode', value);
  }

  function onFailoverMode(d: KeyDef, mode: string): void {
    const next = failoverChainFor(d, mode, model.draft);
    if (next !== null) model.setKey(d.k, next);
  }

  /**
   * Routing provider combo (mockup combo change handler): picking a named
   * option writes it; picking "custom…" keeps the value in the free-text
   * reveal (clearing it first when it was a named option) and focuses the
   * input, so unset, hand-typed and deleted-instance names all survive.
   */
  function onProviderComboChange(d: KeyDef, value: string): void {
    if (value !== CUSTOM_OPTION) {
      model.setKey(d.k, value);
      return;
    }
    const prev = String(model.draft[d.k] ?? '');
    if (comboOptionValues(model.compatDraft).includes(prev)) model.setKey(d.k, '');
    void tick().then(() => {
      document.querySelector<HTMLElement>(`[data-testid="custom-${d.k}"]`)?.focus();
    });
  }

  function toggleReveal(): void {
    revealed = !revealed;
  }

  function maskOnBlur(): void {
    revealed = false;
  }

  async function pasteSecret(key: string): Promise<void> {
    try {
      const text = await navigator.clipboard?.readText?.();
      if (typeof text === 'string' && text !== '') setKey(key, text);
    } catch {
      // Clipboard unavailable: leave the field untouched.
    }
  }
</script>

<div
  class="krow"
  class:krow-full={isFullWidth(d)}
  class:invalid={model.errors[d.k] !== undefined}
  class:is-set={model.isSet(d)}
  class:search-hit={hasQuery}
  data-rowkey={d.k}
  data-testid={`row-${d.k}`}
>
  <div class="klabel">
    <div class="khead">
      <code class="kkey">{d.k}</code>
      {#if d.app}
        <span class="lvl-tag">app-level</span>
      {:else if KIND_LABEL[d.kind]}
        <span class="kind-chip">{KIND_LABEL[d.kind]}</span>
      {/if}
      {#if model.isSet(d)}
        <span class="set-chip">set</span>
      {/if}
    </div>
    <p class="kdesc">
      {d.desc}{#if rangeHint(d)}<span class="field-hint">{rangeHint(d)}</span>{/if}
    </p>
  </div>
  <div class="kcontrol">
    {#if d.kind === 'app-enum'}
      <div class="inline-control">
        <select
          class="select"
          style="min-width:160px"
          aria-label={d.k}
          data-testid={`control-${d.k}`}
          value={appEnumValue(d, model)}
          onchange={(e) => onAppEnumChange(d, e.currentTarget.value)}
        >
          {#each d.opts ?? [] as o (o)}
            <option value={o}>{o}</option>
          {/each}
        </select>
      </div>
    {:else if d.kind === 'bool'}
      <div class="inline-control">
        <label class="switch">
          <input
            type="checkbox"
            checked={model.draft[d.k] === true}
            data-testid={`control-${d.k}`}
            onchange={(e) => setKey(d.k, e.currentTarget.checked)}
          />
          <span class="track"></span>
          <span class="thumb"></span>
        </label>
      </div>
    {:else if d.kind === 'secret'}
      <div class="inline-control">
        <input
          class="text-input secret-input"
          type={revealed ? 'text' : 'password'}
          autocomplete="off"
          spellcheck="false"
          placeholder="not set"
          aria-label={d.k}
          data-testid={`control-${d.k}`}
          value={String(model.draft[d.k] ?? '')}
          oninput={(e) => setKey(d.k, e.currentTarget.value)}
          onblur={maskOnBlur}
        />
        <button type="button" class="mini-btn" title="Reveal / hide" data-testid={`reveal-${d.k}`} onclick={toggleReveal}>
          {revealed ? 'Hide' : 'Show'}
        </button>
        <button type="button" class="mini-btn" title="Paste from clipboard" data-testid={`paste-${d.k}`} onclick={() => pasteSecret(d.k)}>Paste</button>
      </div>
    {:else if d.kind === 'enum'}
      <div class="inline-control">
        <select
          class="select"
          aria-label={d.k}
          data-testid={`control-${d.k}`}
          value={String(model.draft[d.k] ?? d.def)}
          onchange={(e) => setKey(d.k, e.currentTarget.value)}
        >
          {#each d.opts ?? [] as o (o)}
            <option value={o}>{o}</option>
          {/each}
        </select>
      </div>
    {:else if d.kind === 'enum-failover'}
      <div class="inline-control">
        <select
          class="select"
          aria-label={d.k}
          data-testid={`control-${d.k}`}
          value={failoverMode(d, model.draft)}
          onchange={(e) => onFailoverMode(d, e.currentTarget.value)}
        >
          {#each [...(d.opts ?? []), 'custom'] as o (o)}
            <option value={o}>{o === 'custom' ? 'custom (chain)' : o}</option>
          {/each}
        </select>
      </div>
      {#if failoverMode(d, model.draft) === 'custom'}
        <input
          class="text-input w-wide"
          type="text"
          spellcheck="false"
          placeholder={`e.g. ${d.ex ?? ''}`}
          aria-label={`${d.k} custom chain`}
          data-testid={`custom-${d.k}`}
          value={String(model.draft[d.k] ?? '')}
          oninput={(e) => setKey(d.k, e.currentTarget.value)}
        />
      {/if}
    {:else if d.kind === 'int' || d.kind === 'float'}
      <div class="inline-control">
        <input
          class="text-input num-input"
          type="text"
          inputmode={d.kind === 'int' ? 'numeric' : 'decimal'}
          spellcheck="false"
          placeholder={String(d.def)}
          aria-label={d.k}
          data-testid={`control-${d.k}`}
          value={String(model.draft[d.k] ?? '')}
          oninput={(e) => setKey(d.k, e.currentTarget.value)}
        />
      </div>
    {:else if d.kind === 'path'}
      <div class="inline-control">
        <input
          class="text-input w-wide"
          type="text"
          spellcheck="false"
          placeholder={String(d.def)}
          list={`paths-dl-${d.k}`}
          aria-label={d.k}
          data-testid={`control-${d.k}`}
          value={String(model.draft[d.k] ?? '')}
          oninput={(e) => setKey(d.k, e.currentTarget.value)}
        />
      </div>
      <datalist id={`paths-dl-${d.k}`}>
        <option value="~/chibi-bot"></option>
        <option value="~/chibi-bot/data"></option>
        <option value="~/chibi-bot/home"></option>
        <option value="~/chibi-bot/skills"></option>
      </datalist>
    {:else if d.kind === 'csv'}
      <input
        class="text-input w-wide"
        type="text"
        spellcheck="false"
        placeholder={d.ex ? `e.g. ${d.ex}` : 'comma,separated,values'}
        aria-label={d.k}
        data-testid={`control-${d.k}`}
        value={String(model.draft[d.k] ?? '')}
        oninput={(e) => setKey(d.k, e.currentTarget.value)}
      />
      <div class="field-hint">comma-separated list</div>
    {:else if d.kind === 'text'}
      <textarea
        class="text-input w-wide"
        rows="3"
        spellcheck="false"
        placeholder={d.ex ?? ''}
        aria-label={d.k}
        data-testid={`control-${d.k}`}
        value={String(model.draft[d.k] ?? '')}
        oninput={(e) => setKey(d.k, e.currentTarget.value)}
      ></textarea>
    {:else if d.kind === 'provider-combo'}
      {@const combo = providerComboState(String(model.draft[d.k] ?? ''), model.compatDraft)}
      <div class="inline-control">
        <select
          class="select"
          style="min-width:180px"
          aria-label={d.k}
          data-testid={`control-${d.k}`}
          value={combo.selected}
          onchange={(e) => onProviderComboChange(d, e.currentTarget.value)}
        >
          {#each BUILTIN_PROVIDER_NAMES as name (name)}
            <option value={name}>{name}</option>
          {/each}
          {#each validInstanceNames(model.compatDraft) as name}
            <option value={name}>{name} (custom)</option>
          {/each}
          <option value={CUSTOM_OPTION}>custom…</option>
        </select>
      </div>
      {#if combo.showCustom}
        <input
          class="text-input w-wide"
          type="text"
          spellcheck="false"
          placeholder={d.ex ? `provider name (e.g. ${d.ex})` : 'provider name'}
          aria-label={`${d.k} custom provider`}
          data-testid={`custom-${d.k}`}
          value={combo.customValue}
          oninput={(e) => setKey(d.k, e.currentTarget.value)}
        />
      {/if}
    {:else}
      <div class="inline-control">
        <input
          class="text-input w-wide"
          type="text"
          spellcheck="false"
          placeholder={d.ex ?? ''}
          aria-label={d.k}
          data-testid={`control-${d.k}`}
          value={String(model.draft[d.k] ?? '')}
          oninput={(e) => setKey(d.k, e.currentTarget.value)}
        />
      </div>
    {/if}
    {#if model.errors[d.k]}
      <div class="err-msg" data-testid={`err-${d.k}`}>{model.errors[d.k]}</div>
    {/if}
  </div>
</div>

<style>
  .krow {
    display: grid;
    grid-template-columns: minmax(200px, 5fr) minmax(220px, 6fr);
    gap: var(--sp-4);
    padding: var(--sp-4) var(--sp-5);
    align-items: start;
  }
  :global(.krow + .krow) {
    border-top: 1px solid var(--border);
  }
  .krow-full {
    padding: var(--sp-4) var(--sp-5);
  }
  .klabel {
    min-width: 0;
  }
  .khead {
    display: flex;
    align-items: center;
    gap: 7px;
    flex-wrap: wrap;
  }
  .kkey {
    font-family: var(--font-mono);
    font-size: 11px;
    color: var(--text-secondary);
    background: var(--bg-code);
    border: 1px solid var(--border);
    border-radius: 5px;
    padding: 1px 6px;
  }
  .kind-chip {
    font-size: 9px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: var(--text-faint);
    border: 1px solid var(--border);
    border-radius: 4px;
    padding: 0 5px;
    line-height: 1.7;
  }
  .set-chip {
    font-size: 9px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: var(--accent-text);
    border: 1px solid var(--accent-ring);
    border-radius: 4px;
    padding: 0 5px;
    line-height: 1.7;
  }
  .kdesc {
    font-size: 11px;
    color: var(--text-secondary);
    line-height: 1.5;
    margin-top: 3px;
  }
  .kcontrol {
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 5px;
  }
  .kcontrol .inline-control {
    display: flex;
    gap: 6px;
    align-items: center;
    min-width: 0;
  }
  .num-input {
    width: 110px;
    flex: none;
    text-align: right;
  }
  .w-wide {
    width: 100%;
  }
  .secret-input {
    flex: 1;
    min-width: 0;
    letter-spacing: 0.04em;
  }
  .err-msg {
    font-size: 11px;
    color: var(--danger);
  }
  .krow.invalid .text-input {
    border-color: var(--danger);
    box-shadow: 0 0 0 3px var(--danger-bg);
  }
  .krow.search-hit {
    background: var(--accent-dim);
    box-shadow: inset 2px 0 0 var(--accent);
  }
  .mini-btn {
    flex: none;
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 6px 10px;
    border: 1px solid var(--border-strong);
    border-radius: var(--r-md);
    background: var(--bg-input);
    color: var(--text-secondary);
    font-size: var(--fs-xs);
  }
  .mini-btn:hover {
    color: var(--text-primary);
    border-color: var(--text-faint);
  }
  .field-hint {
    font-family: var(--font-mono);
    font-size: 10px;
    color: var(--text-faint);
    margin-left: 4px;
  }
  .lvl-tag {
    font-size: 9.5px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.07em;
    padding: 2px 8px;
    border-radius: var(--r-full);
    border: 1px solid var(--accent-ring);
    color: var(--accent-text);
    background: var(--accent-dim);
    white-space: nowrap;
  }
  .select {
    appearance: none;
    -webkit-appearance: none;
    padding: 7px 30px 7px 12px;
    /* Chevron drawn as a conic-gradient wedge so it follows theme tokens
       (no color literals in the stylesheet per design-doc §7). */
    background-color: var(--bg-input);
    background-image: conic-gradient(from 135deg at 50% 33%, var(--text-faint) 90deg, transparent 0deg);
    background-repeat: no-repeat;
    background-position: right 12px center;
    background-size: 10px 6px;
    border: 1px solid var(--border-strong);
    border-radius: var(--r-md);
    font-family: var(--font-sans);
    font-size: var(--fs-sm);
    color: var(--text-primary);
    cursor: pointer;
    max-width: 100%;
  }
  .select:hover {
    border-color: var(--text-faint);
  }
  textarea.text-input {
    resize: vertical;
    min-height: 72px;
    font-family: var(--font-sans);
    line-height: 1.5;
  }

  @media (max-width: 900px) {
    .krow {
      grid-template-columns: 1fr;
    }
  }
</style>
