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
  import { onMount } from 'svelte';

  import { openExternalLink } from '../lib/openExternal';
  import { router } from '../lib/router.svelte';
  import { connection } from '../stores/connection.svelte';
  import { appSettings } from '../stores/settings.svelte';
  import { speech } from '../lib/speech.svelte';
  import { transport } from '../transport';
  import {
    EVENT_INSTALL_PROGRESS,
    asCmdError,
    type BackendInfo,
    type InstallProgressEvent,
  } from '../transport/types';
  import {
    APP_ROWS,
    BACKEND_ROWS,
    SECTIONS,
    TOTAL_ROWS,
  } from './settings/registry';
  import { SettingsModel } from './settings/model.svelte';
  import CompatProviders from './settings/CompatProviders.svelte';
  import SettingsAppearanceCard from './settings/SettingsAppearanceCard.svelte';
  import SettingsNav from './settings/SettingsNav.svelte';
  import SettingsSection from './settings/SettingsSection.svelte';
  import SettingsVoiceBlock from './settings/SettingsVoiceBlock.svelte';
  import { validateCompatInstances } from './settings/compat-ui';
  import { sectionVisible } from './settings/settingsActions';
  import { resolveBackendUpdateState } from './settings/version';

  const model = new SettingsModel();
  let compatRef: ReturnType<typeof CompatProviders> | null = $state(null);
  let navRef: ReturnType<typeof SettingsNav> | null = $state(null);

  // -- app-level prefs (draft of the `AppSettings` document fields) ----------
  let appBin = $state('');
  let appFontSize = $state(14);
  let appFontFamily = $state('system');

  // -- screen state -----------------------------------------------------------
  let globalQuery = $state('');
  let filters = $state<Record<string, string>>({});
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
  // -- backend update check (`check_backend_update`, cached ~7 min on the Rust side)
  let pypiLatest = $state<string | null>(null);
  let updateError = $state('');

  const appDirty = $derived.by(() => {
    const s = appSettings.settings;
    if (!s) return false;
    return (s.backendBin ?? '') !== appBin || s.fontSize !== appFontSize || s.fontFamily !== appFontFamily;
  });
  const dirtyCount = $derived(model.changedCount + (appDirty ? 1 : 0));
  const isDirty = $derived(dirtyCount > 0);
  const backendState = $derived(connection.connection.state);
  const protocolVersion = $derived(
    backendInfo?.protocolVersion ?? connection.ready?.protocolVersion ?? 1,
  );
  const desktopVersionLabel = $derived(appVersion ? `Chibi Desktop ${appVersion}` : '—');
  const backendVersionLabel = $derived(
    backendInfo?.serverVersion
      ? `chibi-bot ${backendInfo.serverVersion} (protocol v${protocolVersion})`
      : (backendInfo?.resolvedProgram ?? '—'),
  );
  const updateState = $derived(
    resolveBackendUpdateState(backendInfo?.serverVersion, pypiLatest),
  );
  const updateStatusLabel = $derived.by(() => {
    if (updateState === 'update-available') {
      return `Update available: ${backendInfo?.serverVersion} -> ${pypiLatest}`;
    }
    if (updateState === 'up-to-date') return 'Up to date';
    // A local build ahead of PyPI gets no update offer, just its own version.
    if (updateState === 'local-newer') return `Local build ${backendInfo?.serverVersion} is ahead of PyPI`;
    return '';
  });
  const installLabel = $derived.by(() => {
    if (updateState === 'update-available') return 'Update chibi-bot';
    if (backendInfo?.serverVersion) return 'Reinstall';
    return installDone ? 'Reinstall / Update' : 'Install chibi-bot';
  });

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

  // Update checks fire on mount (when already connected) and again on every
  // transition back to `connected`, i.e. after each reconnect event. The
  // command caches on the Rust side, so repeated calls stay cheap.
  $effect(() => {
    if (backendState === 'connected') void checkBackendUpdate();
  });

  /** Status-bar deep-links (`#/settings/theme`): scroll to + flash the theme section. */
  function consumeDeepLink(): void {
    if (router.settingsAnchor === '') return;
    const anchor = router.settingsAnchor;
    router.settingsAnchor = '';
    if (anchor !== 'theme') return;
    navRef?.scrollToSection('sec-appearance');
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
    await refreshBackendInfo();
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

  /** Effective backend resolution + live version, for the status/update rows. */
  async function refreshBackendInfo(): Promise<void> {
    try {
      backendInfo = await transport.invoke('get_backend_info');
    } catch {
      // Version display is cosmetic; ignore a missing command.
    }
  }

  /** Readable text for a rejected command: it rejects with a `CmdError
   * `{ code, message }` (a plain object, not an `Error`) whose `message` the
   * backend already spelled out, so `String` on it would render `[object
   * Object]`. */
  function cmdErrorText(err: unknown): string {
    return asCmdError(err)?.message ?? (err instanceof Error ? err.message : String(err));
  }

  async function onInstallProgress(event: InstallProgressEvent): Promise<void> {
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
            ? `install failed: ${cmdErrorText(event.detail?.reason ?? 'unknown reason')}`
            : 'install cancelled';
      // The desktop restarted the backend after a successful install; the
      // version row and the update offer must reflect the new handshake.
      if (event.status === 'installed') void refreshBackendInfo();
    }
  }

  /** The install mode matching the current backend state: update offer →
   * upgrade, installed backend → reinstall, nothing installed → default
   * (fresh install). */
  function installMode(): 'upgrade' | 'reinstall' | null {
    if (updateState === 'update-available') return 'upgrade';
    if (backendInfo?.serverVersion) return 'reinstall';
    return null;
  }

  async function startInstall(): Promise<void> {
    if (installRunning) return;
    installRunning = true;
    installPct = 5;
    const mode = installMode();
    installNote =
      mode === 'upgrade'
        ? '$ pipx upgrade chibi-bot — resolving…'
        : mode === 'reinstall'
          ? '$ pipx install --force chibi-bot — resolving…'
          : '$ pipx install chibi-bot — resolving…';
    try {
      await transport.invoke('install_start', { rung: null, mode });
    } catch (err) {
      installRunning = false;
      installPct = 0;
      installNote = `install failed: ${cmdErrorText(err)}`;
    }
  }

  function sectionShown(id: string): boolean {
    const section = SECTIONS.find((s) => s.id === id);
    return section !== undefined && sectionVisible(section, globalQuery, filters[id] ?? '', model);
  }

  function scrollToKey(key: string): void {
    const row = document.querySelector(`[data-rowkey="${key}"]`);
    row?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
    // Mockup behavior: a blocked save focuses the first invalid field.
    row?.querySelector<HTMLElement>('input, select, textarea')?.focus({ preventScroll: true });
  }

  // -- backend runtime ----------------------------------------------------------

  async function checkBackendUpdate(): Promise<void> {
    try {
      const result = await transport.invoke('check_backend_update');
      pypiLatest = result.latest ?? null;
      updateError = result.error ?? '';
    } catch (err) {
      // Unreachable PyPI or a missing command: a small note, the section
      // (Restart/Stop included) keeps working.
      pypiLatest = null;
      updateError = cmdErrorText(err);
    }
  }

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
    <SettingsNav bind:this={navRef} {model} {filters} bind:globalQuery />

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
                <span>{backendState}{backendInfo?.serverVersion ? ` · chibi-bot ${backendInfo.serverVersion}` : ''}{backendInfo?.mock ? ' · mock' : ''}{backendInfo?.protocolVersion ? ` · protocol v${backendInfo.protocolVersion}` : ''}</span>
              </span>
              <button type="button" class="btn" data-testid="backend-restart" onclick={restartBackend}>Restart</button>
              <button type="button" class="btn btn-danger" data-testid="backend-stop" onclick={stopBackend}>Stop</button>
            </div>
          </div>

          <div class="row">
            <div class="label">
              <h3>Install</h3>
              <p>Installs the backend agent into an isolated environment with pipx. With a backend installed, the button becomes Reinstall (<code>pipx install --force chibi-bot</code>) or Update (<code>pipx upgrade chibi-bot</code>) when a newer release is on PyPI.</p>
            </div>
            <div class="control">
              <button type="button" class="btn btn-primary" data-testid="install-btn" disabled={installRunning} onclick={startInstall}>{installLabel}</button>
            </div>
          </div>

          {#if backendInfo?.serverVersion}
            <div class="row">
              <div class="label">
                <h3>Updates</h3>
                <p>Latest <code>chibi-bot</code> release on PyPI, checked against the running backend.</p>
              </div>
              <div class="control">
                <span class="status-line" data-testid="backend-update-status">{updateStatusLabel || '—'}</span>
                {#if updateError}
                  <span class="update-error" data-testid="backend-update-error">update check failed: {updateError}</span>
                {/if}
              </div>
            </div>
          {/if}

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
      <SettingsAppearanceCard bind:fontSize={appFontSize} bind:fontFamily={appFontFamily} {themeFlash} />

      <!-- ============ Voice (app-level) ============ -->
      <SettingsVoiceBlock />

      <!-- ============ backend dotenv sections ============ -->
      {#each SECTIONS as s (s.id)}
        {#if s.id === 'compat'}
          {#if sectionShown(s.id)}
            <!-- SectionDef-driven mount (compatible-providers/plan.md task 3):
                 the registry places the section right after Providers; the
                 widget renders the whole section incl. its instance-count chip
                 and the card filter (mockup renderCompat). -->
            <CompatProviders bind:this={compatRef} model={model} />
          {/if}
        {:else if sectionShown(s.id)}
          <SettingsSection {model} section={s} {globalQuery} filter={filters[s.id] ?? ''} onfilter={(value) => (filters[s.id] = value)} />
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
            <div class="control"><span class="status-line" data-testid="about-version">{desktopVersionLabel}</span></div>
          </div>
          <div class="row">
            <div class="label"><h3>Protocol</h3></div>
            <div class="control"><span class="status-line">v{protocolVersion}</span></div>
          </div>
          <div class="row">
            <div class="label"><h3>Backend</h3></div>
            <div class="control"><span class="status-line" data-testid="about-backend">{backendVersionLabel}</span></div>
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

  .row {
    display: flex;
    align-items: center;
    gap: var(--sp-4);
    padding: var(--sp-4);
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
  .row + .row {
    border-top: 1px solid var(--border);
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

  .update-error {
    display: block;
    margin-top: var(--sp-1);
    font-size: var(--fs-xs);
    color: var(--warning);
  }

  .bin-input {
    width: 280px;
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

  @media (max-width: 900px) {
    .settings-shell {
      grid-template-columns: 1fr;
    }
  }
</style>
