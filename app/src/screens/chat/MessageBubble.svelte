<script lang="ts">
  /**
   * One chat bubble (mockup `.msg`): user text or markdown-lite assistant
   * output, streaming caret, generating pill and inline terminal-error strip
   * (`code: "cancelled"` renders as a clean "Cancelled", per design-doc §3.2).
   */
  import type { ChatMessage } from './state.svelte';
  import { parseMarkdown } from './markdown';

  let { message }: { message: ChatMessage } = $props();

  const blocks = $derived(message.role === 'assistant' ? parseMarkdown(message.content) : []);

  let copied = $state(false);

  function copyCode(code: string): void {
    if (typeof navigator !== 'undefined' && navigator.clipboard) {
      navigator.clipboard.writeText(code).catch(() => {});
      copied = true;
      setTimeout(() => (copied = false), 1200);
    }
  }
</script>

<article class="msg {message.role}" data-testid="msg-{message.role}">
  <div class="msg-meta">
    <span class="who">{message.role === 'user' ? 'you' : 'chibi'}</span>
    {#if message.role === 'assistant' && message.model}
      <span class="sep"></span>
      <span>{message.model}</span>
    {/if}
    {#if message.createdAt > 0}
      <span class="sep"></span>
      <span>{new Date(message.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
    {/if}
    {#if message.streaming}
      <span class="stream-tag" data-testid="stream-tag">&#9679; streaming</span>
    {/if}
  </div>

  <div class="bubble" class:md={message.role === 'assistant'}>
    {#if message.role === 'user'}
      {message.content}
    {:else}
      {#each blocks as block}
        {#if block.type === 'p'}
          <p>{@html block.text}</p>
        {:else if block.type === 'h3'}
          <h3>{@html block.text}</h3>
        {:else if block.type === 'h2'}
          <h2>{@html block.text}</h2>
        {:else if block.type === 'h1'}
          <h1>{@html block.text}</h1>
        {:else if block.type === 'code'}
          <div class="code-head">
            <span class="code-lang">{block.lang || 'text'}</span>
            <button type="button" class="code-copy" onclick={() => copyCode(block.code ?? '')}>
              {copied ? 'Copied' : 'Copy'}
            </button>
          </div>
          <pre><code>{block.code}</code></pre>
        {:else if block.type === 'ul'}
          <ul>
            {#each block.items as item}
              <li>{@html item}</li>
            {/each}
          </ul>
        {:else if block.type === 'ol'}
          <ol>
            {#each block.items as item}
              <li>{@html item}</li>
            {/each}
          </ol>
        {:else if block.type === 'blockquote'}
          <blockquote>{@html block.text}</blockquote>
        {:else if block.type === 'hr'}
          <hr />
        {/if}
      {/each}
      {#if message.streaming}
        <span class="caret" aria-hidden="true" data-testid="stream-caret"></span>
      {/if}
    {/if}
  </div>

  {#if message.streaming}
    <span class="generating-pill" data-testid="generating-pill">
      <span class="dot dot-ok dot-pulse" style="background:var(--accent);box-shadow:none"></span>
      Generating &middot; esc to interrupt
    </span>
  {/if}

  {#if message.error}
    <div class="msg-error" data-testid="msg-error" role="alert">
      {#if message.error.code === 'cancelled'}
        Cancelled
      {:else}
        <b>{message.error.code}</b>: {message.error.message}
      {/if}
    </div>
  {/if}

  {#if message.lost}
    <div class="msg-lost" data-testid="msg-lost">
      Connection dropped before this answer completed.
    </div>
  {/if}
</article>

<style>
  .msg {
    margin-bottom: var(--sp-6);
    max-width: 88%;
  }

  .msg.assistant {
    max-width: none;
  }

  .msg-meta {
    display: flex;
    align-items: baseline;
    gap: var(--sp-2);
    margin-bottom: var(--sp-2);
    font-size: var(--fs-xs);
    color: var(--text-faint);
  }

  .msg-meta .who {
    font-weight: 600;
    color: var(--text-muted);
  }

  .msg-meta .sep::before {
    content: '\00b7';
  }

  .msg-meta .stream-tag {
    color: var(--accent-text);
    animation: msg-pulse 1.6s ease-in-out infinite;
  }

  @keyframes msg-pulse {
    0%, 100% { opacity: 1; }
    50% { opacity: 0.35; }
  }

  .msg.user {
    margin-left: auto;
  }

  .msg.user .msg-meta {
    justify-content: flex-end;
  }

  .msg.user .bubble {
    background: var(--bg-user-msg);
    border: 1px solid var(--border);
    border-radius: var(--r-lg);
    padding: var(--sp-3) var(--sp-4);
    color: var(--text-primary);
    white-space: pre-wrap;
  }

  .caret {
    display: inline-block;
    width: 8px;
    height: 1.05em;
    margin-left: 2px;
    vertical-align: text-bottom;
    background: var(--accent);
    animation: caret-blink 0.9s steps(1) infinite;
  }

  @keyframes caret-blink {
    50% { opacity: 0; }
  }

  .generating-pill {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    margin-top: var(--sp-3);
    padding: 4px 12px;
    border-radius: var(--r-full);
    background: var(--accent-dim);
    border: 1px solid var(--accent-ring);
    color: var(--accent-text);
    font-size: var(--fs-xs);
  }

  .msg-error {
    margin-top: var(--sp-2);
    padding: var(--sp-2) var(--sp-3);
    border: 1px solid var(--danger-border);
    border-radius: var(--r-md);
    background: var(--danger-bg);
    color: var(--text-primary);
    font-size: var(--fs-sm);
  }

  .msg-lost {
    margin-top: var(--sp-2);
    padding: var(--sp-2) var(--sp-3);
    border: 1px solid var(--border-strong);
    border-radius: var(--r-md);
    background: var(--bg-panel);
    color: var(--text-muted);
    font-size: var(--fs-sm);
  }
</style>
