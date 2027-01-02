<script lang="ts">
  /**
   * About dialog: the read-only app-level summary (version, protocol, backend
   * and project links) opened from the sidebar status bar info icon. Same
   * modal language as ConfirmDialog (scrim backdrop + centered panel card).
   * The version and backend info are loaded on mount through the transport;
   * a failing command leaves a dash in its place instead of leaking an error.
   */
  import { onMount } from 'svelte';

  import { openExternalLink } from '../lib/openExternal';
  import { connection } from '../stores/connection.svelte';
  import { transport } from '../transport';
  import type { BackendInfo } from '../transport/types';

  let { onclose }: { onclose: () => void } = $props();

  let appVersion = $state('');
  let backendInfo = $state<BackendInfo | null>(null);

  const desktopLabel = $derived(appVersion ? `Chibi Desktop ${appVersion}` : '—');
  const protocolVersion = $derived(
    backendInfo?.protocolVersion ?? connection.ready?.protocolVersion ?? 1,
  );
  const protocolLabel = $derived(`v${protocolVersion}`);
  const backendLabel = $derived(
    backendInfo?.serverVersion
      ? `chibi-bot ${backendInfo.serverVersion} (protocol v${protocolVersion})`
      : (backendInfo?.resolvedProgram ?? '—'),
  );

  const LINKS = [
    { id: 'repository', href: 'https://github.com/sergio/chibi-desktop', label: 'Repository' },
    { id: 'documentation', href: 'https://github.com/sergio/chibi-desktop#readme', label: 'Documentation' },
    { id: 'issues', href: 'https://github.com/sergio/chibi-desktop/issues', label: 'Report an issue' },
  ] as const;

  onMount(() => {
    void (async () => {
      try {
        appVersion = await transport.invoke('app_version');
      } catch {
        // Version display is cosmetic; a missing script shows a dash.
      }
      try {
        backendInfo = await transport.invoke('get_backend_info');
      } catch {
        // Same: the backend row falls back to a dash.
      }
    })();
  });

  /** jsdom has no real focus events; focus on mount. */
  function autofocus(node: HTMLButtonElement): void {
    node.focus();
  }
</script>

<svelte:window
  onkeydown={(event) => {
    if (event.key === 'Escape') onclose();
  }}
/>

<div
  class="dialog-backdrop"
  data-testid="about-backdrop"
  onclick={(event) => {
    if (event.currentTarget === event.target) onclose();
  }}
  onkeydown={(event) => {
    if (event.key === 'Escape') onclose();
  }}
  role="presentation"
>
  <div
    class="dialog"
    role="dialog"
    aria-modal="true"
    aria-labelledby="about-dialog-title"
    data-testid="about-dialog"
  >
    <button
      type="button"
      class="close-btn"
      aria-label="Close"
      data-testid="about-close"
      use:autofocus
      onclick={onclose}
    >
      <svg
        width="14"
        height="14"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="1.6"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <path d="M18 6 6 18" />
        <path d="m6 6 12 12" />
      </svg>
    </button>
    <h2 id="about-dialog-title">About Chibi</h2>
    <dl class="rows">
      <div class="row">
        <dt>Version</dt>
        <dd data-testid="about-version">{desktopLabel}</dd>
      </div>
      <div class="row">
        <dt>Protocol</dt>
        <dd data-testid="about-protocol">{protocolLabel}</dd>
      </div>
      <div class="row">
        <dt>Backend</dt>
        <dd data-testid="about-backend">{backendLabel}</dd>
      </div>
    </dl>
    <div class="links">
      {#each LINKS as link (link.href)}
        <a
          href={link.href}
          title={link.label}
          data-testid={`about-link-${link.id}`}
          onclick={(event) => openExternalLink(event, link.href)}
        >
          {link.label}
        </a>
      {/each}
    </div>
  </div>
</div>

<style>
  .dialog-backdrop {
    position: fixed;
    inset: 0;
    z-index: 70;
    display: grid;
    place-items: center;
    background: var(--scrim);
    animation: backdrop-in 0.12s ease;
  }

  .dialog {
    position: relative;
    width: min(420px, calc(100vw - 48px));
    background: var(--bg-panel);
    border: 1px solid var(--border-strong);
    border-radius: var(--r-lg);
    box-shadow: var(--shadow-pop);
    padding: var(--sp-5);
    animation: dialog-in 0.12s ease;
  }

  @keyframes backdrop-in {
    from {
      opacity: 0;
    }
  }

  @keyframes dialog-in {
    from {
      opacity: 0;
      transform: translateY(6px) scale(0.97);
    }
  }

  .dialog h2 {
    font-size: var(--fs-lg);
    font-weight: 600;
    color: var(--text-primary);
    margin-bottom: var(--sp-3);
    padding-right: var(--sp-5);
  }

  .close-btn {
    position: absolute;
    top: var(--sp-3);
    right: var(--sp-3);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    padding: 4px;
    border-radius: var(--r-sm);
    color: var(--text-faint);
  }
  .close-btn:hover {
    color: var(--text-primary);
    background: var(--bg-elevated);
  }

  .rows {
    display: flex;
    flex-direction: column;
    margin: 0;
  }

  .row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--sp-4);
    padding: var(--sp-2) 0;
    font-size: var(--fs-sm);
  }
  .row + .row {
    border-top: 1px solid var(--border);
  }

  .row dt {
    color: var(--text-secondary);
    font-family: var(--font-mono);
  }

  .row dd {
    margin: 0;
    color: var(--text-primary);
    font-family: var(--font-mono);
    text-align: right;
    min-width: 0;
    overflow-wrap: anywhere;
  }

  .links {
    display: flex;
    gap: var(--sp-4);
    flex-wrap: wrap;
    margin-top: var(--sp-4);
    padding-top: var(--sp-3);
    border-top: 1px solid var(--border);
    font-size: var(--fs-sm);
  }
</style>
