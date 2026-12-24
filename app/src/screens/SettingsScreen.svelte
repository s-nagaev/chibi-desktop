<script lang="ts">
  /**
   * Settings screen (design-doc §6, mockup: design/ui-mockup/settings.html).
   *
   * Three app-level cards (Backend runtime, Appearance, About) plus the
   * 10-section backend dotenv editor. The dotenv editor runs on
   * `SettingsModel` (draft/saved diff, typed-editor validation, save-blocking,
   * disk-conflict flow); app-level prefs go through the `appSettings` store
   * (`get_app_settings` / `set_app_settings`) and never touch the dotenv file.
   */
  import { onMount, tick } from 'svelte';

  import { router } from '../lib/router.svelte';
  import { openExternalLink } from '../lib/openExternal';
  import { groupVoicesByLanguage } from '../lib/speech';
  import { connection } from '../stores/connection.svelte';
  import { appSettings } from '../stores/settings.svelte';
  import { speech } from '../lib/speech.svelte';
  import { transport } from '../transport';
  import {
    EVENT_INSTALL_PROGRESS,
    DEFAULT_THEME,
    THEMES,
    type AppSettings,
    type BackendInfo,
    type InstallProgressEvent,
  } from '../transport/types';
  import {
    APP_ROWS,
    BACKEND_ROWS,
    KIND_LABEL,
    SECTIONS,
    TOTAL_ROWS,
    compatInstancesDef,
    isFullWidth,
    sectionById,
    type KeyDef,
    type SectionDef,
  } from './settings/registry';
  import { SettingsModel } from './settings/model.svelte';
  import { sttDownloadHint, sttLanguageOptions, sttModelOptions } from './settings/dictation';
  import CompatProviders from './settings/CompatProviders.svelte';
  import {
    BUILTIN_PROVIDER_NAMES,
    CUSTOM_OPTION,
    comboOptionValues,
    filterInstances,
    instanceIgnored,
    providerComboState,
    validInstanceNames,
    validateCompatInstances,
  } from './settings/compat-ui';

  const model = new SettingsModel();
  let compatRef: ReturnType<typeof CompatProviders> | null = $state(null);

  // -- app-level prefs (draft of the `AppSettings` document fields) ----------
  let appBin = $state('');
  let appFontSize = $state(14);
  let appFontFamily = $state('system');

  // -- screen state -----------------------------------------------------------
  let activeNav = $state('sec-backend');
  let globalQuery = $state('');
  let filters = $state<Record<string, string>>({});
  let revealed = $state<Record<string, boolean>>({});
  let restartModal = $state(false);
  let saveFlash = $state(false);
  let saving = $state(false);
  let loadError = $state('');
  let saveError = $state('');
  let appVersion = $state('');
  let themeFlash = $state(false);
  let themeFlashTimer: ReturnType<typeof setTimeout> | undefined;
  let backendInfo = $state<BackendInfo | null>(null);
  let installRunning = $state(false);
  let installDone = $state(false);
  let installNote = $state('');
  let installPct = $state(0);
  let flashTimer: ReturnType<typeof setTimeout> | undefined;

  const FONT_MIN = 12;
  const FONT_MAX = 18;

  // Dictation pickers: option lists mirror the Rust engine (settings/dictation.ts).
  const sttLanguageRows = sttLanguageOptions();
  const sttModelRows = sttModelOptions();

  /** Conditional rows: controlled key -> governing app-enum definition. */
  const GOVERNING = new Map<string, KeyDef>();
  for (const s of SECTIONS) {
    for (const c of s.keys) {
      if (c.app && c.conditional) {
        for (const key of c.conditional) GOVERNING.set(key, c);
      }
    }
  }

  const providers = sectionById('providers') as SectionDef;

  const appDirty = $derived.by(() => {
    const s = appSettings.settings;
    if (!s) return false;
    return (s.backendBin ?? '') !== appBin || s.fontSize !== appFontSize || s.fontFamily !== appFontFamily;
  });
  const dirtyCount = $derived(model.changedCount + (appDirty ? 1 : 0));
  const isDirty = $derived(dirtyCount > 0);
  const providerSetCount = $derived(providers.keys.filter((d) => model.isSet(d)).length);
  const providerDefCount = $derived(providers.keys.length - providerSetCount);
  // Compatible-provider counts for the nav chip (mockup: "N instances · M
  // configured" in the section header, N in the sidebar); fully-empty cards
  // count nowhere.
  const compatInstanceCount = $derived(model.compatDraft.filter((inst) => !instanceIgnored(inst)).length);
  const theme = $derived(appSettings.settings?.theme ?? DEFAULT_THEME);
  // Voice block (app-level, applied immediately like the theme).
  const ttsEnabled = $derived(appSettings.settings?.ttsEnabled ?? true);
  const ttsRate = $derived(appSettings.settings?.ttsRate ?? 1);
  const ttsVoice = $derived(appSettings.settings?.ttsVoice ?? '');
  const sttLanguage = $derived(appSettings.settings?.sttLanguage ?? 'auto');
  const sttModel = $derived(appSettings.settings?.sttModel ?? 'base');
  // Live download state per model id (`voice_model_status`): null = status
  // unavailable, the row then claims nothing. Refetched when the picked
  // model changes; never starts a download (the dictation pre-flight owns
  // that flow).
  let sttModelPresent = $state<Record<string, boolean> | null>(null);

  async function refreshModelStatus(): Promise<void> {
    try {
      const rows = await transport.invoke('voice_model_status');
      sttModelPresent = Object.fromEntries(rows.map((r) => [r.id, r.present]));
    } catch {
      sttModelPresent = null;
    }
  }

  $effect(() => {
    void sttModel;
    void refreshModelStatus();
  });
  const sttModelHint = $derived(sttDownloadHint(sttModelPresent?.[sttModel]));
  // Live mirror of the slider while dragging; persisted on release.
  let rateUi = $state(1);
  $effect(() => {
    rateUi = ttsRate;
  });
  // Voice picker groups: per-language optgroups so a language (Russian,
  // Polish, ...) is findable without scrolling the flat list; "System
  // default" stays the first option in the markup.
  const voiceGroups = $derived(groupVoicesByLanguage(speech.voices));
  // Voice name → its BCP-47 tag from the rendered groups: the preview then
  // speaks the right language even when the service's name lookup misses.
  const voiceLangByName = $derived.by(() => {
    const map = new Map<string, string>();
    for (const group of voiceGroups) {
      for (const v of group.voices) map.set(v.name, v.lang);
    }
    return map;
  });
  const backendState = $derived(connection.connection.state);
  const hasQuery = $derived(globalQuery.trim() !== '');
  const totalMatches = $derived(SECTIONS.reduce((n, s) => n + visibleRowCount(s), 0));

  onMount(() => {
    window.addEventListener('focus', recheckConflict);
    const unlisten = transport.on(EVENT_INSTALL_PROGRESS, onInstallProgress);
    consumeDeepLink();
    speech.init();
    void init();
    return () => {
      window.removeEventListener('focus', recheckConflict);
      unlisten();
      if (flashTimer) clearTimeout(flashTimer);
      if (themeFlashTimer) clearTimeout(themeFlashTimer);
    };
  });

  /** Status-bar deep-links (`#/settings/theme`): scroll to + flash the theme section. */
  function consumeDeepLink(): void {
    if (router.settingsAnchor === '') return;
    const anchor = router.settingsAnchor;
    router.settingsAnchor = '';
    if (anchor !== 'theme') return;
    scrollToSection('sec-appearance');
    themeFlash = true;
    if (themeFlashTimer) clearTimeout(themeFlashTimer);
    themeFlashTimer = setTimeout(() => (themeFlash = false), 2400);
  }

  async function init(): Promise<void> {
    try {
      await appSettings.init();
    } catch {
      // Plain-browser dev session without the bridge: defaults are fine.
    }
    const s = appSettings.settings;
    if (s) {
      appBin = s.backendBin ?? '';
      appFontSize = s.fontSize;
      appFontFamily = s.fontFamily;
    }
    try {
      appVersion = await transport.invoke('app_version');
    } catch {
      // Version display is cosmetic; ignore a missing script.
    }
    try {
      backendInfo = await transport.invoke('get_backend_info');
    } catch {
      // Same.
    }
    try {
      await model.load();
    } catch (err) {
      loadError = err instanceof Error ? err.message : String(err);
      return;
    }
    await recheckConflict();
  }

  async function recheckConflict(): Promise<void> {
    try {
      await model.checkConflict();
    } catch {
      // No bridge in a plain-browser session; the banner stays off.
    }
  }

  function onInstallProgress(event: InstallProgressEvent): void {
    if (event.phase === 'probe') {
      installNote = `probing environment (${event.plan.rungs.filter((r) => r.applicable).length} applicable rungs)`;
    } else if (event.phase === 'starting') {
      installRunning = true;
      installPct = 10;
      installNote = event.label;
    } else if (event.phase === 'running') {
      installRunning = true;
      installPct = 55;
      installNote = event.tail[event.tail.length - 1] ?? event.rung;
    } else {
      installRunning = false;
      installPct = event.status === 'installed' ? 100 : 0;
      installDone = event.status === 'installed';
      installNote =
        event.status === 'installed'
          ? `installed: ${event.detail?.binary ?? 'chibi-bot'} → ${event.detail?.binDir ?? '~/.local/bin'}`
          : event.status === 'failed'
            ? `install failed: ${event.detail?.reason ?? 'unknown reason'}`
            : 'install cancelled';
    }
  }

  async function startInstall(): Promise<void> {
    if (installRunning) return;
    installRunning = true;
    installPct = 5;
    installNote = '$ pipx install chibi-bot — resolving…';
    try {
      await transport.invoke('install_start', { rung: null });
    } catch (err) {
      installRunning = false;
      installPct = 0;
      installNote = `install failed: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  // -- filtering --------------------------------------------------------------

  function matchesFilter(section: SectionDef, d: KeyDef): boolean {
    for (const q of [globalQuery, filters[section.id] ?? '']) {
      const t = q.trim().toLowerCase();
      if (t !== '' && !`${d.k} ${d.desc}`.toLowerCase().includes(t)) return false;
    }
    return true;
  }

  function rowHidden(section: SectionDef, d: KeyDef): boolean {
    if (!matchesFilter(section, d)) return true;
    const governor = GOVERNING.get(d.k);
    if (!governor?.appKey) return false;
    const active = governor.appKey === 'chromaLocation' ? model.chromaLocation : model.storageMode;
    return active === 'local';
  }

  function visibleRowCount(section: SectionDef): number {
    // The compat section matches like its cards do (mockup dataset.search:
    // name + URL + type), not like a key list. The placeholder row itself is
    // referenced directly (the SectionDef carries no keys, so the provenance
    // row counts stay at the mockup's 102/2/100).
    if (section.id === 'compat') return compatMatches() > 0 ? 1 : 0;
    return section.keys.filter((d) => !rowHidden(section, d)).length;
  }

  /**
   * Compat-card matches under the active global query; everything matches
   * while the query only hits the section's own key text or description.
   */
  function compatMatches(): number {
    const q = globalQuery.trim().toLowerCase();
    if (q === '') return compatInstanceCount;
    const d = compatInstancesDef;
    if (d && `${d.k} ${d.desc}`.toLowerCase().includes(q)) return compatInstanceCount;
    return filterInstances(model.compatDraft, globalQuery).length;
  }

  /** Sidebar count per section (mockup: the compat chip shows the instance count). */
  function navCount(section: SectionDef): number {
    if (section.id === 'compat') return hasQuery ? compatMatches() : compatInstanceCount;
    return hasQuery ? visibleRowCount(section) : section.keys.length;
  }

  function providerVisibleCount(group: 'set' | 'default'): number {
    return providers.keys.filter((d) => (model.isSet(d) ? 'set' : 'default') === group && !rowHidden(providers, d))
      .length;
  }

  function sectionKeys(section: SectionDef): KeyDef[] {
    return section.id === 'providers' ? model.providerOrder : section.keys;
  }

  /** Provider grouping affordance: dividers only while BOTH groups have visible rows. */
  function showProviderDividers(): boolean {
    return (
      providerSetCount > 0 &&
      providerDefCount > 0 &&
      providerVisibleCount('set') > 0 &&
      providerVisibleCount('default') > 0
    );
  }

  function scrollToSection(id: string): void {
    activeNav = id;
    document.getElementById(id)?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
  }

  // While a global search is active, keep the first section with visible rows
  // on screen so matches are never left off-viewport.
  let followedSection = '';
  $effect(() => {
    if (!hasQuery) {
      followedSection = '';
      return;
    }
    const first = SECTIONS.find((s) => visibleRowCount(s) > 0);
    if (first && first.id !== followedSection) {
      followedSection = first.id;
      scrollToSection(`sec-${first.id}`);
    }
  });

  function scrollToKey(key: string): void {
    const row = document.querySelector(`[data-rowkey="${key}"]`);
    row?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
    // Mockup behavior: a blocked save focuses the first invalid field.
    row?.querySelector<HTMLElement>('input, select, textarea')?.focus({ preventScroll: true });
  }

  // -- editing ----------------------------------------------------------------

  function setKey(key: string, value: string | boolean): void {
    model.setKey(key, value);
  }

  function appEnumValue(d: KeyDef): string {
    return d.appKey === 'chromaLocation' ? model.chromaLocation : model.storageMode;
  }

  function onAppEnumChange(d: KeyDef, value: string): void {
    model.setAppEnum(d.appKey as 'chromaLocation' | 'storageMode', value);
  }

  function failoverMode(d: KeyDef): string {
    const v = String(model.draft[d.k] ?? d.def);
    return v === 'auto' || v === 'disabled' ? v : 'custom';
  }

  function onFailoverMode(d: KeyDef, mode: string): void {
    if (mode === 'custom') {
      const current = String(model.draft[d.k] ?? '');
      if (current === 'auto' || current === 'disabled' || current === '') {
        model.setKey(d.k, d.ex ?? '');
      }
    } else {
      model.setKey(d.k, mode);
    }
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

  function toggleReveal(key: string): void {
    if (revealed[key]) delete revealed[key];
    else revealed[key] = true;
  }

  function maskOnBlur(key: string): void {
    delete revealed[key];
  }

  async function pasteSecret(key: string): Promise<void> {
    try {
      const text = await navigator.clipboard?.readText?.();
      if (typeof text === 'string' && text !== '') setKey(key, text);
    } catch {
      // Clipboard unavailable: leave the field untouched.
    }
  }

  function rangeHint(d: KeyDef): string {
    if (d.kind !== 'int' && d.kind !== 'float') return '';
    const parts: string[] = [];
    if (d.min !== undefined && d.max !== undefined) parts.push(`${d.min}–${d.max}`);
    else if (d.min !== undefined) parts.push(`≥ ${d.min}`);
    else if (d.max !== undefined) parts.push(`≤ ${d.max}`);
    if (parts.length === 0) return '';
    return ` (${parts[0]}${d.def !== '' ? `, default ${d.def}` : ''})`;
  }

  // -- appearance -------------------------------------------------------------

  async function applyTheme(t: string): Promise<void> {
    const s = appSettings.settings;
    if (!s || s.theme === t) return;
    try {
      await appSettings.save({ ...s, theme: t });
    } catch {
      // Theme persistence failing must not block the rest of the screen.
    }
  }

  // -- voice -----------------------------------------------------------------

  /** Persist one voice pref immediately (app-level prefs apply on the spot,
   * same contract as the theme). */
  async function saveVoicePref(patch: Partial<AppSettings>): Promise<void> {
    const s = appSettings.settings;
    if (!s) return;
    try {
      await appSettings.save({ ...s, ...patch });
    } catch {
      // Voice persistence failing must not block the rest of the screen.
    }
  }

  /** The saved voice name may not be in the current enumeration (voice list
   * loads asynchronously, or the system voice disappeared): keep it visible
   * so the select never silently shows a blank. */
  const savedVoiceMissing = $derived(ttsVoice !== '' && !speech.voices.some((v) => v.name === ttsVoice));

  function stepFont(delta: number): void {
    const next = appFontSize + delta;
    if (next >= FONT_MIN && next <= FONT_MAX) appFontSize = next;
  }

  // -- backend runtime ----------------------------------------------------------

  async function restartBackend(): Promise<void> {
    try {
      await transport.invoke('reconnect');
    } catch {
      // The connection store reflects the failure via backend://connection.
    }
  }

  async function stopBackend(): Promise<void> {
    try {
      await transport.invoke('shutdown_backend');
    } catch {
      // Same.
    }
  }

  async function copyPath(): Promise<void> {
    try {
      await navigator.clipboard?.writeText?.(model.path);
    } catch {
      // Clipboard unavailable.
    }
  }

  // -- save / reset / conflict --------------------------------------------------

  function flashSaved(): void {
    saveFlash = true;
    if (flashTimer) clearTimeout(flashTimer);
    flashTimer = setTimeout(() => (saveFlash = false), 1600);
  }

  async function save(): Promise<void> {
    if (saving) return;
    saveError = '';
    const firstInvalid = model.validateAll();
    if (firstInvalid) {
      scrollToKey(firstInvalid);
      return;
    }
    const compat = validateCompatInstances(model.compatDraft);
    if (!compat.ok && compat.firstBad) {
      compatRef?.focusBad(compat.firstBad);
      return;
    }
    saving = true;
    try {
      const outcome = await model.save();
      if (!outcome.ok) {
        if (outcome.conflict) return; // banner is up; the user decides
        saveError = outcome.message ?? 'Save failed.';
        return;
      }
      const s = appSettings.settings;
      if (s && appDirty) {
        await appSettings.save({
          ...s,
          backendBin: appBin.trim() === '' ? null : appBin.trim(),
          fontSize: appFontSize,
          fontFamily: appFontFamily,
        });
      }
      flashSaved();
      restartModal = true;
    } finally {
      saving = false;
    }
  }

  function reset(): void {
    model.discard();
    const s = appSettings.settings;
    if (s) {
      appBin = s.backendBin ?? '';
      appFontSize = s.fontSize;
      appFontFamily = s.fontFamily;
    }
    saveError = '';
  }

  async function restartNow(): Promise<void> {
    restartModal = false;
    await restartBackend();
  }

  function onKeydown(event: KeyboardEvent): void {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
      event.preventDefault();
      if (isDirty) void save();
    }
    if (event.key === 'Escape' && restartModal) restartModal = false;
  }
</script>

<svelte:window onkeydown={onKeydown} />

<div class="settings-page" data-testid="settings-screen">
  <header class="topbar">
    <a class="back-link" href="#/chat">
      <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true"><path d="M7.5 2L3.5 6l4 4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>
      Back to chat
    </a>
    <h1>Settings</h1>
    {#if loadError}
      <span class="load-error" role="alert" data-testid="settings-load-error">{loadError}</span>
    {/if}
    <span class="save-flash" class:visible={saveFlash} data-testid="save-flash">✓ Saved</span>
  </header>

  <div class="settings-shell">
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
          {#if globalQuery.trim() === '' || visibleRowCount(s) > 0}
            <button type="button" class="nav-link" class:active={activeNav === `sec-${s.id}`} onclick={() => scrollToSection(`sec-${s.id}`)}>
              <span>{s.title}</span>
              <span class="nav-count">{navCount(s)}</span>
            </button>
          {/if}
        {/each}
      </div>
    </nav>

    <main class="settings-content">
      {#if model.conflictVisible}
        <div class="disk-banner" role="alert" data-testid="disk-banner">
          <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true" style="flex:none;color:var(--warning)"><path d="M8 1.5l6.5 12h-13L8 1.5z" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/><path d="M8 6v3.2" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/><circle cx="8" cy="11.4" r="0.9" fill="currentColor"/></svg>
          <span class="txt"><strong>settings changed on disk.</strong>
          <code>{model.path}</code> was modified by another process while you were editing.</span>
          <button
            type="button"
            class="btn"
            data-testid="reload-disk"
            onclick={async () => {
              try {
                await model.load(true);
              } catch (err) {
                saveError = err instanceof Error ? err.message : String(err);
              }
            }}>Reload from disk</button>
          <button type="button" class="btn btn-ghost" data-testid="keep-mine" onclick={() => model.keepMine()}>Keep my changes</button>
        </div>
      {/if}

      {#if saveError}
        <div class="disk-banner error-banner" role="alert" data-testid="save-error">
          <span class="txt"><strong>save failed.</strong> {saveError}</span>
        </div>
      {/if}

      <!-- ============ Backend runtime (app-level) ============ -->
      <section class="section" id="sec-backend">
        <div class="section-head">
          <div class="section-title-row">
            <span class="section-title">Backend runtime</span>
            <span class="lvl-tag">app-level</span>
          </div>
          <p class="section-desc">The desktop app supervises chibi-bot as a child process over local stdio. These options belong to the app, not the dotenv file.</p>
        </div>
        <div class="card app-card">
          <div class="app-note">Application preference — stored by the desktop app itself, never written to <code>the settings file</code>.</div>

          <div class="row">
            <div class="label">
              <h3>Backend binary</h3>
              <p>Path to the <code>chibi-bot</code> executable. Also settable via the <code>CHIBI_BACKEND_BIN</code> environment variable, which wins if present.</p>
            </div>
            <div class="control">
              <input
                class="text-input bin-input"
                type="text"
                bind:value={appBin}
                aria-label="Backend binary path"
                data-testid="backend-bin"
              />
            </div>
          </div>

          <div class="row">
            <div class="label">
              <h3>Status</h3>
              <p>Child process spawned and supervised by the desktop app over local stdio.</p>
            </div>
            <div class="control">
              <span class="status-line" data-testid="backend-status">
                <span class="dot {backendState === 'connected' ? 'dot-ok' : 'dot-err'}"></span>
                <span>{backendState}{backendInfo?.mock ? ' · mock' : ''}{backendInfo?.protocolVersion ? ` · protocol v${backendInfo.protocolVersion}` : ''}</span>
              </span>
              <button type="button" class="btn" data-testid="backend-restart" onclick={restartBackend}>Restart</button>
              <button type="button" class="btn btn-danger" data-testid="backend-stop" onclick={stopBackend}>Stop</button>
            </div>
          </div>

          <div class="row">
            <div class="label">
              <h3>Install</h3>
              <p>Installs the backend agent into an isolated environment with pipx. Equivalent to running <code>pipx install chibi-bot</code>.</p>
            </div>
            <div class="control">
              <button type="button" class="btn btn-primary" data-testid="install-btn" disabled={installRunning} onclick={startInstall}>{installDone ? 'Reinstall / Update' : 'Install chibi-bot'}</button>
            </div>
          </div>
          {#if installNote}
            <div class="install-state" data-testid="install-state">
              <div class="progress" class:indeterminate={installRunning && installPct === 0}>
                <div class="bar" style="width:{installRunning && installPct === 0 ? 30 : installPct}%"></div>
              </div>
              <div class="note">{installNote}</div>
            </div>
          {/if}

          <div class="row">
            <div class="label">
              <h3>Settings file</h3>
              <p>All backend dotenv keys below are saved here on <strong>Save</strong>. Writes are atomic with an mtime guard against external edits.</p>
            </div>
          </div>
          <div class="row path-row">
            <div class="path-display">
              <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true" style="flex:none"><path d="M2 1.5h5L9.5 4v6.5a.5.5 0 01-.5.5H2a.5.5 0 01-.5-.5V2a.5.5 0 01.5-.5z" stroke="currentColor" stroke-width="1.1"/><path d="M7 1.5V4h2.5" stroke="currentColor" stroke-width="1.1"/></svg>
              <span class="path" data-testid="settings-path">{model.path}</span>
              <button type="button" class="copy-btn" onclick={copyPath}>Copy</button>
            </div>
          </div>
        </div>
      </section>

      <!-- ============ Appearance (app-level) ============ -->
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
                <button type="button" aria-label="Decrease font size" data-testid="font-minus" onclick={() => stepFont(-1)}>−</button>
                <span class="value" data-testid="font-value">{appFontSize} px</span>
                <button type="button" aria-label="Increase font size" data-testid="font-plus" onclick={() => stepFont(1)}>+</button>
              </div>
            </div>
          </div>

          <div class="row">
            <div class="label">
              <h3>Font family</h3>
              <p>Interface and conversation typeface.</p>
            </div>
            <div class="control">
              <select class="select" aria-label="Font family" bind:value={appFontFamily} data-testid="font-family">
                <option value="system">System</option>
                <option value="serif">Serif</option>
                <option value="mono">Monospace</option>
              </select>
            </div>
          </div>

          <div class="row-full">
            <div class="font-preview" class:serif={appFontFamily === 'serif'} class:mono={appFontFamily === 'mono'} style="--preview-size: {appFontSize}px">
              The quick brown fox jumps over the lazy dog. <span class="m">cargo build --release</span>
            </div>
          </div>
        </div>
      </section>

      <!-- ============ Voice (app-level) ============ -->
      <section class="section" id="sec-voice" data-testid="section-voice">
        <div class="section-head">
          <div class="section-title-row">
            <span class="section-title">Voice</span>
            <span class="lvl-tag">app-level</span>
          </div>
          <p class="section-desc">Local speech features: read-aloud runs on the system voices (Web Speech API), dictation on an on-device model downloaded on first use. They apply immediately and are never part of the backend configuration.</p>
        </div>
        <div class="card app-card">
          <div class="app-note">Application preference — stored by the desktop app itself, same settings file as the theme. The "Local" prefix keeps these rows apart from the cloud dotenv keys (TTS_MODEL / TTS_VOICE / STT_MODEL).</div>

          <div class="row">
            <div class="label">
              <h3>Local read aloud</h3>
              <p>Speak assistant messages with the system voices. When off, the message speaker button is hidden.</p>
            </div>
            <div class="control">
              <label class="switch">
                <input
                  type="checkbox"
                  checked={ttsEnabled}
                  aria-label="Local read aloud"
                  data-testid="control-tts-enabled"
                  onchange={(e) => void saveVoicePref({ ttsEnabled: e.currentTarget.checked })}
                />
                <span class="track"></span>
                <span class="thumb"></span>
              </label>
            </div>
          </div>

          <div class="row">
            <div class="label">
              <h3>Local read aloud rate</h3>
              <p>Utterance rate for read-aloud speech (0.5 to 2.0).</p>
            </div>
            <div class="control">
              <div class="rate-control">
                <input
                  class="rate-slider"
                  type="range"
                  min="0.5"
                  max="2"
                  step="0.1"
                  value={ttsRate}
                  aria-label="Local read aloud rate"
                  data-testid="control-tts-rate"
                  oninput={(e) => (rateUi = Number(e.currentTarget.value))}
                  onchange={(e) => void saveVoicePref({ ttsRate: Number(e.currentTarget.value) })}
                />
                <span class="rate-value" data-testid="tts-rate-value">{rateUi.toFixed(1)}×</span>
              </div>
            </div>
          </div>

          <div class="row">
            <div class="label">
              <h3>Local read aloud voice</h3>
              <p>System voice for read-aloud; empty picks the system default. Changing the voice plays a short preview in its own language.</p>
            </div>
            <div class="control">
              <select
                class="select"
                aria-label="Local read aloud voice"
                data-testid="control-tts-voice"
                value={ttsVoice}
                onchange={(e) => {
                  const name = e.currentTarget.value;
                  void saveVoicePref({ ttsVoice: name });
                  speech.previewVoice(name, ttsRate, voiceLangByName.get(name));
                }}
              >
                <option value="">System default</option>
                {#if savedVoiceMissing}
                  <option value={ttsVoice}>{ttsVoice}</option>
                {/if}
                {#each voiceGroups as group (group.lang)}
                  <optgroup label={group.label}>
                    {#each group.voices as v (v.voiceURI)}
                      <option value={v.name}>{v.name} ({v.lang})</option>
                    {/each}
                  </optgroup>
                {/each}
              </select>
            </div>
          </div>

          <div class="row">
            <div class="label">
              <h3>Local dictation language</h3>
              <p>Language hint for on-device dictation.</p>
            </div>
            <div class="control">
              <select
                class="select"
                aria-label="Local dictation language"
                data-testid="control-stt-language"
                value={sttLanguage}
                onchange={(e) => void saveVoicePref({ sttLanguage: e.currentTarget.value })}
              >
                {#each sttLanguageRows as opt (opt.value)}
                  <option value={opt.value}>{opt.label}</option>
                {/each}
              </select>
            </div>
          </div>

          <div class="row">
            <div class="label">
              <h3>Local dictation model</h3>
              <p>On-device whisper model; downloaded on first use, larger is more accurate.</p>
            </div>
            <div class="control">
              <select
                class="select"
                aria-label="Local dictation model"
                data-testid="control-stt-model"
                value={sttModel}
                onchange={(e) => void saveVoicePref({ sttModel: e.currentTarget.value })}
              >
                {#each sttModelRows as opt (opt.value)}
                  <option value={opt.value}>{opt.label}</option>
                {/each}
              </select>
              {#if sttModelHint}
                <p class="stt-hint" data-testid="stt-download-hint">{sttModelHint}</p>
              {/if}
            </div>
          </div>
        </div>
      </section>

      <!-- ============ backend dotenv sections ============ -->
      {#each SECTIONS as s (s.id)}
        {#if s.id === 'compat'}
          {#if globalQuery.trim() === '' || visibleRowCount(s) > 0}
            <!-- SectionDef-driven mount (compatible-providers/plan.md task 3):
                 the registry places the section right after Providers; the
                 widget renders the whole section incl. its instance-count chip
                 and the card filter (mockup renderCompat). -->
            <CompatProviders bind:this={compatRef} model={model} />
          {/if}
        {:else if globalQuery.trim() === '' || visibleRowCount(s) > 0}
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
                  bind:value={filters[s.id]}
                />
              </div>
            {/if}
          </div>

          <div class="card">
            {#if s.id === 'providers' && showProviderDividers()}
              <div class="group-divider" data-testid="group-divider-set">
                <span class="group-label">Configured</span>
                <span class="group-count">{providerSetCount}</span>
              </div>
            {/if}
            {#each sectionKeys(s) as d, i (d.k)}
              {#if !rowHidden(s, d)}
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
                          value={appEnumValue(d)}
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
                          type={revealed[d.k] ? 'text' : 'password'}
                          autocomplete="off"
                          spellcheck="false"
                          placeholder="not set"
                          aria-label={d.k}
                          data-testid={`control-${d.k}`}
                          value={String(model.draft[d.k] ?? '')}
                          oninput={(e) => setKey(d.k, e.currentTarget.value)}
                          onblur={() => maskOnBlur(d.k)}
                        />
                        <button type="button" class="mini-btn" title="Reveal / hide" data-testid={`reveal-${d.k}`} onclick={() => toggleReveal(d.k)}>
                          {revealed[d.k] ? 'Hide' : 'Show'}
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
                          value={failoverMode(d)}
                          onchange={(e) => onFailoverMode(d, e.currentTarget.value)}
                        >
                          {#each [...(d.opts ?? []), 'custom'] as o (o)}
                            <option value={o}>{o === 'custom' ? 'custom (chain)' : o}</option>
                          {/each}
                        </select>
                      </div>
                      {#if failoverMode(d) === 'custom'}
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
                {#if s.id === 'providers' && showProviderDividers() && model.isSet(d) && !(model.providerOrder[i + 1] && model.isSet(model.providerOrder[i + 1]))}
                  <div class="group-divider" data-testid="group-divider-default">
                    <span class="group-label">Available</span>
                    <span class="group-count">{providerDefCount}</span>
                  </div>
                {/if}
              {/if}
            {/each}
          </div>

          {#if s.searchable && (filters[s.id] ?? '').trim() !== '' && visibleRowCount(s) === 0}
            <div class="no-match" data-testid={`no-match-${s.id}`}>No keys match the filter.</div>
          {/if}
        </section>
        {/if}
      {/each}

      <!-- ============ About (app-level) ============ -->
      <section class="section" id="sec-about">
        <div class="section-head">
          <div class="section-title-row">
            <span class="section-title">About</span>
            <span class="lvl-tag">app-level</span>
          </div>
        </div>
        <div class="card app-card about-rows">
          <div class="row">
            <div class="label"><h3>Version</h3></div>
            <div class="control"><span class="status-line" data-testid="about-version">{appVersion || '—'}</span></div>
          </div>
          <div class="row">
            <div class="label"><h3>Protocol</h3></div>
            <div class="control"><span class="status-line">v{backendInfo?.protocolVersion ?? connection.ready?.protocolVersion ?? 1}</span></div>
          </div>
          <div class="row">
            <div class="label"><h3>Backend</h3></div>
            <div class="control"><span class="status-line" data-testid="about-backend">{backendInfo?.serverVersion ? `chibi-bot ${backendInfo.serverVersion}` : (backendInfo?.resolvedProgram ?? '—')}</span></div>
          </div>
          <div class="row">
            <div class="label">
              <h3>Links</h3>
              <p>Project links.</p>
            </div>
            <div class="control links-row">
              <a
                href="https://github.com/sergio/chibi-desktop"
                title="Repository"
                data-testid="settings-link-repository"
                onclick={(event) => openExternalLink(event, 'https://github.com/sergio/chibi-desktop')}
              >
                Repository
              </a>
              <a
                href="https://github.com/sergio/chibi-desktop#readme"
                title="Documentation"
                data-testid="settings-link-documentation"
                onclick={(event) => openExternalLink(event, 'https://github.com/sergio/chibi-desktop#readme')}
              >
                Documentation
              </a>
              <a
                href="https://github.com/sergio/chibi-desktop/issues"
                title="Report an issue"
                data-testid="settings-link-issues"
                onclick={(event) => openExternalLink(event, 'https://github.com/sergio/chibi-desktop/issues')}
              >
                Report an issue
              </a>
            </div>
          </div>
        </div>
      </section>

      <p class="provenance">{BACKEND_ROWS} backend keys + {APP_ROWS} app-level controls ({TOTAL_ROWS} rows) · mirrors chibi config_generator.py DEFAULT_CONFIG · DynamoDB removed · provenance: design/backend-settings-inventory.md</p>

      {#if model.unknownValues.length > 0}
        <section class="section" id="sec-other-keys" data-testid="other-keys">
          <div class="section-head">
            <div class="section-title-row">
              <span class="section-title">Other keys</span>
            </div>
            <p class="section-desc">Keys present in the file but not part of the editor registry. They are shown read-only and preserved verbatim on save.</p>
          </div>
          <div class="card app-card">
            {#each model.unknownValues as [key, value] (key)}
              <div class="row">
                <div class="label"><h3><code>{key}</code></h3></div>
                <div class="control"><span class="status-line">{value ?? '(commented out)'}</span></div>
              </div>
            {/each}
          </div>
        </section>
      {/if}
    </main>
  </div>

  <!-- unsaved-changes bar -->
  <div class="save-bar" class:visible={isDirty} role="status" data-testid="save-bar">
    <span>Unsaved changes</span>
    <span class="dirty-count" data-testid="dirty-count">{isDirty ? `${dirtyCount} changed` : ''}</span>
    <button type="button" class="btn btn-ghost" data-testid="reset-btn" onclick={reset}>Reset</button>
    <button type="button" class="btn btn-primary" data-testid="save-btn" onclick={save}>Save</button>
  </div>

  <!-- restart prompt (after save) -->
  {#if restartModal}
    <div
      class="modal-overlay"
      role="dialog"
      aria-modal="true"
      aria-labelledby="restart-title"
      tabindex="-1"
      data-testid="restart-modal"
      onclick={(e) => {
        if (e.currentTarget === e.target) restartModal = false;
      }}
      onkeydown={(e) => {
        if (e.key === 'Escape') restartModal = false;
      }}
    >
      <div class="modal">
        <h2 id="restart-title">Restart the backend?</h2>
        <p>Settings were saved to <code>{model.path}</code>. The backend reads this file at startup, so most changes only take effect after a restart.</p>
        <div class="modal-actions">
          <button type="button" class="btn btn-ghost" data-testid="restart-later" onclick={() => (restartModal = false)}>Later</button>
          <button type="button" class="btn btn-primary" data-testid="restart-now" onclick={restartNow}>Restart now</button>
        </div>
      </div>
    </div>
  {/if}
</div>

<style>
  .settings-page {
    /* The shell no longer scrolls as a page: settings own their scroller, so
       the sticky topbar and the section navigation keep working. */
    height: 100%;
    min-height: 0;
    display: flex;
    flex-direction: column;
    overflow-y: auto;
    overscroll-behavior: contain;
  }
  .topbar {
    display: flex;
    align-items: center;
    gap: var(--sp-3);
    min-height: var(--topbar-h);
    flex: none;
    padding: 0 var(--sp-5);
    border-bottom: 1px solid var(--border);
    background: var(--bg-app);
    position: sticky;
    top: 0;
    z-index: 20;
  }
  .topbar h1 {
    font-size: var(--fs-md);
    font-weight: 600;
  }
  .back-link {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: var(--fs-sm);
    color: var(--text-secondary);
    padding: 5px 10px 5px 6px;
    border-radius: var(--r-md);
    text-decoration: none;
  }
  .back-link:hover {
    background: var(--bg-elevated);
    color: var(--text-primary);
    text-decoration: none;
  }
  .load-error {
    font-size: var(--fs-xs);
    color: var(--danger);
  }
  .save-flash {
    margin-left: auto;
    font-size: var(--fs-xs);
    color: var(--success);
    opacity: 0;
    transition: opacity 0.2s ease;
  }
  .save-flash.visible {
    opacity: 1;
  }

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

  .settings-shell {
    width: 100%;
    max-width: 1080px;
    margin: 0 auto;
    padding: var(--sp-6) var(--sp-5) 140px;
    display: grid;
    grid-template-columns: 224px minmax(0, 1fr);
    gap: var(--sp-6);
    align-items: start;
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

  .settings-content {
    min-width: 0;
  }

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
  .app-note code,
  .disk-banner code,
  .modal code,
  .row .label p code {
    font-family: var(--font-mono);
    font-size: var(--fs-xs);
    color: var(--text-secondary);
  }
  .stt-hint {
    font-size: var(--fs-xs);
    color: var(--text-secondary);
    font-style: italic;
    margin-top: 6px;
  }

  .krow {
    display: grid;
    grid-template-columns: minmax(200px, 5fr) minmax(220px, 6fr);
    gap: var(--sp-4);
    padding: var(--sp-4) var(--sp-5);
    align-items: start;
  }
  .krow + .krow {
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
  .bin-input {
    width: 280px;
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

  .path-row {
    padding-top: 0;
  }
  .path-display {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    font-family: var(--font-mono);
    font-size: var(--fs-xs);
    color: var(--text-secondary);
    background: var(--bg-code);
    border: 1px solid var(--border);
    border-radius: var(--r-md);
    padding: 8px 12px;
    flex: 1;
    min-width: 0;
  }
  .path-display .path {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .copy-btn {
    margin-left: auto;
    font-size: var(--fs-xs);
    color: var(--text-secondary);
    padding: 3px 9px;
    border-radius: var(--r-sm);
    flex: none;
  }
  .copy-btn:hover {
    background: var(--bg-elevated);
    color: var(--text-primary);
  }

  .status-line {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    font-family: var(--font-mono);
    font-size: var(--fs-xs);
    color: var(--text-secondary);
  }

  .install-state {
    margin-top: var(--sp-3);
    padding: 0 var(--sp-4) var(--sp-3);
  }
  .install-state .progress {
    margin: var(--sp-2) 0;
  }
  .install-state .note {
    font-family: var(--font-mono);
    font-size: var(--fs-xs);
    color: var(--text-secondary);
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

  .rate-control {
    display: inline-flex;
    align-items: center;
    gap: var(--sp-3);
  }
  .rate-slider {
    width: 180px;
    accent-color: var(--accent);
    cursor: pointer;
  }
  .rate-value {
    font-family: var(--font-mono);
    font-size: var(--fs-sm);
    color: var(--text-primary);
    min-width: 44px;
    text-align: right;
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
  .row-full {
    padding: var(--sp-4);
  }
  .label-gap {
    margin-bottom: var(--sp-3);
  }

  .about-rows .row h3 {
    font-family: var(--font-mono);
    font-weight: 500;
  }
  .links-row {
    display: flex;
    gap: var(--sp-4);
    font-size: var(--fs-sm);
    flex-wrap: wrap;
  }

  .provenance {
    font-size: var(--fs-xs);
    color: var(--text-faint);
    font-family: var(--font-mono);
    text-align: center;
    margin-top: var(--sp-6);
  }

  .disk-banner {
    display: flex;
    align-items: center;
    gap: var(--sp-3);
    padding: 12px 16px;
    border: 1px solid var(--warn-border);
    background: var(--warn-bg);
    border-radius: var(--r-lg);
    font-size: var(--fs-sm);
    color: var(--text-primary);
    margin-bottom: var(--sp-5);
  }
  .disk-banner.error-banner {
    border-color: var(--danger-border);
    background: var(--danger-bg);
  }
  .disk-banner .txt {
    flex: 1;
    min-width: 0;
  }

  .save-bar {
    position: fixed;
    left: 50%;
    bottom: var(--sp-4);
    transform: translateX(-50%) translateY(80px);
    display: flex;
    align-items: center;
    gap: var(--sp-3);
    padding: 10px 12px 10px 16px;
    background: var(--bg-elevated);
    border: 1px solid var(--border-strong);
    border-radius: var(--r-lg);
    box-shadow: var(--shadow-pop);
    font-size: var(--fs-sm);
    color: var(--text-secondary);
    z-index: 40;
    transition: transform 0.2s ease;
  }
  .save-bar.visible {
    transform: translateX(-50%) translateY(0);
  }
  .save-bar .dirty-count {
    font-family: var(--font-mono);
    font-size: var(--fs-xs);
    color: var(--text-secondary);
  }

  .modal-overlay {
    position: fixed;
    inset: 0;
    background: var(--scrim);
    display: grid;
    place-items: center;
    z-index: 60;
  }
  .modal {
    width: min(460px, calc(100vw - 48px));
    background: var(--bg-panel);
    border: 1px solid var(--border-strong);
    border-radius: var(--r-lg);
    box-shadow: var(--shadow-pop);
    padding: var(--sp-5);
  }
  .modal h2 {
    font-size: var(--fs-lg);
    font-weight: 600;
    margin-bottom: var(--sp-2);
  }
  .modal p {
    font-size: var(--fs-sm);
    color: var(--text-secondary);
    line-height: 1.55;
    margin-bottom: var(--sp-2);
  }
  .modal-actions {
    display: flex;
    justify-content: flex-end;
    gap: var(--sp-2);
    margin-top: var(--sp-4);
  }

  textarea.text-input {
    resize: vertical;
    min-height: 72px;
    font-family: var(--font-sans);
    line-height: 1.5;
  }

  @media (max-width: 900px) {
    .settings-shell {
      grid-template-columns: 1fr;
    }
    .settings-nav {
      display: none;
    }
    .krow {
      grid-template-columns: 1fr;
    }
  }
</style>
