/**
 * The bounded retention policy for managed setup backups (ADR 0040).
 *
 * A managed backup is one snapshot setup took of every destination it was
 * about to write, with the SHA-256 of the bytes it found there (or an empty
 * digest when the destination did not exist yet). Retention is count-based
 * and deterministic: the newest `keep` unpinned backups survive, pinned
 * backups always survive, and the newest backup overall always survives.
 * Age-based pruning is deliberately absent — wall-clock ages make the same
 * manifest prune differently on different days, which no test or user can
 * reason about. This module is pure: no disk, network or clock.
 */

/** One destination file inside a managed backup. */
export interface BackupFileRecord {
  /** Absolute destination path, exactly as setup was about to write it. */
  readonly path: string;
  /**
   * Manifest-relative layout of the copied bytes inside the backup
   * directory (e.g. `files/0`). Empty for a file that did not exist before
   * the snapshot: there are no backed-up bytes to copy back.
   */
  readonly backupPath: string;
  /** Lowercase hex SHA-256 of the backed-up bytes; '' when nothing existed. */
  readonly sha256: string;
  /** Whether the destination existed when the snapshot was taken. */
  readonly existedBefore: boolean;
}

/** One managed setup backup: a snapshot of the destinations one setup run overwrote. */
export interface BackupRecord {
  /** Timestamp-plus-sequence id; sorts chronologically for one host. */
  readonly id: string;
  /** ISO timestamp of the setup run that created the snapshot. */
  readonly createdAt: string;
  /** Pinned backups are exempt from retention pruning and refuse deletion. */
  readonly pinned: boolean;
  /** The host whose destinations were snapshotted. */
  readonly host: string;
  readonly files: readonly BackupFileRecord[];
}

/** Every managed backup retained for one host. */
export interface BackupManifest {
  readonly backups: readonly BackupRecord[];
}

/** Default number of unpinned backups retained per host. */
export const BACKUP_RETENTION_DEFAULT = 5;

/**
 * Newest first: `createdAt` descending, then `id` descending as the
 * deterministic tiebreak for snapshots taken in the same instant.
 * Returns a new array; the input is never mutated.
 */
export function sortBackupsNewestFirst(backups: readonly BackupRecord[]): BackupRecord[] {
  return [...backups].sort((a, b) => {
    if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? 1 : -1;
    if (a.id !== b.id) return a.id < b.id ? 1 : -1;
    return 0;
  });
}

/**
 * Plan retention: which backup ids to prune so that at most `keep` unpinned
 * backups remain. Pinned backups never appear in the result, and neither
 * does the newest backup overall (even when `keep` is 0). `pruneIds` is
 * oldest first — the order a caller deletes in — and fully deterministic
 * for a given manifest, regardless of input order.
 *
 * `protectedBackupId` names the just-created backup of the run that just
 * finished: it is exempt from pruning even when clock skew (a backwards
 * step, a future-dated older entry) makes it sort oldest and the keep
 * window is already exceeded. The caller reports that backup's id to the
 * user, so the run must never delete it in the same breath.
 */
export function planRetention(backups: readonly BackupRecord[], keep: number, protectedBackupId?: string): { pruneIds: string[] } {
  if (backups.length === 0) return { pruneIds: [] };
  const ordered = sortBackupsNewestFirst(backups);
  const newestOverallId = ordered[0].id;
  const unpinned = ordered.filter((backup) => !backup.pinned);
  const slotCount = Math.max(0, Math.floor(keep));
  const keptUnpinned = new Set(unpinned.slice(0, slotCount).map((backup) => backup.id));
  const pruneIds = unpinned
    .filter((backup) => backup.id !== newestOverallId && backup.id !== protectedBackupId && !keptUnpinned.has(backup.id))
    .map((backup) => backup.id)
    .reverse();
  return { pruneIds };
}
