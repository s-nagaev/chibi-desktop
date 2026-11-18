/**
 * Onboarding wizard state (design-doc §5.4, mockup `design/ui-mockup/onboarding.html`).
 *
 * Three steps per the mockup: the pipx install ladder (driven through the
 * `install_*` commands and `backend://install_progress` events), the verify
 * checklist (spawn / handshake / command advertisement against the live
 * bridge queries) and the final model picker with the first-run provider-key
 * entry. The screen never touches Tauri APIs and never runs an installer
 * itself: everything goes through the shared transport, so tests script a
 * `MockTransport` and drive the very same code path.
 *
 * Two known wire gaps (reported to the PM, implemented locally):
 * - `AppSettings` carries no default-model field, so the picked model is
 *   mirrored to localStorage (`chibi-onboard-model`) the same way the theme
 *   pre-paint mirror works, until a sanctioned field exists.
 * - `CHIBI_ENV=dev` (§5.4 suppression) has no queryable surface; the mock
 *   flag of `get_backend_info` stands in for the dev-session detection.
 */
import { transport } from '../../transport';
import {
  toGroupedModelOptions,
  type GroupedModelOptions,
} from '../../components/modelOptions';
import type {
  InstallPlan,
  InstallProgressEvent,
  ModelEntry,
  SettingsSnapshot,
} from '../../transport/types';
import { EVENT_INSTALL_PROGRESS } from '../../transport/types';

export type WizardStep = 1 | 2 | 3;

/** Rung ids are the stable wire ids of `install.rs` (`rung_id`). */
export type RungId = 'pipx' | 'venv' | 'pipUser' | 'breakSystemPackages';

/** Ladder lifecycle as the screen renders it. */
export type InstallState =
  | { kind: 'idle' }
  | { kind: 'running'; rung: string; label: string; tail: string[] }
  | { kind: 'installed'; rung: string; tail: string[]; binary?: string; binDir?: string }
  | { kind: 'failed'; rung: string; tail: string[]; reason: string; code?: string }
  | { kind: 'cancelled'; rung: string };

export interface CheckItem {
  id: 'binary' | 'connect' | 'handshake' | 'commands';
  label: string;
  status: 'pending' | 'pass' | 'fail';
  detail?: string;
}

const CHECK_DEFS: { id: CheckItem['id']; label: string }[] = [
  { id: 'binary', label: 'backend binary resolved' },
  { id: 'connect', label: 'spawn backend child · stdio' },
  { id: 'handshake', label: 'handshake · protocol v1' },
  { id: 'commands', label: 'command advertisement' },
];

/**
 * The provider keys of the vendored settings template (§5.5), in template
 * order. The first-run key entry offers exactly these; any other dotenv key
 * stays the settings editor's business.
 */
export const PROVIDER_KEYS: readonly string[] = [
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'GEMINI_API_KEY',
  'GROK_API_KEY',
  'MISTRALAI_API_KEY',
  'ALIBABA_API_KEY',
  'DEEPSEEK_API_KEY',
  'MINIMAX_API_KEY',
  'MOONSHOTAI_API_KEY',
  'ZHIPUAI_API_KEY',
  'OPENROUTER_API_KEY',
  'MELIOUS_API_KEY',
  'LYCEUM_API_KEY',
  'GREENPT_API_KEY',
  'NOVITA_AI_API_KEY',
  'MIMO_API_KEY',
  'CHEAPERINFERENCE_API_KEY',
  'DEEPINFRA_API_KEY',
  'TOGETHER_API_KEY',
  'FIREWORKS_API_KEY',
  'NEBIUS_API_KEY',
  'BASETEN_API_KEY',
  'SAMBANOVA_API_KEY',
  'SILICONFLOW_API_KEY',
  'PARASAIL_API_KEY',
  'FEATHERLESS_API_KEY',
  'ENTRIM_API_KEY',
  'CLOUDFLARE_API_KEY',
  'CUSTOMOPENAI_API_KEY',
  'SUNO_API_ORG_API_KEY',
  'ELEVEN_LABS_API_KEY',
];

const MODEL_MIRROR_KEY = 'chibi-onboard-model';

/**
 * The picked default model, as mirrored earlier (the mirror stores the model
 * id). Kept even when the catalog does not carry it: the selector marks an
 * unknown id instead of silently resetting the user's pick.
 */
function readMirroredModel(): string | undefined {
  try {
    const stored = localStorage.getItem(MODEL_MIRROR_KEY);
    return stored && stored.length > 0 ? stored : undefined;
  } catch {
    return undefined;
  }
}

export class OnboardingWizard {
  step = $state<WizardStep>(1);
  plan = $state<InstallPlan | null>(null);
  install = $state<InstallState>({ kind: 'idle' });
  checks = $state<CheckItem[]>(CHECK_DEFS.map((def) => ({ ...def, status: 'pending' })));
  verifying = $state(false);
  /** Last command failure message, rendered inline near the nav. */
  commandError = $state<string | null>(null);
  /** Whether the backend session is a mock/dev one (suppresses the key screen). */
  devSession = $state(false);
  model = $state<string | undefined>(readMirroredModel());
  /** Backend-advertised model catalog (`list_models`, capability-gated). */
  models = $state<ModelEntry[]>([]);
  /** The catalog fetch has settled (loaded, refused or failed). */
  modelsLoaded = $state(false);
  /** Provider-key panel inputs. */
  providerKeyChoice = $state<string>(PROVIDER_KEYS[0]);
  providerKeyValue = $state('');
  providerKeySavedKey = $state<string | null>(null);

  private providerKeyMissing = $state(false);
  private started = false;
  private unlisten: (() => void) | null = null;

  get installBusy(): boolean {
    return this.install.kind === 'running';
  }

  get allChecksPassed(): boolean {
    return this.checks.every((check) => check.status === 'pass');
  }

  get checksPassedCount(): number {
    return this.checks.filter((check) => check.status === 'pass').length;
  }

  /** §5.4: the forced first-run key screen is suppressed for dev sessions. */
  get providerKeyRequired(): boolean {
    return this.providerKeyMissing && !this.devSession;
  }

  get canFinish(): boolean {
    return !this.providerKeyRequired;
  }

  /** Picker sections: value = model id, label = display name, grouped by provider. */
  get modelGroups(): GroupedModelOptions {
    return toGroupedModelOptions(this.models, this.model);
  }

  /** Total selectable entries, across the lead list and every provider group. */
  get modelCount(): number {
    const groups = this.modelGroups;
    return (
      groups.lead.length +
      groups.groups.reduce((sum, group) => sum + group.options.length, 0)
    );
  }

  /**
   * Fetch the model catalog for the final step. Capability-gated (T4): a
   * backend that did not advertise `capabilities.models` is never asked, so
   * the picker stays empty instead of prompting a frame the backend rejects.
   */
  async loadModels(): Promise<void> {
    try {
      const ready = await transport.invoke('get_ready_info');
      if (ready?.models !== true) {
        this.models = [];
        this.modelsLoaded = true;
        return;
      }
      const catalog = await transport.invoke('list_models', { threadId: null });
      this.models = catalog.models;
      this.modelsLoaded = true;
    } catch {
      this.models = [];
      this.modelsLoaded = true;
    }
  }

  /** Subscribe to install progress and restore the probe/in-flight state. */
  async init(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.unlisten = transport.on(EVENT_INSTALL_PROGRESS, (event) => this.onProgress(event));
    // A re-mounted wizard restores its "installing" state without waiting for
    // the next progress tick (the `install_status` contract in commands.rs).
    try {
      const rung = await transport.invoke('install_status');
      if (rung) {
        this.install = { kind: 'running', rung, label: this.rungLabel(rung), tail: [] };
      }
    } catch {
      // Mock dev sessions outside the shell have no bridge state.
    }
    try {
      this.applyPlan(await transport.invoke('install_probe'));
    } catch (err) {
      this.commandError = this.messageOf(err);
    }
  }

  dispose(): void {
    this.unlisten?.();
    this.unlisten = null;
  }

  /** Choose a rung and start the ladder; the outcome arrives as events. */
  async startInstall(rungId?: string): Promise<void> {
    if (this.installBusy) return;
    this.commandError = null;
    const rung = rungId ?? this.plan?.recommended ?? undefined;
    try {
      const chosen = await transport.invoke('install_start', { rung: rung ?? null });
      // The `starting` event usually lands first; this optimistic fallback
      // only fills an idle state, never clobbering a terminal one that a
      // fast backend already delivered.
      if (this.install.kind === 'idle') {
        this.install = { kind: 'running', rung: chosen, label: this.rungLabel(chosen), tail: [] };
      }
    } catch (err) {
      this.commandError = this.messageOf(err);
    }
  }

  /** Request cancellation; the cancelled terminal event confirms it. */
  async cancelInstall(): Promise<void> {
    if (!this.installBusy) return;
    this.commandError = null;
    try {
      await transport.invoke('install_cancel');
    } catch (err) {
      this.commandError = this.messageOf(err);
    }
  }

  /** Dismiss a terminal state and return to the rung choice. */
  resetInstall(): void {
    this.install = { kind: 'idle' };
    this.commandError = null;
  }

  gotoStep(step: WizardStep): void {
    this.step = step;
    if (step === 2 && !this.verifying && this.checks.some((c) => c.status === 'pending')) {
      void this.runChecks();
    }
    if (step === 3) {
      void this.loadProviderState();
      void this.loadModels();
    }
  }

  /** Run the verify checklist sequentially against the live bridge queries. */
  async runChecks(): Promise<void> {
    this.verifying = true;
    this.checks = CHECK_DEFS.map((def) => ({ ...def, status: 'pending' }));

    // 1. Binary resolution (§5.2): resolved program from the bridge.
    await this.check('binary', async (check) => {
      const info = await transport.invoke('get_backend_info');
      this.devSession = info.mock;
      return info.resolvedProgram
        ? { ...check, status: 'pass', detail: info.resolvedProgram }
        : { ...check, status: 'fail', detail: 'no backend binary resolved' };
    });

    // 2. Spawn: the bridge reports a connected child.
    await this.check('connect', async (check) => {
      const state = await transport.invoke('get_connection_state');
      return state.state === 'connected'
        ? { ...check, status: 'pass', detail: state.mock ? 'mock backend' : 'connected' }
        : { ...check, status: 'fail', detail: `connection state: ${state.state}` };
    });

    // 3. Handshake: protocol v1 advertised by the child.
    await this.check('handshake', async (check) => {
      const ready = await transport.invoke('get_ready_info');
      if (!ready) return { ...check, status: 'fail', detail: 'no handshake result' };
      return ready.protocolVersion === 1
        ? { ...check, status: 'pass', detail: `protocol v${ready.protocolVersion}` }
        : { ...check, status: 'fail', detail: `protocol v${ready.protocolVersion}` };
    });

    // 4. Command advertisement: the ready frame lists the command surface.
    await this.check('commands', async (check) => {
      const ready = await transport.invoke('get_ready_info');
      if (!ready) return { ...check, status: 'fail', detail: 'no handshake result' };
      return ready.commands.length > 0
        ? { ...check, status: 'pass', detail: `${ready.commands.length} commands advertised` }
        : { ...check, status: 'fail', detail: 'no commands advertised' };
    });

    this.verifying = false;
  }

  /** Persist the first-run provider key into the backend dotenv file (§5.4/§5.5). */
  async saveProviderKey(): Promise<boolean> {
    const key = this.providerKeyChoice;
    const value = this.providerKeyValue.trim();
    if (!key || !value) return false;
    this.commandError = null;
    try {
      await transport.invoke('backend_settings_save', {
        request: { edits: [{ key, value }] },
      });
      // The engine confirmed the write; no re-read needed (a re-read could
      // race an external editor and flip the panel back open).
      this.providerKeySavedKey = key;
      this.providerKeyMissing = false;
      this.providerKeyValue = '';
      return true;
    } catch (err) {
      this.commandError = this.messageOf(err);
      return false;
    }
  }

  // -- internals -------------------------------------------------------------

  private async check(
    id: CheckItem['id'],
    run: (check: CheckItem) => Promise<CheckItem>,
  ): Promise<void> {
    const index = this.checks.findIndex((check) => check.id === id);
    if (index === -1) return;
    try {
      this.checks[index] = await run(this.checks[index]);
    } catch (err) {
      this.checks[index] = { ...this.checks[index], status: 'fail', detail: this.messageOf(err) };
    }
  }

  private applyPlan(plan: InstallPlan): void {
    // `install_probe` both returns the plan and emits a probe event; the
    // first arrival wins, repeats are no-ops.
    if (this.plan) return;
    this.plan = plan;
  }

  private onProgress(event: InstallProgressEvent): void {
    switch (event.phase) {
      case 'probe':
        this.applyPlan(event.plan);
        return;
      case 'starting':
        this.install = { kind: 'running', rung: event.rung, label: event.label, tail: [] };
        return;
      case 'running':
        if (this.install.kind === 'running' && this.install.rung === event.rung) {
          this.install = { ...this.install, tail: event.tail };
        }
        return;
      case 'finished':
        if (event.status === 'installed') {
          this.install = {
            kind: 'installed',
            rung: event.rung,
            tail: event.tail,
            binary: event.detail?.binary,
            binDir: event.detail?.binDir,
          };
        } else if (event.status === 'failed') {
          this.install = {
            kind: 'failed',
            rung: event.rung,
            tail: event.tail,
            reason: event.detail?.reason ?? 'install failed',
            code: event.detail?.code,
          };
        } else {
          this.install = { kind: 'cancelled', rung: event.rung };
        }
        return;
    }
  }

  private rungLabel(rung: string): string {
    return this.plan?.rungs.find((candidate) => candidate.id === rung)?.label ?? rung;
  }

  private async loadProviderState(): Promise<void> {
    try {
      const snapshot: SettingsSnapshot = await transport.invoke('backend_settings_read');
      this.providerKeyMissing = !PROVIDER_KEYS.some((key) => {
        const entry = snapshot.values.find(([candidate]) => candidate === key);
        return entry !== undefined && entry[1].state === 'active' && (entry[1].value ?? '').trim() !== '';
      });
    } catch {
      // Cannot verify the dotenv file; do not force the key screen.
      this.providerKeyMissing = false;
    }
  }

  private messageOf(err: unknown): string {
    if (err !== null && typeof err === 'object' && 'message' in err) {
      return String((err as { message: unknown }).message);
    }
    return String(err);
  }
}
