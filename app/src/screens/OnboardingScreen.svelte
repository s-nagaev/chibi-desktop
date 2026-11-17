<script lang="ts">
  /**
   * Onboarding wizard (§5.4, mockup `design/ui-mockup/onboarding.html`):
   * install ladder -> verify checklist -> model picker + first-run provider
   * key. All backend interaction goes through the shared transport and the
   * `OnboardingWizard` state machine in this directory; tests drive it with
   * a scripted `MockTransport`.
   */
  import { onMount } from 'svelte';
  import { ModelSelector } from '../components';
  import { router } from '../lib/router.svelte';
  import { OnboardingWizard, PROVIDER_KEYS } from './onboarding/wizard.svelte';

  const wizard = new OnboardingWizard();

  onMount(() => {
    void wizard.init();
    return () => wizard.dispose();
  });

  const STEPS: { id: 1 | 2 | 3; label: string }[] = [
    { id: 1, label: 'Install backend' },
    { id: 2, label: 'Verify' },
    { id: 3, label: 'Pick model' },
  ];

  let copied = $state(false);

  // Mirror the picked default model to localStorage: `AppSettings` carries no
  // default-model field on the wire yet (reported to the PM), so the mirror
  // is the persistence path until a sanctioned field exists.
  $effect(() => {
    if (wizard.model) {
      try {
        localStorage.setItem('chibi-onboard-model', wizard.model);
      } catch {
        // Private mode: the in-memory pick still applies to the session.
      }
    }
  });

  function copyCommand(): void {
    if (navigator.clipboard) {
      void navigator.clipboard.writeText('pipx install chibi-bot').catch(() => {});
    }
    copied = true;
    setTimeout(() => (copied = false), 1200);
  }

  function finish(): void {
    if (!wizard.canFinish) return;
    router.navigate('chat');
  }
</script>

<section class="onboarding" data-testid="onboarding-screen">
  <div class="wizard">
    <div class="welcome">
      <div class="logo">c</div>
      <h1>Welcome to chibi</h1>
      <p>Your local coding agent, on your machine. Three quick steps and you're chatting.</p>
    </div>

    <div class="steps" aria-label="Progress" data-testid="step-indicator">
      {#each STEPS as entry, i (entry.id)}
        {#if i > 0}<span class="step-line"></span>{/if}
        <div
          class="step-ind"
          class:active={wizard.step === entry.id}
          class:done={wizard.step > entry.id}
          data-step={entry.id}
          data-testid={'step-' + entry.id}
        >
          <span class="num">{wizard.step > entry.id ? '✓' : entry.id}</span>
          <span>{entry.label}</span>
        </div>
      {/each}
    </div>

    <div class="panel-card">
      <!-- Step 1: install ladder -->
      {#if wizard.step === 1}
        <section class="panel" data-testid="panel-1">
          <h2>Find your backend</h2>
          <p class="lede">
            chibi desktop is a <b>frontend</b> — the agent brain lives in a separate CLI,
            <b>chibi-bot</b>. The app was built to work with it, but it doesn't ship it.
          </p>

          {#if wizard.plan && !wizard.plan.python}
            <div class="missing" data-testid="missing-python">
              <span>
                <b>No Python 3.11+ found</b> — the installer needs an interpreter to build on
              </span>
            </div>
          {:else}
            <div class="missing" data-testid="missing-backend">
              <span><b>chibi-bot not found</b> — checked PATH, pipx and ~/.local/bin</span>
            </div>
          {/if}

          <div class="cmd-block">
            <span class="prompt">$</span>
            <span class="cmd-text">pipx install chibi-bot</span>
            <button type="button" class="code-copy" onclick={copyCommand} data-testid="copy-cmd">
              {copied ? 'Copied' : 'Copy'}
            </button>
          </div>

          {#if wizard.plan}
            <div class="rungs" data-testid="install-rungs">
              {#each wizard.plan.rungs.filter((rung) => rung.applicable) as rung (rung.id)}
                <label class="rung">
                  <input
                    type="radio"
                    name="install-rung"
                    value={rung.id}
                    checked={(wizard.plan?.recommended ?? 'pipx') === rung.id}
                    disabled={wizard.installBusy}
                  />
                  <span>{rung.label}{wizard.plan?.recommended === rung.id ? ' (recommended)' : ''}</span>
                </label>
              {/each}
            </div>
          {:else if !wizard.installBusy}
            <p class="probe-note" data-testid="probe-note">Probing your environment…</p>
          {/if}

          {#if wizard.install.kind === 'running'}
            <div class="install-progress" data-testid="install-progress">
              <p class="install-status">Running <b>{wizard.install.label}</b>…</p>
              <div class="progress indeterminate"><div class="bar"></div></div>
              {#if wizard.install.tail.length > 0}
                <pre class="install-tail" data-testid="install-tail">{wizard.install.tail.join('\n')}</pre>
              {/if}
              <button
                type="button"
                class="btn"
                onclick={() => wizard.cancelInstall()}
                data-testid="cancel-install"
              >
                Cancel
              </button>
            </div>
          {:else if wizard.install.kind === 'installed'}
            <div class="install-progress ok" data-testid="install-finished-installed">
              <p class="install-status">✓ chibi-bot installed</p>
              {#if wizard.install.binary}
                <p class="install-detail">{wizard.install.binary}</p>
              {/if}
              {#if wizard.install.tail.length > 0}
                <pre class="install-tail" data-testid="install-tail">{wizard.install.tail.join('\n')}</pre>
              {/if}
            </div>
          {:else if wizard.install.kind === 'failed'}
            <div class="install-progress bad" data-testid="install-finished-failed">
              <p class="install-status">
                Install failed{wizard.install.code ? ` (${wizard.install.code})` : ''}
              </p>
              <p class="install-detail" data-testid="install-reason">{wizard.install.reason}</p>
              {#if wizard.install.tail.length > 0}
                <pre class="install-tail" data-testid="install-tail">{wizard.install.tail.join('\n')}</pre>
              {/if}
            </div>
          {:else if wizard.install.kind === 'cancelled'}
            <div class="install-progress" data-testid="install-finished-cancelled">
              <p class="install-status">Install cancelled.</p>
            </div>
          {/if}

          {#if wizard.commandError}
            <p class="command-error" data-testid="command-error">{wizard.commandError}</p>
          {/if}

          <div class="nav">
            <button type="button" class="skip" onclick={finish} data-testid="skip-btn">
              Skip for now
            </button>
            <span class="spacer"></span>
            <span class="hint">
              {wizard.install.kind === 'installed'
                ? 'backend verified and persisted'
                : wizard.install.kind === 'running'
                  ? `running ${wizard.install.rung}…`
                  : 'takes about 30 seconds'}
            </span>
            {#if wizard.install.kind === 'installed'}
              <button
                type="button"
                class="btn btn-primary"
                onclick={() => wizard.gotoStep(2)}
                data-testid="install-continue"
              >
                Continue
              </button>
            {:else if wizard.install.kind === 'failed' || wizard.install.kind === 'cancelled'}
              <button
                type="button"
                class="btn btn-primary"
                onclick={() => wizard.resetInstall()}
                data-testid="install-retry"
              >
                Try again
              </button>
            {:else}
              <button
                type="button"
                class="btn btn-primary"
                disabled={wizard.installBusy || !wizard.plan}
                onclick={(event) => {
                  const form = (event.currentTarget as HTMLButtonElement).closest('.panel');
                  const picked = form?.querySelector<HTMLInputElement>(
                    'input[name="install-rung"]:checked',
                  );
                  void wizard.startInstall(picked?.value);
                }}
                data-testid="install-btn"
              >
                {wizard.installBusy ? 'Installing…' : 'Install chibi-bot'}
              </button>
            {/if}
          </div>

          <div class="explain">
            <b>How it works:</b> the desktop app acts as the <b>parent process</b> — it launches
            chibi-bot as its <b>child</b>, talks to it over a local stdio connection, and restarts
            it if it ever crashes. Nothing runs on remote servers; your code stays on your machine.
          </div>
        </section>
      {:else if wizard.step === 2}
        <!-- Step 2: verify checklist -->
        <section class="panel" data-testid="panel-2">
          <h2>Verify the backend</h2>
          <p class="lede">Spawning the child process and shaking hands on the wire protocol…</p>

          <div class="checklist" data-testid="checklist">
            {#each wizard.checks as check (check.id)}
              <div
                class="check-item"
                class:pass={check.status === 'pass'}
                class:fail={check.status === 'fail'}
                data-check={check.id}
                data-testid={'check-' + check.id}
              >
                <span class="mark" data-testid={'check-mark-' + check.id}>
                  {check.status === 'pass' ? '✓' : check.status === 'fail' ? '✕' : ''}
                </span>
                <span class="check-label">{check.label}</span>
                {#if check.detail}<span class="check-detail">{check.detail}</span>{/if}
              </div>
            {/each}
          </div>

          <div
            class="progress"
            class:indeterminate={wizard.verifying && wizard.checksPassedCount === 0}
            data-testid="verify-progress"
          >
            <div
              class="bar"
              style:width={`${(wizard.checksPassedCount / wizard.checks.length) * 100}%`}
            ></div>
          </div>

          <div class="nav">
            <button
              type="button"
              class="btn btn-ghost"
              onclick={() => wizard.gotoStep(1)}
              data-testid="back-2"
            >
              Back
            </button>
            <span class="spacer"></span>
            <button
              type="button"
              class="btn btn-ghost"
              onclick={() => wizard.runChecks()}
              disabled={wizard.verifying}
              data-testid="verify-again"
            >
              Run again
            </button>
            <button
              type="button"
              class="btn btn-primary"
              disabled={!wizard.allChecksPassed}
              onclick={() => wizard.gotoStep(3)}
              data-testid="verify-continue"
            >
              Continue
            </button>
          </div>

          <div class="explain">
            Each check maps to a bridge query the chat UI listens to. If a check fails here, it
            will fail there, so we catch it early.
          </div>
        </section>
      {:else}
        <!-- Step 3: model picker + provider key -->
        <section class="panel" data-testid="panel-3">
          <h2>Pick a default model</h2>
          <p class="lede">You can switch models per thread at any time with the selector in the composer.</p>

          <div class="model-row">
            <ModelSelector
              bind:value={wizard.model}
              options={wizard.modelOptions}
              label="Default model"
              id="onboarding-model-select"
              disabled={wizard.modelOptions.length === 0}
            />
          </div>
          {#if wizard.modelsLoaded && wizard.models.length === 0}
            <p class="model-desc" data-testid="model-none">
              This backend advertises no model catalog, so there is nothing to pick here. The
              composer selector fills in once a provider is configured.
            </p>
          {/if}

          {#if wizard.providerKeyRequired}
            <div class="provider-key" data-testid="provider-key-panel">
              <h3>Add a provider key</h3>
              <p class="lede">
                The backend needs at least one LLM provider key in
                <code>~/chibi-bot/settings</code> before it can answer.
              </p>
              <div class="key-row">
                <select
                  class="key-select"
                  bind:value={wizard.providerKeyChoice}
                  data-testid="provider-key-select"
                  aria-label="Provider key"
                >
                  {#each PROVIDER_KEYS as key (key)}
                    <option value={key}>{key}</option>
                  {/each}
                </select>
                <input
                  class="text-input key-input"
                  type="password"
                  placeholder="paste key"
                  bind:value={wizard.providerKeyValue}
                  data-testid="provider-key-input"
                  aria-label="Provider key value"
                />
                <button
                  type="button"
                  class="btn"
                  disabled={wizard.providerKeyValue.trim() === ''}
                  onclick={() => wizard.saveProviderKey()}
                  data-testid="provider-key-save"
                >
                  Save
                </button>
              </div>
              {#if wizard.providerKeySavedKey}
                <p class="key-saved" data-testid="provider-key-saved">
                  ✓ {wizard.providerKeySavedKey} saved
                </p>
              {/if}
            </div>
          {/if}

          <div class="nav">
            <button
              type="button"
              class="btn btn-ghost"
              onclick={() => wizard.gotoStep(2)}
              data-testid="back-3"
            >
              Back
            </button>
            <span class="spacer"></span>
            <button
              type="button"
              class="btn btn-primary"
              disabled={!wizard.canFinish}
              onclick={finish}
              data-testid="start-chatting"
            >
              Start chatting →
            </button>
          </div>
        </section>
      {/if}
    </div>
  </div>
</section>

<style>
  .onboarding {
    flex: 1;
    min-height: 0;
    display: flex;
    align-items: flex-start;
    justify-content: center;
    padding: var(--sp-6) var(--sp-5);
    /* Same reason as settings: the wizard scrolls inside itself instead of
       relying on a page scrollbar. */
    overflow-y: auto;
    overscroll-behavior: contain;
  }
  .wizard {
    width: 100%;
    max-width: 620px;
    /* Auto margins center the wizard while there is room and keep its top
       reachable when it is taller than the viewport. */
    margin: auto 0;
  }

  .welcome {
    text-align: center;
    margin-bottom: var(--sp-6);
  }
  .welcome .logo {
    width: 56px;
    height: 56px;
    margin: 0 auto var(--sp-4);
    display: grid;
    place-items: center;
    border-radius: 16px;
    background: var(--accent);
    color: var(--accent-ink);
    font-size: 28px;
    font-weight: 700;
    box-shadow: 0 8px 24px var(--accent-shadow);
  }
  .welcome h1 {
    font-size: var(--fs-2xl);
    font-weight: 650;
    letter-spacing: -0.02em;
    margin-bottom: var(--sp-2);
  }
  .welcome p {
    color: var(--text-secondary);
    max-width: 460px;
    margin: 0 auto;
    font-size: var(--fs-md);
  }

  .steps {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: var(--sp-2);
    margin-bottom: var(--sp-5);
  }
  .step-ind {
    display: flex;
    align-items: center;
    gap: 7px;
    font-size: var(--fs-xs);
    color: var(--text-faint);
  }
  .step-ind .num {
    width: 22px;
    height: 22px;
    display: grid;
    place-items: center;
    border-radius: 50%;
    border: 1px solid var(--border-strong);
    font-family: var(--font-mono);
    font-size: var(--fs-xs);
  }
  .step-ind.active {
    color: var(--text-secondary);
  }
  .step-ind.active .num {
    background: var(--accent);
    border-color: var(--accent);
    color: var(--accent-ink);
    font-weight: 700;
  }
  .step-ind.done {
    color: var(--success);
  }
  .step-ind.done .num {
    border-color: var(--success);
    color: var(--success);
  }
  .step-line {
    width: 36px;
    height: 1px;
    background: var(--border-strong);
  }

  .panel-card {
    background: var(--bg-panel);
    border: 1px solid var(--border);
    border-radius: var(--r-lg);
    padding: var(--sp-6);
  }
  .panel h2 {
    font-size: var(--fs-xl);
    font-weight: 650;
    letter-spacing: -0.01em;
    margin-bottom: var(--sp-2);
  }
  .panel h3 {
    font-size: var(--fs-lg);
    font-weight: 600;
    margin-bottom: var(--sp-2);
  }
  .panel .lede {
    color: var(--text-secondary);
    font-size: var(--fs-md);
    margin-bottom: var(--sp-5);
  }
  .panel .lede b {
    color: var(--text-primary);
    font-weight: 600;
  }

  .missing {
    display: flex;
    align-items: center;
    gap: var(--sp-3);
    padding: var(--sp-3) var(--sp-4);
    border: 1px solid var(--warn-border);
    background: var(--warn-bg);
    border-radius: var(--r-md);
    font-size: var(--fs-sm);
    color: var(--warning);
    margin-bottom: var(--sp-4);
  }
  .missing b {
    color: var(--warning);
  }

  .cmd-block {
    background: var(--bg-code);
    border: 1px solid var(--border);
    border-radius: var(--r-md);
    padding: var(--sp-3) var(--sp-4);
    font-family: var(--font-mono);
    font-size: var(--fs-sm);
    color: var(--text-primary);
    display: flex;
    align-items: center;
    gap: var(--sp-3);
  }
  .cmd-block .prompt {
    color: var(--text-faint);
    user-select: none;
  }
  .cmd-block .cmd-text {
    flex: 1;
    overflow-x: auto;
    white-space: nowrap;
  }

  .rungs {
    display: flex;
    flex-direction: column;
    gap: var(--sp-1);
    margin: var(--sp-4) 0;
  }
  .rung {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    font-family: var(--font-mono);
    font-size: var(--fs-sm);
    color: var(--text-secondary);
  }
  .probe-note {
    font-size: var(--fs-sm);
    color: var(--text-muted);
    margin: var(--sp-4) 0;
  }

  .install-progress {
    margin: var(--sp-4) 0;
    padding: var(--sp-3) var(--sp-4);
    border: 1px solid var(--border);
    border-radius: var(--r-md);
    background: var(--bg-code);
  }
  .install-progress.ok {
    border-color: var(--success-border);
  }
  .install-progress.bad {
    border-color: var(--danger-border);
  }
  .install-progress .install-status {
    font-size: var(--fs-sm);
    margin-bottom: var(--sp-2);
  }
  .install-progress .install-detail {
    font-family: var(--font-mono);
    font-size: var(--fs-xs);
    color: var(--text-muted);
    margin-bottom: var(--sp-2);
  }
  .install-tail {
    max-height: 180px;
    overflow-y: auto;
    margin: var(--sp-2) 0;
    font-size: var(--fs-xs);
  }

  .command-error {
    color: var(--danger);
    font-size: var(--fs-sm);
    margin-bottom: var(--sp-3);
  }

  .checklist {
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
    margin-bottom: var(--sp-4);
  }
  .check-item {
    display: flex;
    align-items: center;
    gap: var(--sp-3);
    padding: 10px 14px;
    border: 1px solid var(--border);
    border-radius: var(--r-md);
    background: var(--bg-code);
    font-family: var(--font-mono);
    font-size: var(--fs-sm);
    color: var(--text-muted);
  }
  .check-item .mark {
    width: 18px;
    height: 18px;
    flex: none;
    display: grid;
    place-items: center;
    border-radius: 50%;
    border: 1px solid var(--border-strong);
    color: transparent;
    font-size: 11px;
  }
  .check-item .check-detail {
    margin-left: auto;
    color: var(--text-faint);
    font-size: var(--fs-xs);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    max-width: 45%;
  }
  .check-item.pass {
    border-color: var(--success-border);
    color: var(--text-secondary);
  }
  .check-item.pass .mark {
    background: var(--success);
    border-color: var(--success);
    color: var(--check-ink);
  }
  .check-item.fail {
    border-color: var(--danger-border);
    color: var(--text-secondary);
  }
  .check-item.fail .mark {
    background: var(--danger);
    border-color: var(--danger);
    color: var(--check-ink);
  }

  .model-row {
    margin-bottom: var(--sp-2);
  }
  .model-desc {
    font-size: var(--fs-sm);
    color: var(--text-muted);
    margin-bottom: var(--sp-5);
  }

  .provider-key {
    margin: var(--sp-4) 0;
    padding: var(--sp-4);
    border: 1px solid var(--warn-border);
    border-radius: var(--r-md);
    background: var(--bg-code);
  }
  .provider-key .lede {
    margin-bottom: var(--sp-3);
  }
  .key-row {
    display: flex;
    gap: var(--sp-2);
    align-items: center;
  }
  .key-select {
    padding: var(--sp-1) var(--sp-2);
    border-radius: var(--r-sm);
    border: 1px solid var(--border-strong);
    background: var(--bg-elevated);
    color: var(--text-primary);
    font-family: var(--font-mono);
    font-size: var(--fs-xs);
  }
  .key-input {
    flex: 1;
  }
  .key-saved {
    margin-top: var(--sp-2);
    font-size: var(--fs-sm);
    color: var(--success);
  }

  .nav {
    display: flex;
    align-items: center;
    margin-top: var(--sp-5);
    gap: var(--sp-2);
  }
  .nav .spacer {
    flex: 1;
  }
  .nav .hint {
    font-size: var(--fs-xs);
    color: var(--text-faint);
    margin-right: var(--sp-3);
  }
  .skip {
    font-size: var(--fs-sm);
    color: var(--text-muted);
    padding: 7px 12px;
    border-radius: var(--r-md);
  }
  .skip:hover {
    color: var(--text-primary);
    background: var(--bg-elevated);
  }

  .explain {
    margin-top: var(--sp-5);
    padding-top: var(--sp-4);
    border-top: 1px solid var(--border);
    font-size: var(--fs-sm);
    color: var(--text-muted);
    line-height: 1.6;
  }
  .explain b {
    color: var(--text-secondary);
    font-weight: 600;
  }
</style>
