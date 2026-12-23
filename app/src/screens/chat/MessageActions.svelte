<script lang="ts">
  /**
   * Compact action row under one chat message: copy, read aloud, delete (a
   * UI-only hide, strict confirmation lives in ChatScreen) and forward.
   * Rendered by ChatScreen next to each settled bubble; a still-streaming
   * message keeps copy only, since delete and forward are meaningless
   * mid-turn. Copy reuses the context menu's clipboard path including its
   * error banner, and like the menu it copies the text highlighted inside
   * this message's bubble (newlines intact) instead of the whole message
   * when a highlight is live at click time; delete and forward delegate to
   * ChatScreen callbacks, whose forward opens the shared ForwardDialog
   * (existing collection or a new one inline). The speaker button toggles
   * the speech service and is hidden entirely when read-aloud is disabled
   * in the app settings.
   */
  import type { ChatMessage } from './state.svelte';
  import { copyText } from '../../lib/clipboard';
  import { selectedRawTextIn } from './selection';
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

  const ttsEnabled = $derived(appSettings.settings?.ttsEnabled !== false);
  const speakingThis = $derived(speech.speaking && speech.activeId === message.id);

  async function copy(): Promise<void> {
    try {
      // Same selection rule as the context menu: a live highlight inside
      // this message's bubble wins over the whole message.
      const bubble = document.querySelector(`[data-msg-id="${message.id}"]`);
      const highlighted =
        typeof window !== 'undefined'
          ? selectedRawTextIn(window.getSelection(), bubble)
          : '';
      const ok = await copyText(highlighted !== '' ? highlighted : message.content);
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

<div class="actions {message.role}" data-testid="msg-actions">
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
