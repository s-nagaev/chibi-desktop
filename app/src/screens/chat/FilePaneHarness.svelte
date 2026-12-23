<script module lang="ts">
  // Test harness state: the mutable path of the single harness pane. The store
  // never rewrites a pane's path, so this is the only way to drive the
  // path-change re-read of the viewer state machine.
  let harnessPath = $state('/tmp/notes.md');

  export function setHarnessPath(path: string): void {
    harnessPath = path;
  }
</script>

<script lang="ts">
  import FilePane from './FilePane.svelte';
  import type { FilePaneView } from './splitView.svelte';

  const pane = $derived<FilePaneView>({ kind: 'file', id: 'pane-harness', path: harnessPath });
</script>

<FilePane
  {pane}
  active
  canClose={false}
  width={500}
  restoreSidebar={false}
  onRestoreSidebar={() => {}}
  onActivate={() => {}}
/>
