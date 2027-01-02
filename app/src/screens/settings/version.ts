/**
 * Backend update-state resolution for the Settings screen: the running
 * `chibi-bot` version against the latest PyPI release, with the same numeric
 * dotted comparison semantics as the Rust `compare_versions` helper. The
 * frontend stays deliberately stricter about what counts as a comparable
 * version: only an exact `major.minor.patch` triple participates, so a plain
 * editable checkout (`0.0.0+unknown`, `1.2rc1`) is "unknown" and never offers
 * an update.
 */

export type BackendUpdateState = 'unknown' | 'up-to-date' | 'update-available' | 'local-newer';

const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;

/** Strict major.minor.patch parse; `null` for anything looser (build tags, rc suffixes). */
export function parseVersion(version: string | null | undefined): [number, number, number] | null {
  if (!version) return null;
  const match = SEMVER.exec(version.trim());
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

/** Negative when the local triple is older, positive when newer, 0 when equal. */
function compareTriple(a: [number, number, number], b: [number, number, number]): number {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

/**
 * The update state for the Settings screen. `unknown` covers both missing
 * inputs (nothing fetched yet, a failed check) and versions that refuse to
 * parse: no comparison is offered unless both sides are plain semver.
 */
export function resolveBackendUpdateState(
  serverVersion: string | null | undefined,
  latestVersion: string | null | undefined,
): BackendUpdateState {
  const local = parseVersion(serverVersion);
  const latest = parseVersion(latestVersion);
  if (!local || !latest) return 'unknown';
  const order = compareTriple(local, latest);
  if (order < 0) return 'update-available';
  if (order > 0) return 'local-newer';
  return 'up-to-date';
}
