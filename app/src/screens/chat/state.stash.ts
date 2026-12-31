/**
 * Merge retained live rows into a stored snapshot without inverting the
 * order. The stash holds the live list (arrival order); the snapshot holds
 * everything that was settled at the last save, so rows that streamed then
 * are missing from it. A tail append (the old `openThread` merge and the old
 * `persistBackgroundTurn` Map merge) dropped such a row below every later
 * message, on screen and, in the background path, on disk.
 *
 * Id-anchored and cursor-based, never `createdAt`-anchored: same-millisecond
 * `Date.now()` ties and legacy `createdAt: 0` serde defaults make timestamps
 * unusable for ordering. Known stash ids only advance the cursor; an unknown
 * id is inserted right after its live predecessor; a stash with no known ids
 * rides the tail; duplicate stash ids cannot double-insert.
 */
export function mergeStash<T extends { id: string }>(snapshot: T[], stash: readonly T[]): T[] {
  const out = snapshot.slice();
  const known = new Map(out.map((m, i) => [m.id, i] as const));
  const placed = new Set<string>();
  // Index in `out` of the last stash row the snapshot already holds; -1
  // while no stash row is known yet.
  let cursor = -1;
  for (const message of stash) {
    const idx = known.get(message.id);
    if (idx !== undefined) {
      cursor = Math.max(cursor, idx);
      continue;
    }
    if (placed.has(message.id)) continue;
    placed.add(message.id);
    if (cursor < 0) {
      // Nothing in the snapshot anchors this row: a whole-new stash is a
      // turn that started after the last save, so it appends at the tail.
      out.push(message);
      cursor = out.length - 1;
    } else {
      cursor += 1;
      out.splice(cursor, 0, message);
      // The splice shifted every snapshot row at or after the insertion
      // point; without this re-index a later known id would resolve to a
      // stale (too small) index and pull the cursor backwards, letting the
      // next unknown row land before a known row that follows it in the
      // stash ([p1, bg1] + [p1, A1, bg1, bg2] would yield [p1, A1, bg2, bg1]).
      for (const [shiftId, i] of known) {
        if (i >= cursor) known.set(shiftId, i + 1);
      }
    }
  }
  return out;
}
