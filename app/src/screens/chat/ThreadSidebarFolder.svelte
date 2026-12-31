<script lang="ts">
  /**
   * One folder group (roadmap item 9): the collapsible header with its
   * chevron, name and row count, plus the rows container under it. While the
   * shell renames this group the header renders the inline name input instead
   * of the button. The shell owns the collapse state and the group menu; the
   * header reports its own interactions and the rows arrive as the children
   * snippet.
   */
  import type { Snippet } from 'svelte';

  import type { FolderGroup } from '../../stores/folderGroups';
  import type { SidebarRow } from './ThreadSidebarRow.svelte';

  let {
    folder,
    collapsed,
    renaming,
    renameValue = $bindable(''),
    ontoggle,
    onmenu,
    onrenamecommit,
    onrenamecancel,
    children,
  }: {
    folder: FolderGroup<SidebarRow>;
    /** True while the group's rows are hidden. */
    collapsed: boolean;
    /** True while the header shows its inline rename input. */
    renaming: boolean;
    /** Text of the inline group rename input, owned by the shell. */
    renameValue?: string;
    /** A click on the header toggles the collapse. */
    ontoggle: () => void;
    /** A right-click on the header opens the group menu. */
    onmenu: (event: MouseEvent) => void;
    /** Enter on the rename input commits the new name. */
    onrenamecommit: () => void;
    /** Escape or blur on the rename input drops the edit. */
    onrenamecancel: () => void;
    children?: Snippet;
  } = $props();

  /** jsdom has no real focus events: focus and select on mount. */
  function autofocus(node: HTMLInputElement): void {
    node.focus();
    node.select();
  }
</script>

{#if renaming}
  <div class="thread-group folder-header">
    <input
      class="g-edit"
      data-testid="group-rename-input"
      bind:value={renameValue}
      use:autofocus
      onkeydown={(event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          onrenamecommit();
        } else if (event.key === 'Escape') {
          onrenamecancel();
        }
      }}
      onblur={onrenamecancel}
    />
  </div>
{:else}
  <button
    type="button"
    class="thread-group folder-header"
    onclick={ontoggle}
    oncontextmenu={onmenu}
    aria-expanded={!collapsed}
    data-testid="folder-header"
  >
    <svg
      class="chev"
      class:collapsed
      width="8"
      height="8"
      viewBox="0 0 8 8"
      fill="none"
      aria-hidden="true"
    ><path d="M2 1l4 3-4 3" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>
    <span class="folder-name">{folder.name}</span>
    <span class="folder-count">{folder.threads.length}</span>
  </button>
{/if}
{#if !collapsed}
  <div class="thread-group-items" role="group" aria-label="{folder.name} group">
    {@render children?.()}
  </div>
{/if}

<style>
  .thread-group {
    font-size: var(--fs-xs);
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.09em;
    color: var(--text-faint);
    padding: var(--sp-3) var(--sp-2) var(--sp-1);
  }

  /* Collapsible folder header (roadmap item 9): same look as the age labels,
     plus the chevron and thread count. */
  .folder-header {
    display: flex;
    align-items: center;
    gap: 6px;
    width: 100%;
    border: none;
    background: none;
    text-align: left;
    cursor: pointer;
  }

  .folder-header .chev {
    flex: none;
    transform: rotate(90deg);
    transition: transform 120ms ease;
  }

  .folder-header .chev.collapsed {
    transform: rotate(0deg);
  }

  .folder-name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .folder-count {
    flex: none;
    margin-left: auto;
    font-weight: 400;
    letter-spacing: 0;
    text-transform: none;
  }

  .g-edit {
    display: block;
    width: 100%;
    margin: 2px 0;
    padding: 4px 8px;
    border: 1px solid var(--accent);
    border-radius: var(--r-sm);
    background: var(--bg-panel);
    color: var(--text-primary);
    font-size: var(--fs-sm);
  }

  .g-edit:focus {
    outline: none;
  }
</style>
