<script lang="ts">
  /**
   * One chat bubble (mockup `.msg`): markdown output for both roles (tables,
   * highlighted code, sanitised HTML), streaming caret, generating pill and
   * inline terminal strip (`code: "cancelled"` renders as a clean
   * "Cancelled" and `code: "superseded"` as "Interrupted by a newer prompt",
   * both muted notices, per design-doc §3.2). User input is untrusted just
   * like model output, so it goes through the same sanitising pipeline. User
   * text keeps
   * its own line breaks through `renderUserMarkdown` (a single newline becomes a
   * `<br>`): the user bubble hugs its text instead of re-spacing it with
   * `white-space: pre-wrap`.
   */
  import type { ChatMessage } from './state.svelte';
  import { handleCodeCopyClick, renderMarkdown, renderUserMarkdown } from './markdown';
  import { renderMermaidPlaceholders } from './mermaid-render';
  import { formatToolArgs } from './toolArgs';
  import AttachmentMedia from './AttachmentMedia.svelte';

  let {
    message,
    ownerChatId = '',
  }: { message: ChatMessage; ownerChatId?: string } = $props();

  const html = $derived(
    message.role === 'user' ? renderUserMarkdown(message.content) : renderMarkdown(message.content),
  );

  let bubble: HTMLDivElement | null = $state(null);

  /**
   * Multiple user images render as the mockup's two-column grid (conv-t6);
   * a single image, or any set mixing kinds, keeps the flex strip (chips
   * and thumbs flow inline there).
   */
  const userAttachmentGrid = $derived(
    message.role === 'user' &&
      (message.attachments?.length ?? 0) > 1 &&
      (message.attachments ?? []).every((v) => v.kind === 'image'),
  );

  /**
   * Grouped tool-call bubble: one visually-transparent container holding
   * every tool call of the message, capped at ~5 visible rows (194px, styles
   * in `styles.css`). Extra rows scroll inside the container, never the chat
   * layout. The internal sticky-bottom follow mirrors the chat semantics:
   * the newest row is followed by default, scrolling up inside the bubble
   * pauses the follow, scrolling back to the bottom resumes it.
   */
  let toolScroll: HTMLDivElement | null = $state(null);
  /** True while the view follows the newest row; false once the user scrolls up inside. */
  let toolPinned = $state(true);

  /** Distance from the bubble's bottom (px) that still counts as "following". */
  const TOOL_NEAR_BOTTOM = 8;

  // The reader's position inside the bubble decides whether arriving rows are
  // allowed to move it. No initial probe: a fresh group starts pinned, and
  // the follow effect's first scroll lands it on the newest row.
  $effect(() => {
    const el = toolScroll;
    if (!el) return;
    const onScroll = (): void => {
      toolPinned = el.scrollHeight - el.scrollTop - el.clientHeight <= TOOL_NEAR_BOTTOM;
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => el.removeEventListener('scroll', onScroll);
  });

  // Follow the newest row while pinned. A `tool_event` start appends a row and
  // an `end` fills its outcome; both grow (or restyle) the group exactly like
  // a streaming delta grows the answer, so track them all here.
  $effect(() => {
    const calls = message.toolCalls;
    const last = calls?.[calls.length - 1];
    void calls?.length;
    void last?.running;
    void last?.resultPreview;
    const el = toolScroll;
    if (!el || !toolPinned) return;
    el.scrollTop = el.scrollHeight;
  });

  function writeClipboard(text: string): void {
    if (typeof navigator !== 'undefined' && navigator.clipboard) {
      navigator.clipboard.writeText(text).catch(() => {});
    }
  }

  // The message body is one sanitised HTML island, so its copy buttons cannot
  // carry Svelte handlers: one delegated listener on the bubble covers them all
  // (and every re-render of the island).
  $effect(() => {
    const el = bubble;
    if (!el) return;
    const onClick = (event: MouseEvent): void => {
      handleCodeCopyClick(event.target, writeClipboard);
    };
    el.addEventListener('click', onClick);
    return () => el.removeEventListener('click', onClick);
  });

  // Mermaid post-render: runs only when the message has settled (`streaming`
  // false), so the parser never sees a half-received diagram. User messages
  // are born settled (`streaming: false` at creation, no delta lane for the
  // user role), so their diagrams render immediately. While streaming, the
  // placeholder keeps its reserved min-height. Re-runs are safe: placeholders
  // already carrying `data-mermaid-state` are skipped, and finished diagrams
  // come back from the render cache instantly.
  $effect(() => {
    if (message.streaming) return;
    const el = bubble;
    if (!el || !html.includes('class="mermaid"')) return;
    void renderMermaidPlaceholders(el);
  });
</script>

<article class="msg {message.role}" data-msg-id={message.id} data-testid="msg-{message.role}">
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

  <!-- Thoughts and tool-call blocks sit outside the sanitised markdown island
       (and outside `.md`, whose `details` rule would restyle them): model
       reasoning first, then the turn's tool calls in arrival order, then the
       answer text. -->
  {#if message.role === 'assistant' && message.thoughts}
    <details class="thoughts" data-testid="msg-thoughts">
      <summary>
        <span class="chev" aria-hidden="true"><svg width="9" height="9" viewBox="0 0 9 9" fill="none"><path d="M2.5 1.5l4 3-4 3" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg></span>
        <span class="thoughts-label">Thoughts</span>
        <span class="thoughts-hint">model reasoning</span>
      </summary>
      <div class="thoughts-body">{message.thoughts}</div>
    </details>
  {/if}

  {#if message.role === 'assistant' && (message.toolCalls?.length ?? 0) > 0}
    <div class="tool-group" data-testid="tool-group">
      <div class="tool-group-scroll" data-testid="tool-group-scroll" bind:this={toolScroll}>
        {#each message.toolCalls ?? [] as call (call.id)}
          <details class="tool-call" data-testid="tool-call">
            <summary>
              <span class="chev" aria-hidden="true"><svg width="9" height="9" viewBox="0 0 9 9" fill="none"><path d="M2.5 1.5l4 3-4 3" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg></span>
              <span class="tool-name">{call.name}</span>
              <span class="tool-args">{formatToolArgs(call.args)}</span>
              <span
                class="dot {call.running ? 'dot-run' : call.ok === false ? 'dot-err' : 'dot-ok'}"
                style="margin-left:auto"
                title={call.running ? 'running' : call.ok === false ? 'failed' : 'ok'}
                data-testid="tool-dot"
              ></span>
            </summary>
            {#if call.resultPreview}
              <div class="tool-out" data-testid="tool-out">{call.resultPreview}</div>
            {/if}
          </details>
        {/each}
      </div>
    </div>
  {/if}

  <div class="bubble md" bind:this={bubble}>
    {#if message.role === 'user' && message.attachments?.length}
      <!-- User attachment previews sit above the text, per the mockup. -->
      <div
        class={userAttachmentGrid ? 'att-grid' : 'att-set'}
        data-testid={userAttachmentGrid ? 'att-grid' : 'att-set'}
      >
        {#each message.attachments as view (view.id)}
          <!-- The wrapper only tags the attachment for the transcript's
               context-menu delegation (Forward file); display: contents keeps
               the layout identical to the unwrapped media. -->
          <div class="att-fwd" data-att-payload={view.payload} data-att-filename={view.filename}>
            <AttachmentMedia {view} role="user" {ownerChatId} />
          </div>
        {/each}
      </div>
    {/if}
    {@html html}
    {#if message.streaming}
      <span class="caret" aria-hidden="true" data-testid="stream-caret"></span>
    {/if}
  </div>

  {#if message.role === 'assistant' && message.attachments?.length}
    <!-- Agent media renders inline per the mockup: below the answer text,
         one block per attachment (image with lightbox, video player, audio
         player, file download row). -->
    <div class="att-media" data-testid="att-media">
      {#each message.attachments as view (view.id)}
        <div class="att-fwd" data-att-payload={view.payload} data-att-filename={view.filename}>
          <AttachmentMedia {view} role="assistant" {ownerChatId} />
        </div>
      {/each}
    </div>
  {/if}

  {#if message.streaming}
    <span class="generating-pill" data-testid="generating-pill">
      <span class="dot dot-ok dot-pulse" style="background:var(--accent);box-shadow:none"></span>
      Generating &middot; esc to interrupt
    </span>
  {/if}

  {#if message.error}
    <!-- Cancelled and superseded turns are not failures: both render as a
         muted notice so a replaced turn never reads as an error. Real errors
         keep the red alert strip with the raw code. The test id stays
         `msg-error` for either kind. -->
    {#if message.error.code === 'cancelled' || message.error.code === 'superseded'}
      <div class="msg-notice" data-testid="msg-error" role="status">
        {message.error.code === 'cancelled' ? 'Cancelled' : 'Interrupted by a newer prompt'}
      </div>
    {:else}
      <div class="msg-error" data-testid="msg-error" role="alert">
        <b>{message.error.code}</b>: {message.error.message}
      </div>
    {/if}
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
    /* Offscreen messages skip layout and paint: a pane drag (or any width
       change) rewraps only the bubbles in the viewport instead of the whole
       transcript, which is the drag lag on long chats. `auto` remembers the
       last rendered height once the message has been seen, so scroll bars
       stop jumping after the first pass; 120px is the first-estimate
       placeholder for messages never rendered yet. The DOM stays in place,
       so in-DOM queries (mermaid render, context-menu delegation, copy
       buttons) and scroll-driven reveals keep working. */
    content-visibility: auto;
    contain-intrinsic-size: auto 120px;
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
  }

  /* Attachment strip inside the user bubble (mockup `.att-set`). */
  .att-set {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-end;
    gap: var(--sp-2);
    margin: 0 0 var(--sp-2);
  }

  /* The per-attachment context-menu tag: layout-transparent (the media keeps
     styling itself in AttachmentMedia), only the data attributes matter. */
  .att-fwd {
    display: contents;
  }

  /* Multiple user images: the mockup's two-column grid (conv-t6). The thumb
     itself is styled in AttachmentMedia (scoped), hence the :global hop. */
  .att-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 200px));
    gap: var(--sp-2);
    margin: 0 0 var(--sp-2);
  }

  .att-grid :global(.att-thumb) {
    width: 100%;
    height: 128px;
  }

  /* Agent inline media blocks (mockup conv-t6 assistant message). */
  .att-media {
    margin-top: var(--sp-2);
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

  /* Muted notice for the non-failure terminal states (cancelled, superseded):
     the same slot as .msg-error without the red, so a replaced turn does not
     read as an error. */
  .msg-notice {
    margin-top: var(--sp-2);
    padding: var(--sp-2) var(--sp-3);
    border: 1px solid var(--border);
    border-radius: var(--r-md);
    background: var(--bg-panel);
    color: var(--text-muted);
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
