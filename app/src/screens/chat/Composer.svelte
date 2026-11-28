<script lang="ts">
  /**
   * Composer (mockup `.composer`): auto-growing textarea, slash-command popup
   * with keyboard completion, model selector, context meter and send.
   * Backend-advertised commands gate the popup (design-doc §3.3); dispatch
   * goes through the chat chat (ordinary prompts, local `/clear`). The model
   * list is the backend catalog the screen passes down (never a local list).
   */
  import { ModelSelector } from '../../components';
  import {
    toGroupedModelOptions,
    totalModelOptions,
  } from '../../components/modelOptions';
  import type { ModelEntry } from '../../transport/types';
  import type { ChatState } from './state.svelte';
  import { isLocalCommand, matchSlashCommands, parseSlash, SLASH_COMMANDS } from './slash';

  let {
    chat,
    models = [],
    advertised = [],
  }: {
    chat: ChatState;
    models?: ModelEntry[];
    advertised?: string[];
  } = $props();

  let value = $state('');
  let highlight = $state(-1);
  let textarea: HTMLTextAreaElement | undefined = $state();
  /** Esc pressed while the popup was open; typing again reopens it. */
  let dismissed = $state(false);

  const matches = $derived(matchSlashCommands(value, advertised));
  const popupOpen = $derived(!dismissed && matches.length > 0 && value.startsWith('/'));
  const sendDisabled = $derived(value.trim().length === 0);
  /** Meter always renders: 0k before the first response, the real value after. */
  const inputK = $derived(
    chat.lastUsage ? Math.max(1, Math.round((chat.lastUsage.inputTokens ?? 0) / 1000)) : 0,
  );

  /** Grouped by provider for the picker; value = model id, an unknown stored id stays. */
  const modelGroups = $derived(toGroupedModelOptions(models, chat.model));
  /** Honest selector state: loading, ready, or no catalog to offer. */
  const modelsState = $derived(
    !chat.modelsLoaded ? 'loading' : totalModelOptions(modelGroups) > 0 ? 'ready' : 'unsupported',
  );

  function autoGrow(): void {
    dismissed = false;
    if (!textarea) return;
    textarea.style.height = 'auto';
    textarea.style.height = `${Math.min(Math.max(textarea.scrollHeight, 24), 200)}px`;
  }

  function complete(name: string): void {
    value = `${name} `;
    highlight = -1;
    dismissed = false;
    textarea?.focus();
    autoGrow();
  }

  function send(): void {
    const text = value.trim();
    if (text.length === 0) return;
    if (isLocalCommand(text)) {
      chat.clearConversation();
    } else {
      void chat.sendUserMessage(text);
    }
    value = '';
    highlight = -1;
    if (textarea) textarea.style.height = '';
  }

  function onKeydown(event: KeyboardEvent): void {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      send();
      return;
    }
    if (event.key === 'Escape') {
      if (popupOpen) {
        // Per the mockup: close the popup, keep the typed text.
        highlight = -1;
        dismissed = true;
      } else {
        void chat.cancel();
      }
      return;
    }
    if (!popupOpen) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      highlight =
        event.key === 'ArrowDown'
          ? (highlight + 1) % matches.length
          : (highlight - 1 + matches.length) % matches.length;
    } else if (event.key === 'Tab' && matches.length > 0) {
      event.preventDefault();
      const pick = highlight >= 0 ? matches[highlight] : matches[0];
      complete(pick.name);
    }
  }

  const hint = $derived.by(() => {
    const parsed = parseSlash(value);
    if (!parsed) return null;
    return SLASH_COMMANDS.find((cmd) => cmd.name === parsed.name) ?? null;
  });
</script>

<div class="composer">
  {#if popupOpen}
    <div class="slash-popup" role="listbox" aria-label="Slash commands" data-testid="slash-popup">
      {#each matches as cmd, i (cmd.name)}
        <button
          type="button"
          role="option"
          aria-selected={i === highlight}
          class="cmd"
          class:hl={i === highlight}
          onmousedown={(event) => {
            event.preventDefault();
            complete(cmd.name);
          }}
          data-testid="slash-option"
        >
          <span class="name">{cmd.name}</span>
          <span class="desc">{cmd.desc}</span>
        </button>
      {/each}
    </div>
  {/if}

  <div class="composer-box">
    <textarea
      bind:this={textarea}
      bind:value
      rows="1"
      placeholder="Message chibi…  ( / for commands )"
      aria-label="Message input"
      data-testid="composer-input"
      oninput={autoGrow}
      onkeydown={onKeydown}
    ></textarea>
    <div class="composer-row" data-testid="composer-models" data-models-state={modelsState}>
      <ModelSelector
        bind:value={chat.model}
        groups={modelGroups}
        label="Model"
        id="composer-model-select"
        disabled={totalModelOptions(modelGroups) === 0}
      />
      <button
        type="button"
        class="refresh-btn"
        class:busy={chat.modelsFetching}
        title="Refresh model list"
        aria-label="Refresh model list"
        disabled={chat.modelsFetching}
        onclick={() => void chat.refreshModels()}
        data-testid="models-refresh-btn"
      >
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M3 12a9 9 0 0 1 15.3-6.4L21 8" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/><path d="M21 3v5h-5" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>
      </button>
      <div class="composer-right">
        <span class="context-meter" data-testid="context-meter">
          <b>{inputK}k</b>
          {#if chat.lastUsage?.contextWindow}
            / {Math.round(chat.lastUsage.contextWindow / 1000)}k context
          {/if}
        </span>
        <button
        type="button"
        class="send-btn"
        title="Send (Enter)"
        aria-label="Send"
        disabled={sendDisabled}
        onclick={send}
        data-testid="send-btn"
      >
        <svg width="14" height="14" viewBox="0 0 14 14" fill="none"><path d="M7 12V2M7 2L2.5 6.5M7 2l4.5 4.5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>
        </button>
      </div>
    </div>
  </div>

  {#if hint}
    <p class="composer-hint" data-testid="slash-hint">{hint.name}: {hint.desc}</p>
  {:else}
    <p class="composer-hint">
      <span class="kbd">Enter</span> send &nbsp;&middot;&nbsp;
      <span class="kbd">Shift &#8679;</span>+<span class="kbd">Enter</span> newline &nbsp;&middot;&nbsp;
      <span class="kbd">Esc</span> interrupt
    </p>
  {/if}
</div>

<style>
  .composer {
    max-width: 780px;
    margin: 0 auto;
    position: relative;
  }

  .slash-popup {
    position: absolute;
    bottom: calc(100% + 8px);
    left: 0;
    width: 340px;
    background: var(--bg-elevated);
    border: 1px solid var(--border-strong);
    border-radius: var(--r-md);
    box-shadow: var(--shadow-pop);
    padding: 6px;
    z-index: 20;
  }

  .cmd {
    display: flex;
    align-items: baseline;
    gap: var(--sp-3);
    width: 100%;
    padding: 7px 10px;
    border-radius: var(--r-sm);
    text-align: left;
  }

  .cmd:hover,
  .cmd.hl {
    background: var(--accent-dim);
  }

  .cmd .name {
    font-family: var(--font-mono);
    font-size: var(--fs-sm);
    color: var(--accent-text);
    flex: none;
  }

  .cmd .desc {
    font-size: var(--fs-xs);
    color: var(--text-muted);
  }

  .composer-box {
    border: 1px solid var(--border-strong);
    border-radius: var(--r-lg);
    background: var(--bg-input);
    transition: border-color 0.12s ease, box-shadow 0.12s ease;
  }

  .composer-box:focus-within {
    border-color: var(--accent);
    box-shadow: 0 0 0 3px var(--accent-dim);
  }

  textarea {
    display: block;
    width: 100%;
    resize: none;
    border: none;
    background: transparent;
    padding: var(--sp-3) var(--sp-4) var(--sp-2);
    font-family: var(--font-sans);
    font-size: var(--fs-md);
    line-height: 1.5;
    color: var(--text-primary);
    max-height: 200px;
    min-height: 24px;
  }

  textarea:focus {
    outline: none;
  }

  textarea::placeholder {
    color: var(--text-faint);
  }

  .composer-row {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    padding: 0 var(--sp-2) var(--sp-2) var(--sp-3);
  }

  .composer-right {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    margin-left: auto;
  }

  .context-meter {
    font-family: var(--font-mono);
    font-size: var(--fs-xs);
    color: var(--text-faint);
  }

  .context-meter b {
    color: var(--text-muted);
    font-weight: 500;
  }

  .refresh-btn {
    display: grid;
    place-items: center;
    width: 24px;
    height: 24px;
    flex: none;
    border: 1px solid transparent;
    border-radius: var(--r-full);
    background: transparent;
    color: var(--text-faint);
    cursor: pointer;
    transition: color 0.12s ease, border-color 0.12s ease;
  }

  .refresh-btn:hover:not(:disabled) {
    color: var(--text-primary);
    border-color: var(--border);
  }

  .refresh-btn:disabled {
    cursor: default;
    opacity: 0.4;
  }

  .refresh-btn.busy svg {
    animation: refresh-spin 0.8s linear infinite;
  }

  @keyframes refresh-spin {
    to {
      transform: rotate(360deg);
    }
  }

  .send-btn {
    display: grid;
    place-items: center;
    width: 32px;
    height: 32px;
    flex: none;
    border-radius: var(--r-md);
    background: var(--accent);
    color: var(--accent-ink);
    transition: background 0.12s ease, opacity 0.12s ease;
  }

  .send-btn:hover {
    background: var(--accent-hover);
  }

  .send-btn:disabled {
    opacity: 0.4;
    cursor: default;
  }

  .composer-hint {
    margin: var(--sp-2) auto 0;
    text-align: center;
    font-size: var(--fs-xs);
    color: var(--text-faint);
  }
</style>
