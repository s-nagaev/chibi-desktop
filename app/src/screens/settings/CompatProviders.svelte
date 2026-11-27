<script lang="ts">
  /**
   * "Compatible providers" section (compatible-providers/plan.md, task 2;
   * mockup: design/ui-mockup/settings.html). One card per dynamic provider
   * instance: name, openai/anthropic type chip, secret API-key editor,
   * optional Base URL and the derived env-key chips. Cards live on
   * `SettingsModel.compatDraft`, the single dirty unit of the Unsaved bar;
   * validation outcomes come from compat-ui.ts and a blocked save focuses the
   * first bad field through focusBad().
   */
  import { tick } from 'svelte';

  import type { CompatInstance, CompatType } from './compat';
  import {
    COMPAT_DEFAULT_URL,
    compatChipText,
    compatFocusSelector,
    filterInstances,
    instanceIgnored,
    validateCompatInstances,
  } from './compat-ui';
  import type { SettingsModel } from './model.svelte';

  interface Props {
    model: SettingsModel;
  }

  let { model }: Props = $props();

  let query = $state('');
  let revealed = $state<Record<number, boolean>>({});
  let pendingFocus = $state<number | null>(null);

  const instances = $derived(model.compatDraft);
  const validation = $derived(validateCompatInstances(instances));
  const visible = $derived(filterInstances(instances, query));
  const instanceCount = $derived(instances.filter((i) => !instanceIgnored(i)).length);
  const configuredCount = $derived(
    instances.filter((i) => !instanceIgnored(i) && i.name.trim() !== '' && i.apiKey.trim() !== '').length,
  );

  $effect(() => {
    if (pendingFocus === null) return;
    const index = pendingFocus;
    pendingFocus = null;
    void tick().then(() => {
      document.querySelector<HTMLElement>(`[data-testid="compat-name-${index}"]`)?.focus();
    });
  });

  function update(index: number, patch: Partial<CompatInstance>): void {
    model.setCompatInstances(instances.map((inst, i) => (i === index ? { ...inst, ...patch } : inst)));
  }

  function addCard(): void {
    const index = instances.length;
    model.setCompatInstances([...instances, { name: '', type: 'openai', apiKey: '', url: '' }]);
    pendingFocus = index;
  }

  function removeCard(index: number): void {
    model.setCompatInstances(instances.filter((_, i) => i !== index));
  }

  function onTypeChange(index: number, value: string): void {
    update(index, { type: value as CompatType });
  }

  function toggleReveal(index: number): void {
    if (revealed[index]) delete revealed[index];
    else revealed[index] = true;
  }

  function maskOnBlur(index: number): void {
    delete revealed[index];
  }

  async function pasteKey(index: number): Promise<void> {
    try {
      const text = await navigator.clipboard?.readText?.();
      if (typeof text === 'string' && text !== '') update(index, { apiKey: text });
    } catch {
      // Clipboard unavailable: leave the field untouched.
    }
  }

  /** Focus jump for a blocked save (called by the screen's save()). */
  export function focusBad(bad: { index: number; field: 'name' | 'apiKey' }): void {
    const el = document.querySelector<HTMLElement>(compatFocusSelector(bad.index, bad.field));
    el?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
    el?.focus({ preventScroll: true });
  }
</script>

<section class="section" data-testid="section-compat">
  <div class="section-head">
    <div class="section-title-row">
      <span class="section-title">Compatible providers</span>
      <span class="section-count" data-testid="compat-count">{instanceCount} instances · {configuredCount} configured</span>
    </div>
    <p class="section-desc">
      Self-hosted or gateway instances registered from environment variables:
      OPENAICOMPATIBLE_&lt;NAME&gt;_API_KEY / _URL (chat, speech-to-text and text-to-speech) and
      ANTHROPICCOMPATIBLE_&lt;NAME&gt;_API_KEY / _URL (chat only). An instance is registered only while
      its API key is set. A name colliding with a built-in provider is silently skipped by the
      backend on startup.
    </p>
    <div class="search-wrap">
      <svg width="12" height="12" viewBox="0 0 14 14" fill="none" aria-hidden="true"><circle cx="6" cy="6" r="4.2" stroke="currentColor" stroke-width="1.3"/><path d="M9.2 9.2l3 3" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>
      <input
        class="text-input"
        type="text"
        spellcheck="false"
        placeholder="Filter instances…"
        aria-label="Filter compatible provider instances"
        data-testid="compat-filter"
        bind:value={query}
      />
    </div>
  </div>

  <div class="inst-list">
    {#each instances as inst, i (i)}
      {@const check = validation.cards[i] ?? { ignored: false, nameError: null, nameWarning: null, keyError: null }}
      {#if visible.includes(i)}
        <div class="inst-card" class:inst-ignored={check.ignored} data-testid={`compat-card-${i}`}>
          <div class="inst-head">
            <span class="inst-title" class:empty={inst.name.trim() === ''}>{inst.name.trim() === '' ? 'New instance' : inst.name}</span>
            <span class="type-chip" class:t-anthropic={inst.type === 'anthropic'} class:t-openai={inst.type === 'openai'}>
              {inst.type === 'anthropic' ? 'Anthropic' : 'OpenAI'}
            </span>
            <button
              type="button"
              class="mini-btn inst-del"
              title="Remove instance; its derived env keys are removed on Save"
              data-testid={`compat-delete-${i}`}
              onclick={() => removeCard(i)}
            >
              <svg width="12" height="12" viewBox="0 0 14 14" fill="none" aria-hidden="true"><path d="M2 3.5h10M5.5 3.5V2a.5.5 0 01.5-.5h2a.5.5 0 01.5.5v1.5M3.5 3.5l.6 8a.5.5 0 00.5.5h4.8a.5.5 0 00.5-.5l.6-8" stroke="currentColor" stroke-width="1.1" stroke-linecap="round" stroke-linejoin="round"/></svg>
            </button>
          </div>

          <div class="crow">
            <div class="clabel">
              <div class="cflabel">Name</div>
              <p class="cdesc">
                Env prefix <code>{inst.type === 'anthropic' ? 'ANTHROPIC' : 'OPENAI'}COMPATIBLE_</code>
                · uppercased into the env key · A–Z a–z 0–9 _
              </p>
            </div>
            <div class="ccontrol">
              <input
                class="text-input w-wide"
                type="text"
                spellcheck="false"
                placeholder="e.g. LMSTUDIO"
                aria-label="Instance name"
                class:invalid-input={check.nameError !== null}
                data-testid={`compat-name-${i}`}
                value={inst.name}
                oninput={(e) => update(i, { name: e.currentTarget.value })}
              />
              {#if check.nameError}
                <div class="err-msg" data-testid={`compat-err-${i}-name`}>{check.nameError}</div>
              {/if}
              {#if check.nameWarning}
                <div class="warn-msg" data-testid={`compat-warn-${i}-name`}>{check.nameWarning}</div>
              {/if}
            </div>
          </div>

          <div class="crow">
            <div class="clabel">
              <div class="cflabel">Type</div>
              <p class="cdesc">
                {inst.type === 'anthropic' ? 'Anthropic-compatible: chat only.' : 'OpenAI-compatible: chat, speech-to-text and text-to-speech.'}
              </p>
            </div>
            <div class="ccontrol">
              <select
                class="select"
                style="min-width:200px"
                aria-label="Instance type"
                data-testid={`compat-type-${i}`}
                value={inst.type}
                onchange={(e) => onTypeChange(i, e.currentTarget.value)}
              >
                <option value="openai">OpenAI-compatible</option>
                <option value="anthropic">Anthropic-compatible</option>
              </select>
            </div>
          </div>

          <div class="crow">
            <div class="clabel">
              <div class="cflabel">API key</div>
              <p class="cdesc">
                <code data-testid={`compat-chip-${i}-apikey`}>{compatChipText(inst, 'API_KEY')}</code>
                The instance is registered only while this key is set.
              </p>
            </div>
            <div class="ccontrol">
              <div class="inline-control">
                <input
                  class="text-input secret-input"
                  type={revealed[i] ? 'text' : 'password'}
                  autocomplete="off"
                  spellcheck="false"
                  placeholder="not set"
                  aria-label="Instance API key"
                  class:invalid-input={check.keyError !== null}
                  data-testid={`compat-apikey-${i}`}
                  value={inst.apiKey}
                  oninput={(e) => update(i, { apiKey: e.currentTarget.value })}
                  onblur={() => maskOnBlur(i)}
                />
                <button type="button" class="mini-btn" title="Reveal / hide" data-testid={`compat-reveal-${i}`} onclick={() => toggleReveal(i)}>
                  {revealed[i] ? 'Hide' : 'Show'}
                </button>
                <button type="button" class="mini-btn" title="Paste from clipboard" data-testid={`compat-paste-${i}`} onclick={() => pasteKey(i)}>Paste</button>
              </div>
              {#if check.keyError}
                <div class="err-msg" data-testid={`compat-err-${i}-key`}>{check.keyError}</div>
              {/if}
            </div>
          </div>

          <div class="crow">
            <div class="clabel">
              <div class="cflabel">Base URL</div>
              <p class="cdesc">
                <code data-testid={`compat-chip-${i}-url`}>{compatChipText(inst, 'URL')}</code>
                Empty = default.
              </p>
            </div>
            <div class="ccontrol">
              <input
                class="text-input w-wide"
                type="text"
                spellcheck="false"
                placeholder={`e.g. ${COMPAT_DEFAULT_URL[inst.type]}`}
                aria-label="Instance base URL"
                data-testid={`compat-url-${i}`}
                value={inst.url}
                oninput={(e) => update(i, { url: e.currentTarget.value })}
              />
              <div class="field-hint" data-testid={`compat-urlhint-${i}`}>default: {COMPAT_DEFAULT_URL[inst.type]}</div>
            </div>
          </div>
        </div>
      {/if}
    {/each}
  </div>

  <button type="button" class="add-inst-btn" data-testid="compat-add" onclick={addCard}>+ Add provider</button>

  {#if query.trim() !== '' && visible.length === 0}
    <div class="no-match" data-testid="compat-no-match">No instances match the filter.</div>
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
  .cdesc code {
    font-family: var(--font-mono);
    font-size: 11px;
    color: var(--text-secondary);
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

  .inst-list {
    display: flex;
    flex-direction: column;
    gap: var(--sp-3);
  }
  .inst-card {
    background: var(--bg-panel);
    border: 1px solid var(--border);
    border-radius: var(--r-lg);
    overflow: hidden;
  }
  .inst-head {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    padding: 10px var(--sp-4);
    border-bottom: 1px solid var(--border);
    background: var(--bg-elevated);
  }
  .inst-title {
    font-size: var(--fs-sm);
    font-weight: 600;
  }
  .inst-title.empty {
    color: var(--text-faint);
    font-weight: 500;
    font-style: italic;
  }
  .inst-del {
    margin-left: auto;
    padding: 5px 8px;
  }
  .inst-card.inst-ignored .crow {
    opacity: 0.55;
  }

  .type-chip {
    font-size: 9px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    border: 1px solid var(--border);
    border-radius: var(--r-full);
    padding: 1px 7px;
    white-space: nowrap;
  }
  .type-chip.t-openai {
    color: var(--accent-text);
    border-color: var(--accent-ring);
    background: var(--accent-dim);
  }
  .type-chip.t-anthropic {
    color: var(--success);
    border-color: var(--success-border);
    background: transparent;
  }

  .crow {
    display: grid;
    grid-template-columns: minmax(200px, 5fr) minmax(220px, 6fr);
    gap: var(--sp-4);
    padding: var(--sp-4) var(--sp-5);
    align-items: start;
  }
  .crow + .crow {
    border-top: 1px solid var(--border);
  }
  .clabel {
    min-width: 0;
  }
  .cflabel {
    font-size: 12px;
    font-weight: 550;
    color: var(--text-primary);
  }
  .cdesc {
    font-size: 11px;
    color: var(--text-secondary);
    line-height: 1.5;
    margin-top: 3px;
  }
  .ccontrol {
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 5px;
  }
  .ccontrol .inline-control {
    display: flex;
    gap: 6px;
    align-items: center;
    min-width: 0;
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
  .warn-msg {
    font-size: 11px;
    color: var(--warning);
  }
  .invalid-input {
    border-color: var(--danger);
    box-shadow: 0 0 0 3px var(--danger-bg);
  }

  .field-hint {
    font-family: var(--font-mono);
    font-size: 10px;
    color: var(--text-faint);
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
  .mini-btn svg {
    flex: none;
  }

  .add-inst-btn {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    width: 100%;
    margin-top: var(--sp-3);
    padding: 11px;
    border: 1px dashed var(--border-strong);
    border-radius: var(--r-lg);
    background: transparent;
    color: var(--text-secondary);
    font-size: var(--fs-sm);
  }
  .add-inst-btn:hover {
    color: var(--text-primary);
    border-color: var(--text-faint);
    background: var(--bg-panel);
  }

  .no-match {
    padding: var(--sp-4) var(--sp-5);
    font-size: var(--fs-sm);
    color: var(--text-secondary);
  }

  @media (max-width: 900px) {
    .crow {
      grid-template-columns: 1fr;
    }
  }
</style>
