<script lang="ts">
  /**
   * App shell: nav between the three lane screens, the global error banner
   * (§9.4) and the router outlet. Store initialization happens once here so
   * every screen sees seeded transport state. The model selector lives where
   * the selection is used: the chat composer, fed by the backend catalog the
   * `ChatState` fetches. The shell holds no model list of its own.
   */
  import { onMount } from 'svelte';

  import { router, type RouteId } from './lib/router.svelte';
  import { connection } from './stores/connection.svelte';
  import { errors } from './stores/errors.svelte';
  import { appSettings } from './stores/settings.svelte';
  import ChatScreen from './screens/ChatScreen.svelte';
  import OnboardingScreen from './screens/OnboardingScreen.svelte';
  import SettingsScreen from './screens/SettingsScreen.svelte';

  const NAV: { id: RouteId; label: string }[] = [
    { id: 'chat', label: 'Chat' },
    { id: 'settings', label: 'Settings' },
    { id: 'onboarding', label: 'Onboarding' },
  ];

  onMount(() => {
    void connection.init();
    void appSettings.init();
    void errors.init();
  });
</script>

<div class="app-shell">
  <header class="app-nav">
    <nav aria-label="Screens">
      {#each NAV as item (item.id)}
        <a
          href="#/{item.id}"
          class="nav-link"
          class:active={router.current === item.id}
          aria-current={router.current === item.id ? 'page' : undefined}
        >{item.label}</a>
      {/each}
    </nav>
    <span class="connection-pill" data-testid="connection-pill">
      {connection.connection.state}{connection.connection.mock ? ' (mock)' : ''}
    </span>
  </header>

  {#if errors.current}
    <div class="global-error" role="alert" data-testid="global-error">
      <span><b>{errors.current.code}</b> ({errors.current.origin}): {errors.current.message}</span>
      <button type="button" onclick={() => errors.dismiss()}>Dismiss</button>
    </div>
  {/if}

  <main>
    {#if router.current === 'chat'}
      <ChatScreen />
    {:else if router.current === 'settings'}
      <SettingsScreen />
    {:else}
      <OnboardingScreen />
    {/if}
  </main>
</div>

<style>
  .app-shell {
    display: flex;
    flex-direction: column;
    height: 100vh;
    min-height: 0;
    overflow: hidden;
  }

  .app-nav {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 1rem;
    padding: var(--sp-2) var(--sp-4);
    border-bottom: 1px solid var(--border);
  }

  .app-nav nav {
    display: flex;
    gap: var(--sp-3);
  }

  .nav-link {
    color: var(--text-faint);
    text-decoration: none;
    padding: var(--sp-1) var(--sp-2);
    border-radius: var(--r-sm);
  }

  .nav-link.active {
    color: var(--text-primary);
    background: var(--bg-elevated);
  }

  .connection-pill {
    color: var(--text-faint);
    font-size: var(--fs-sm);
  }

  .global-error {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--sp-4);
    padding: var(--sp-2) var(--sp-4);
    background: var(--danger-bg);
    border-bottom: 1px solid var(--danger-border);
    color: var(--text-primary);
  }

  main {
    flex: 1;
    display: flex;
    min-height: 0;
    overflow: hidden;
  }

  main > :global(*) {
    flex: 1;
    min-height: 0;
  }
</style>
