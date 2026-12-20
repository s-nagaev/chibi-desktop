/**
 * Pane thread ownership registry (split view): a module-level map of the
 * threads currently open in a split view pane, keyed by thread id with the
 * owning pane id as the value. Every `ChatState` instance subscribed to the
 * transport sees the whole event stream, so without this guard a pane showing
 * thread A would treat thread B's frames as a background continuation of its
 * own (parking and persisting them, duplicating messages across panes). The
 * registry answers one question per frame: is this thread owned by ANOTHER
 * pane? Pure TypeScript, no runes: it is plain bookkeeping shared by the
 * store, `ChatState` and the tests.
 *
 * The single-owner invariant (a thread is open in at most ONE pane) is
 * enforced by `SplitViewStore` (dedupe on open); the registry itself keeps
 * the last claim, so a stale overwrite self-corrects on the next claim.
 */

const owners = new Map<string, string>();

/** Register `ownerId` as the pane showing `threadId`. Empty ids are ignored. */
export function claimThread(ownerId: string, threadId: string): void {
  if (threadId === '') return;
  owners.set(threadId, ownerId);
}

/** Release `threadId` from `ownerId`; a foreign claim is left untouched. */
export function releaseThread(ownerId: string, threadId: string): void {
  if (threadId === '') return;
  if (owners.get(threadId) === ownerId) owners.delete(threadId);
}

/** Release every thread claimed by `ownerId` (pane teardown). */
export function releaseOwner(ownerId: string): void {
  for (const [threadId, owner] of [...owners]) {
    if (owner === ownerId) owners.delete(threadId);
  }
}

/**
 * True when `threadId` is claimed by a pane other than `ownerId`: the frame
 * must be ignored by the asking instance. Unclaimed threads (never opened in
 * any pane, or the single-instance mode) return false, which keeps the
 * pre-split background behavior intact.
 */
export function isOwnedByOther(ownerId: string, threadId: string): boolean {
  if (threadId === '') return false;
  const owner = owners.get(threadId);
  return owner !== undefined && owner !== ownerId;
}

/** The pane currently owning `threadId`, or null (test and store seam). */
export function ownerOf(threadId: string): string | null {
  return owners.get(threadId) ?? null;
}

/** Clear the whole registry (test helper; never call in app code). */
export function resetPaneOwnership(): void {
  owners.clear();
}
