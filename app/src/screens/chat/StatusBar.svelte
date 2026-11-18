<script lang="ts">
  /**
   * Sidebar status bar (mockup bottom bar): left slot shows the backend
   * connection indicator driven by the live `connection` store. The right
   * slot holds the status-bar controls: a theme quick-picker (sun), a
   * settings deep-link (palette) and an about popover (info). The backend
   * transport is stdio-only, so the suffix is static.
   */
  import { connection } from '../../stores/connection.svelte';
  import { appSettings } from '../../stores/settings.svelte';
  import { router } from '../../lib/router.svelte';
  import { transport } from '../../transport';
  import { THEMES } from '../../transport/types';

  const TRANSPORT = 'stdio';

  type Popover = '' | 'theme' | 'about';

  /**
   * Static copy of the swatch colors from `app/src/themes.css` (theme id ->
   * app background + accent). Parsed by hand, never at runtime: the popover
   * renders each option in that theme's own palette regardless of the
   * currently applied document theme. Keep in sync with themes.css.
   */
  const SWATCH: Record<string, { bg: string; accent: string }> = {
    claude: { bg: '#1b1917', accent: '#d97757' },
    light: { bg: '#faf9f5', accent: '#bd5d3a' },
    'tokyo-night': { bg: '#1a1b26', accent: '#7aa2f7' },
    'github-dark': { bg: '#0d1117', accent: '#58a6ff' },
    dracula: { bg: '#282a36', accent: '#bd93f9' },
    monokai: { bg: '#272822', accent: '#fd971f' },
  };

  let open = $state<Popover>('');
  let version = $state('');
  let popRoot = $state<HTMLElement | undefined>(undefined);

  const connState = $derived(connection.connection.state);
  const mock = $derived(connection.connection.mock ?? false);
  const currentTheme = $derived(appSettings.settings?.theme ?? '');

  /** connected -> green, disconnected/error -> red, anything pending -> amber. */
  const tone = $derived<'dot-ok' | 'dot-warn' | 'dot-err'>(
    connState === 'connected' ? 'dot-ok' : connState === 'disconnected' ? 'dot-err' : 'dot-warn',
  );

  const pending = $derived(connState === 'connecting' || connState === 'reconnecting');
  const label = $derived(`${connState}${mock ? ' (mock)' : ''} \u00b7 ${TRANSPORT}`);

  function toggle(pop: Popover): void {
    open = open === pop ? '' : pop;
    if (open === 'about' && version === '') void loadVersion();
  }

  async function loadVersion(): Promise<void> {
    try {
      version = await transport.invoke('app_version');
    } catch {
      // Cosmetic; the popover still renders the name and hints.
    }
  }

  function onOutsidePointerdown(event: PointerEvent): void {
    if (open === '') return;
    if (popRoot && event.target instanceof Node && popRoot.contains(event.target)) return;
    open = '';
  }

  function onWindowKeydown(event: KeyboardEvent): void {
    if (event.key === 'Escape') open = '';
  }

  function openSettingsTheme(): void {
    open = '';
    router.navigate('settings', 'theme');
  }

  async function pickTheme(theme: string): Promise<void> {
    open = '';
    const s = appSettings.settings;
    if (!s || s.theme === theme) return;
    try {
      await appSettings.save({ ...s, theme });
    } catch {
      // Theme persistence failing must not take the bar down.
    }
  }

  /** 'tokyo-night' -> 'Tokyo Night' (same rule as the Settings theme grid). */
  function themeLabel(theme: string): string {
    return theme.replace(/(^|-)([a-z])/g, (_, sep: string, c: string) => (sep ? ' ' : '') + c.toUpperCase());
  }
</script>

<svelte:window onpointerdown={onOutsidePointerdown} onkeydown={onWindowKeydown} />

<div class="status-bar" data-testid="status-bar">
  <div class="status-left">
    <span class="dot {tone}" class:dot-pulse={pending} data-testid="connection-dot"></span>
    <span class="status-text" data-testid="connection-status">{label}</span>
  </div>
  <div class="status-right" bind:this={popRoot}>
    {#if open === 'theme'}
      <div class="popover" role="menu" aria-label="Theme" data-testid="theme-popover">
        <div class="popover-title">Theme</div>
        {#each THEMES as t (t)}
          <button
            type="button"
            role="menuitemradio"
            aria-checked={t === currentTheme}
            class="popover-item"
            class:selected={t === currentTheme}
            data-testid={`theme-option-${t}`}
            onclick={() => pickTheme(t)}
          >
            <span
              class="swatch"
              style={`background: ${SWATCH[t]?.bg ?? 'transparent'}`}
              aria-hidden="true"
            >
              <span
                class="swatch-dot"
                style={`background: ${SWATCH[t]?.accent ?? 'transparent'}`}
              ></span>
            </span>
            <span class="label">{themeLabel(t)}</span>
            {#if t === currentTheme}<span class="check" aria-hidden="true">✓</span>{/if}
          </button>
        {/each}
      </div>
    {:else if open === 'about'}
      <div class="popover" role="dialog" aria-label="About chibi-desktop" data-testid="about-popover">
        <div class="popover-title">chibi-desktop{version === '' ? '' : ` · v${version}`}</div>
        <p class="hint">Pick a theme with the sun icon; the palette opens Settings.</p>
        <p class="hint">Threads, models and keys are configured in Settings.</p>
      </div>
    {/if}

    <button
      type="button"
      class="icon-btn"
      class:active={open === 'theme'}
      aria-label="Pick theme"
      data-testid="status-theme-btn"
      onclick={() => toggle('theme')}
    >
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/></svg>
    </button>
    <button
      type="button"
      class="icon-btn"
      aria-label="Open settings"
      data-testid="status-settings-btn"
      onclick={openSettingsTheme}
    >
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="13.5" cy="6.5" r="0.5"/><circle cx="17.5" cy="10.5" r="0.5"/><circle cx="8.5" cy="7.5" r="0.5"/><circle cx="6.5" cy="12.5" r="0.5"/><path d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.926 0 1.648-.746 1.648-1.688 0-.437-.18-.835-.437-1.125-.29-.289-.438-.652-.438-1.125a1.64 1.64 0 0 1 1.668-1.668h1.996c3.051 0 5.555-2.503 5.555-5.554C21.965 6.012 17.461 2 12 2z"/></svg>
    </button>
    <button
      type="button"
      class="icon-btn"
      class:active={open === 'about'}
      aria-label="About chibi-desktop"
      data-testid="status-about-btn"
      onclick={() => toggle('about')}
    >
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/></svg>
    </button>
  </div>
</div>

<style>
  .status-bar {
    flex: none;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--sp-2);
    padding: var(--sp-2) var(--sp-3);
    border-top: 1px solid var(--border);
    color: var(--text-faint);
    font-size: var(--fs-sm);
  }

  .status-left {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    min-width: 0;
  }

  .status-right {
    position: relative;
    display: flex;
    align-items: center;
    gap: var(--sp-1);
  }

  .status-text {
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    text-transform: lowercase;
  }

  .icon-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    padding: 4px;
    border-radius: var(--r-sm);
    color: var(--text-faint);
  }
  .icon-btn:hover,
  .icon-btn.active {
    color: var(--text-primary);
    background: var(--bg-elevated);
  }

  .popover {
    position: absolute;
    right: 0;
    bottom: calc(100% + 8px);
    min-width: 168px;
    padding: var(--sp-1);
    background: var(--bg-panel);
    border: 1px solid var(--border-strong);
    border-radius: var(--r-md);
    box-shadow: var(--shadow-pop);
    z-index: 30;
    display: flex;
    flex-direction: column;
  }

  .popover-title {
    font-size: 10px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.09em;
    color: var(--text-faint);
    padding: 6px 8px 4px;
  }

  .popover-item {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--sp-2);
    padding: 6px 8px;
    border-radius: var(--r-sm);
    font-size: var(--fs-sm);
    color: var(--text-secondary);
    text-align: left;
  }
  .popover-item:hover {
    background: var(--bg-elevated);
    color: var(--text-primary);
  }
  .popover-item.selected {
    color: var(--text-primary);
    font-weight: 600;
  }
  .popover-item .label {
    flex: 1;
  }
  .popover-item .check {
    font-size: var(--fs-xs);
  }

  /* Miniature of the theme itself: app background pill + accent dot. */
  .swatch {
    display: inline-flex;
    align-items: center;
    justify-content: flex-end;
    width: 28px;
    height: 16px;
    flex: none;
    border-radius: var(--r-full);
    border: 1px solid var(--border-strong);
    padding-right: 3px;
    box-sizing: border-box;
  }
  .swatch-dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
  }

  .hint {
    padding: 2px 8px 6px;
    font-size: var(--fs-xs);
    line-height: 1.5;
    color: var(--text-secondary);
  }
</style>
