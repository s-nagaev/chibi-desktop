<script lang="ts">
  /**
   * Composer slash-command popup: the listbox the composer opens above the
   * box while the draft is a slash command. Purely presentational: the
   * composer owns the match list, the keyboard highlight and the completion;
   * selecting an option (on mousedown, before the textarea blurs) hands the
   * command name back.
   */
  import type { SlashCommand } from './slash';

  let {
    matches,
    highlight,
    onselect,
  }: {
    matches: SlashCommand[];
    highlight: number;
    onselect: (name: string) => void;
  } = $props();
</script>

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
        onselect(cmd.name);
      }}
      data-testid="slash-option"
    >
      <span class="name">{cmd.name}</span>
      <span class="desc">{cmd.desc}</span>
    </button>
  {/each}
</div>

<style>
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
</style>
