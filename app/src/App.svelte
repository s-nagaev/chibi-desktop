<script lang="ts">
  /**
   * App shell: the global error banner (§9.4), the onboarding auto-show and
   * the router outlet. Store initialization happens once here so every
   * screen sees seeded transport state. The model selector lives where the
   * selection is used: the chat composer, fed by the backend catalog the
   * `ChatState` fetches. The shell holds no model list of its own.
   * Navigation is intentional and screen-driven: Settings via the status
   * bar, Onboarding via deep links and the startup auto-show below.
   */
  import { onMount } from 'svelte';

  import { router } from './lib/router.svelte';
  import { speech } from './lib/speech.svelte';
  import { connection } from './stores/connection.svelte';
  import { errors } from './stores/errors.svelte';
  import { appSettings } from './stores/settings.svelte';
  import PlaybackChannel from './components/PlaybackChannel.svelte';
  import ChatScreen from './screens/ChatScreen.svelte';
  import OnboardingScreen from './screens/OnboardingScreen.svelte';
  import SettingsScreen from './screens/SettingsScreen.svelte';

  /** The onboarding auto-show fires at most once per app launch. */
  let onboardingShown = false;
  /** Any successful connect closes the auto-show window for good. */
  let everConnected = false;

  /**
   * Keep-alive for the chat route: ChatScreen mounts on the first visit and
   * then stays mounted while Settings or Onboarding is shown. Navigating away
   * only hides it, so a running turn keeps its transport listeners, pending
   * request correlation and transcript. Unmounting the shell (app close)
   * still tears the panes down through ChatScreen's own teardown effect.
   */
  let chatVisited = $state(router.current === 'chat');
  $effect(() => {
    if (router.current === 'chat') chatVisited = true;
  });

  onMount(() => {
    void connection.init();
    void appSettings.init();
    void errors.init();
    speech.init();
  });

  // Startup onboarding: a `disconnected` backend before the first successful
  // connect means the binary is missing or unreachable — walk the user
  // through onboarding. Fires at most once, never yanks the user off a
  // screen they chose (the onboarding screen stays put, and a later
  // disconnect mid-session never auto-navigates).
  $effect(() => {
    const state = connection.connection.state;
    if (state === 'connected') {
      everConnected = true;
      return;
    }
    if (everConnected || onboardingShown || state !== 'disconnected') return;
    onboardingShown = true;
    if (router.current !== 'onboarding') router.navigate('onboarding');
  });
</script>

<div class="app-shell">
  {#if errors.current}
    <div class="global-error" role="alert" data-testid="global-error">
      <span><b>{errors.current.code}</b> ({errors.current.origin}): {errors.current.message}</span>
      <button type="button" onclick={() => errors.dismiss()}>Dismiss</button>
    </div>
  {/if}

  <main>
    <!--
      The chat route is kept alive (hidden, not unmounted) while another
      screen is active: a running agent turn keeps its listeners, pending
      correlation and transcript across chat -> settings -> chat. `hidden`
      also removes it from the tab order and the accessibility tree.
    -->
    {#if chatVisited || router.current === 'chat'}
      <div
        class="chat-slot"
        hidden={router.current !== 'chat'}
        data-testid="chat-slot"
      >
        <ChatScreen />
      </div>
    {/if}
    {#if router.current === 'settings'}
      <SettingsScreen />
    {:else if router.current !== 'chat'}
      <OnboardingScreen />
    {/if}
  </main>

  <!-- Global playback channel: permanently mounted, survives navigation. -->
  <PlaybackChannel />
</div>

<style>
  .app-shell {
    display: flex;
    flex-direction: column;
    height: 100vh;
    min-height: 0;
    overflow: hidden;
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

  /* The kept-alive chat host: a flex lane while chat is the active route.
     `display: flex` would override the UA `[hidden] { display: none }` rule,
     so the hidden state is declared explicitly; `display: none` also removes
     the screen from the layout, the tab order and the accessibility tree. */
  .chat-slot {
    display: flex;
    flex: 1;
    min-width: 0;
    min-height: 0;
  }

  .chat-slot[hidden] {
    display: none;
  }
</style>
