<script lang="ts">
  /**
   * Compact action row under one chat message: copy, read aloud, delete (a
   * UI-only hide, strict confirmation lives in ChatScreen) and forward.
   * Rendered by ChatScreen next to each settled bubble; a still-streaming
   * message keeps copy only, since delete and forward are meaningless
   * mid-turn. Copy reuses the context menu's clipboard path including its
   * error banner; delete and forward delegate to ChatScreen callbacks,
   * whose forward opens the shared ForwardDialog (existing collection or a
   * new one inline). The speaker button toggles the speech service and is
   * hidden entirely when read-aloud is disabled in the app settings.
   * Copy follows the context menu's selection rule: text highlighted inside
   * this message's bubble is what gets copied, otherwise the whole message.
   */
  import type { ChatMessage } from './state.svelte';
  import { copyText } from '../../lib/clipboard';
  import { rawSelectedTextIn } from './selection';
  import { speech } from '../../lib/speech.svelte';
  import { appSettings } from '../../stores/settings.svelte';
  import { errors } from '../../stores/errors.svelte';
  import ActionIcon from '../../components/ActionIcon.svelte';

  let {
    message,
    onhide,
    onforward,
  }: {
    message: ChatMessage;
    onhide: (message: ChatMessage) => void;
    onforward: (message: ChatMessage) => void;
  } = $props();

  let copied = $state(false);
  let root: HTMLDivElement | null = $state(null);
  /** Selection sampled on mousedown, before the browser collapses it. */
  let pressedSelection = '';

  const ttsEnabled = $derived(appSettings.settings?.ttsEnabled !== false);
  const speakingThis = $derived(speech.speaking && speech.activeId === message.id);

  /**
   * The bubble this action row belongs to: ChatPane renders the row as the
   * bubble's sibling inside the same `.msg-block`.
   */
  function selectedInBubble(): string {
    if (typeof window === 'undefined') return '';
    const bubble = root?.parentElement?.querySelector('[data-msg-id]') ?? null;
    return rawSelectedTextIn(window.getSelection(), bubble);
  }

  // Sample the highlight on mousedown: WebKit collapses the selection when the
  // press lands on a button, so by the click event the live selection is gone.
  // The sample lives for one press: mouseup clears it on the next tick, after
  // the click event has had its chance to consume it.
  $effect(() => {
    const el = root;
    if (!el) return;
    let clearTimer: ReturnType<typeof setTimeout> | undefined;
    const onMouseDown = (): void => {
      if (clearTimer !== undefined) clearTimeout(clearTimer);
      clearTimer = undefined;
      pressedSelection = selectedInBubble();
    };
    const onMouseUp = (): void => {
      if (clearTimer !== undefined) clearTimeout(clearTimer);
      clearTimer = setTimeout(() => {
        pressedSelection = '';
        clearTimer = undefined;
      }, 0);
    };
    el.addEventListener('mousedown', onMouseDown);
    el.addEventListener('mouseup', onMouseUp);
    return () => {
      el.removeEventListener('mousedown', onMouseDown);
      el.removeEventListener('mouseup', onMouseUp);
      if (clearTimer !== undefined) clearTimeout(clearTimer);
    };
  });

  async function copy(): Promise<void> {
    try {
      const selection = selectedInBubble() || pressedSelection;
      pressedSelection = '';
      const ok = await copyText(selection !== '' ? selection : message.content);
      if (!ok) throw new Error('clipboard write rejected');
      copied = true;
      setTimeout(() => (copied = false), 900);
    } catch {
      errors.push('clipboard-error', 'Could not copy the message to the clipboard.', 'copy');
    }
  }

  function toggleSpeak(): void {
    if (speakingThis) {
      speech.cancel();
      return;
    }
    speech.speak(
      message.content,
      {
        voice: appSettings.settings?.ttsVoice ?? '',
        rate: appSettings.settings?.ttsRate ?? 1,
      },
      message.id,
    );
  }
</script>

<div class="actions {message.role}" data-testid="msg-actions" bind:this={root}>
  <button
    type="button"
    class="action"
    title={copied ? 'Copied' : 'Copy'}
    aria-label={copied ? 'Copied' : 'Copy'}
    data-testid="msg-action-copy"
    onclick={() => void copy()}
  >
    <ActionIcon kind={copied ? 'copied' : 'copy'} />
  </button>
  {#if ttsEnabled}
    <button
      type="button"
      class="action"
      title={speakingThis ? 'Stop reading aloud' : 'Read aloud'}
      aria-label={speakingThis ? 'Stop reading aloud' : 'Read message aloud'}
      data-testid="msg-action-speak"
      onclick={toggleSpeak}
    >
      <ActionIcon kind={speakingThis ? 'speaking' : 'speak'} />
    </button>
  {/if}
  {#if !message.streaming}
    <button
      type="button"
      class="action"
      title="Delete (hides the message from the transcript only)"
      aria-label="Delete message (hides it from the transcript only)"
      data-testid="msg-action-delete"
      onclick={() => onhide(message)}
    >
      <ActionIcon kind="delete" />
    </button>
    <button
      type="button"
      class="action"
      title="Forward to a collection"
      aria-label="Forward message to a collection"
      data-testid="msg-action-forward"
      onclick={() => onforward(message)}
    >
      <ActionIcon kind="forward" />
    </button>
  {/if}
</div>

<style>
  .actions {
    display: flex;
    align-items: center;
    gap: 2px;
    margin-top: 2px;
    /* Always visible but quiet: the muted row is discoverable without any
       hover (the icons were invisible until hover and went unnoticed);
       ChatScreen raises the row to full opacity on hover or focus. */
    opacity: 0.4;
    transition: opacity 0.12s ease;
  }

  .actions.user {
    justify-content: flex-end;
  }

  .action {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 22px;
    height: 22px;
    padding: 0;
    border: none;
    border-radius: var(--r-sm);
    background: transparent;
    color: var(--text-faint);
  }

  .action:hover {
    background: var(--bg-panel);
    color: var(--text-primary);
  }
</style>
