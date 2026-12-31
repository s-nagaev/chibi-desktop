<script lang="ts">
  /**
   * Appearance card of the settings screen (app-level): the theme grid, the
   * font-size stepper and the font-family picker with its live preview.
   * The theme persists on click through the `appSettings` store; the font
   * draft lives in the screen (saved with the Save button) and is bound in.
   */
  import { appSettings } from '../../stores/settings.svelte';
  import { DEFAULT_THEME, THEMES } from '../../transport/types';
  import { stepFont } from './settingsActions';

  interface Props {
    /** Font-size draft (px); the screen saves it with the dotenv changes. */
    fontSize?: number;
    /** Font-family draft (`system` | `serif` | `mono`). */
    fontFamily?: string;
    /** Deep-link flash on the card (`#/settings/theme`). */
    themeFlash?: boolean;
  }

  let { fontSize = $bindable(14), fontFamily = $bindable('system'), themeFlash = false }: Props = $props();

  function onFontStep(delta: number): void {
    fontSize = stepFont(fontSize, delta);
  }

  const theme = $derived(appSettings.settings?.theme ?? DEFAULT_THEME);

  async function applyTheme(t: string): Promise<void> {
    const s = appSettings.settings;
    if (!s || s.theme === t) return;
    try {
      await appSettings.save({ ...s, theme: t });
    } catch {
      // Theme persistence failing must not block the rest of the screen.
    }
  }
</script>

<section class="section" id="sec-appearance" data-testid="section-appearance">
  <div class="section-head">
    <div class="section-title-row">
      <span class="section-title">Appearance</span>
      <span class="lvl-tag">app-level</span>
    </div>
    <p class="section-desc">App preferences: they apply immediately and are never part of the backend configuration.</p>
  </div>
  <div class="card app-card" class:theme-flash={themeFlash}>
    <div class="app-note">Application preference — persisted through the desktop app's own settings store, same theme as the chat quick-switcher.</div>

    <div class="row-full">
      <div class="label label-gap">
        <h3>Theme</h3>
        <p>Applies immediately and persists across screens.</p>
      </div>
      <div class="theme-grid" role="radiogroup" aria-label="Theme" data-testid="theme-grid">
        {#each THEMES as t (t)}
          <button
            type="button"
            class="theme-card"
            class:selected={t === theme}
            role="radio"
            aria-checked={t === theme}
            data-testid={`theme-${t}`}
            onclick={() => applyTheme(t)}
          >
            <span class="strip"><span class="dot-accent"></span></span>
            <span class="t-name">{t.replace(/(^|-)([a-z])/g, (_, sep: string, c: string) => (sep ? ' ' : '') + c.toUpperCase())}</span>
          </button>
        {/each}
      </div>
    </div>

    <div class="row">
      <div class="label">
        <h3>Font size</h3>
        <p>Base size for conversation text.</p>
      </div>
      <div class="control">
        <div class="stepper">
          <button type="button" aria-label="Decrease font size" data-testid="font-minus" onclick={() => onFontStep(-1)}>−</button>
          <span class="value" data-testid="font-value">{fontSize} px</span>
          <button type="button" aria-label="Increase font size" data-testid="font-plus" onclick={() => onFontStep(1)}>+</button>
        </div>
      </div>
    </div>

    <div class="row">
      <div class="label">
        <h3>Font family</h3>
        <p>Interface and conversation typeface.</p>
      </div>
      <div class="control">
        <select class="select" aria-label="Font family" bind:value={fontFamily} data-testid="font-family">
          <option value="system">System</option>
          <option value="serif">Serif</option>
          <option value="mono">Monospace</option>
        </select>
      </div>
    </div>

    <div class="row-full">
      <div class="font-preview" class:serif={fontFamily === 'serif'} class:mono={fontFamily === 'mono'} style="--preview-size: {fontSize}px">
        The quick brown fox jumps over the lazy dog. <span class="m">cargo build --release</span>
      </div>
    </div>
  </div>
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
  .card.app-card {
    border-style: dashed;
    border-color: var(--border-strong);
  }
  .card.theme-flash {
    border-color: var(--accent);
    box-shadow: 0 0 0 3px var(--accent-dim);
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
  .app-note {
    font-size: var(--fs-xs);
    color: var(--text-secondary);
    font-style: italic;
    padding: 10px var(--sp-4);
    border-bottom: 1px solid var(--border);
    background: var(--bg-elevated);
  }
  .row-full {
    padding: var(--sp-4);
  }
  .label-gap {
    margin-bottom: var(--sp-3);
  }
  .row {
    display: flex;
    align-items: center;
    gap: var(--sp-4);
    padding: var(--sp-4);
  }
  .row + .row,
  .row + .row-full,
  .row-full + .row {
    border-top: 1px solid var(--border);
  }
  .row .label {
    min-width: 0;
  }
  .row .label h3 {
    font-size: var(--fs-md);
    font-weight: 550;
    margin-bottom: 2px;
  }
  .row .label p {
    font-size: 11px;
    color: var(--text-secondary);
    line-height: 1.5;
  }
  .row .control {
    margin-left: auto;
    flex: none;
    display: flex;
    gap: var(--sp-2);
    align-items: center;
    flex-wrap: wrap;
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
  .theme-grid {
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    gap: var(--sp-2);
  }
  .theme-card {
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
    padding: var(--sp-2);
    border: 1px solid var(--border);
    border-radius: var(--r-md);
    background: var(--bg-input);
    text-align: left;
    transition: border-color 0.12s ease;
  }
  .theme-card:hover {
    border-color: var(--border-strong);
  }
  .theme-card.selected {
    border-color: var(--accent);
    box-shadow: 0 0 0 3px var(--accent-dim);
  }
  .theme-card .strip {
    height: 34px;
    border-radius: 6px;
    border: 1px solid var(--border);
    position: relative;
    overflow: hidden;
    background: var(--bg-code);
  }
  .theme-card .strip::before {
    content: '';
    position: absolute;
    top: 6px;
    left: 6px;
    width: 34%;
    height: 4px;
    border-radius: 2px;
    background: var(--text-secondary);
    opacity: 0.85;
  }
  .theme-card .strip::after {
    content: '';
    position: absolute;
    top: 14px;
    left: 6px;
    width: 55%;
    height: 4px;
    border-radius: 2px;
    background: var(--text-secondary);
    opacity: 0.4;
  }
  .theme-card .strip .dot-accent {
    position: absolute;
    right: 7px;
    bottom: 6px;
    width: 9px;
    height: 9px;
    border-radius: 50%;
    background: var(--accent);
  }
  .theme-card .t-name {
    font-size: var(--fs-xs);
    font-weight: 500;
    color: var(--text-secondary);
    text-align: center;
  }
  .theme-card.selected .t-name {
    color: var(--accent-text);
  }
  .stepper {
    display: inline-flex;
    align-items: center;
    gap: 2px;
    border: 1px solid var(--border-strong);
    border-radius: var(--r-md);
    overflow: hidden;
  }
  .stepper button {
    padding: 6px 12px;
    font-size: var(--fs-md);
    color: var(--text-secondary);
    line-height: 1;
  }
  .stepper button:hover {
    background: var(--bg-elevated);
    color: var(--text-primary);
  }
  .stepper .value {
    font-family: var(--font-mono);
    font-size: var(--fs-sm);
    color: var(--text-primary);
    padding: 0 8px;
    min-width: 52px;
    text-align: center;
    border-left: 1px solid var(--border);
    border-right: 1px solid var(--border);
    align-self: stretch;
    display: grid;
    place-items: center;
  }
  .font-preview {
    padding: var(--sp-4);
    background: var(--bg-code);
    border: 1px solid var(--border);
    border-radius: var(--r-md);
    font-size: var(--preview-size, var(--fs-md));
    color: var(--text-secondary);
  }
  .font-preview .m {
    font-family: var(--font-mono);
    color: var(--inline-code-fg, var(--text-secondary));
  }
  .font-preview.serif {
    font-family: Georgia, 'Times New Roman', serif;
  }
  .font-preview.mono {
    font-family: var(--font-mono);
  }
</style>
