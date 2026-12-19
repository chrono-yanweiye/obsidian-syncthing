/**
 * Helpers for Syncthing conflict copies, named like
 * `Note.sync-conflict-20261219-134417-IGBSI6A.md`.
 */

const CONFLICT_RE = /\.sync-conflict-(\d{8})-(\d{6})-([A-Z0-9]{7})/;

export interface ConflictInfo {
  /** Vault-relative path of the conflict copy. */
  path: string;
  /** Vault-relative path of the file it conflicts with. */
  original: string;
  /** Short ID of the device whose version lost the conflict. */
  device: string;
  /** When the conflict was detected. */
  date: Date;
}

/**
 * Parse a path as a Syncthing conflict copy.
 * @param p Vault-relative path.
 * @returns Conflict details, or null if the path is not a conflict copy.
 */
export function parseConflict(p: string): ConflictInfo | null {
  const m = p.match(CONFLICT_RE);
  if (!m) return null;
  const [, d, tm, device] = m;
  const date = new Date(
    Number(d.slice(0, 4)),
    Number(d.slice(4, 6)) - 1,
    Number(d.slice(6, 8)),
    Number(tm.slice(0, 2)),
    Number(tm.slice(2, 4)),
    Number(tm.slice(4, 6)),
  );
  return { path: p, original: p.replace(CONFLICT_RE, ""), device, date };
}
