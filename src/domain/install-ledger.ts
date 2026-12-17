/**
 * The SHA-256 ownership ledger for files setup installs wholesale (the copied
 * OpenCode plugin and copied skill files). Each record proves ownership of
 * the exact bytes setup wrote: at uninstall, a file may be removed only when
 * its current bytes hash to the recorded digest. A file whose bytes differ
 * is the user's now, whatever setup once wrote there, and is preserved.
 *
 * Merged shared host configs are deliberately absent from the ledger: setup
 * does not own those bytes wholesale, so entry removal there keeps the
 * merge-inverse semantics of setup-plan.ts.
 */
export interface InstalledFileRecord {
  /** Absolute path, exactly as setup wrote the file. */
  readonly path: string;
  /**
   * Lowercase hex SHA-256 of the exact installed bytes. For a
   * `managed-block` record this is the digest of the owned blocks' contents,
   * never the whole file's: the surrounding bytes belong to the user.
   */
  readonly sha256: string;
  /**
   * What this record owns. Absent is the legacy whole-file record: setup
   * wrote every byte at `path`. `managed-block` means setup owns only the
   * named marker-delimited blocks inside a file the user also edits, so
   * removal splices those blocks out and never deletes the file's other
   * bytes.
   */
  readonly kind?: 'managed-block';
  /**
   * For a `managed-block` record: the block ids owned inside `path`, sorted.
   * One record per file, so block ownership never duplicates a path.
   */
  readonly blockIds?: readonly string[];
}

/** Whether a ledger record owns managed blocks inside a shared file rather than the whole file. */
export function isManagedBlockRecord(record: InstalledFileRecord): boolean {
  return record.kind === 'managed-block';
}

/** A ledgered file whose current bytes no longer match what setup installed. */
export interface KeptModifiedFile {
  readonly path: string;
  readonly expectedSha256: string;
  readonly actualSha256: string;
}

/** The per-file uninstall decision for one ledger, grouped, input order kept. */
export interface UninstallPlan {
  /** Hash matches the ledger: owned bytes, safe to remove. */
  readonly remove: string[];
  /** File exists but its bytes differ: the user's bytes now, never remove. */
  readonly keepModified: KeptModifiedFile[];
  /** The reader found no file at the ledgered path. */
  readonly alreadyAbsent: string[];
}

export function planUninstall(
  records: readonly InstalledFileRecord[],
  actualSha256: (path: string) => string | null,
): UninstallPlan {
  const remove: string[] = [];
  const keepModified: KeptModifiedFile[] = [];
  const alreadyAbsent: string[] = [];
  for (const record of records) {
    const actual = actualSha256(record.path);
    if (actual === null) alreadyAbsent.push(record.path);
    else if (actual === record.sha256) remove.push(record.path);
    else keepModified.push({ path: record.path, expectedSha256: record.sha256, actualSha256: actual });
  }
  return { remove, keepModified, alreadyAbsent };
}

/**
 * Merge one setup's freshly hashed ledger into the ledger already recorded for
 * the host (feature 0079). A partial selection must never silently disown an
 * earlier one: an existing entry survives while its file still exists, and this
 * run's plans upsert their path with the hash of the bytes just written. An
 * entry is dropped only when its file is gone - setup itself removes nothing,
 * so a still-present file is still owned. The result is sorted by path so the
 * same inputs always produce the same ledger.
 */
export function mergeInstalledFiles(
  existing: readonly InstalledFileRecord[],
  current: readonly InstalledFileRecord[],
  fileExists: (path: string) => boolean,
): InstalledFileRecord[] {
  const byPath = new Map<string, InstalledFileRecord>();
  for (const record of existing) {
    if (fileExists(record.path)) byPath.set(record.path, record);
  }
  for (const record of current) byPath.set(record.path, record);
  return [...byPath.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** Which installed components deliver one ledgered path (a path may be shared). */
export type ComponentOwners = (path: string) => readonly string[];

/** The outcome of a component-scoped uninstall over one host ledger. */
export interface ComponentUninstallPlan {
  /** Hash decisions over ledgered files owned only by the components being removed. */
  readonly plan: UninstallPlan;
  /** Files kept because a component that stays installed also owns them. */
  readonly shared: string[];
  /** The ledger after the run: untouched, shared and kept-modified records survive. */
  readonly remaining: InstalledFileRecord[];
}

/**
 * Plan `uninstall --component` (feature 0079): only ledgered files owned by the
 * components being removed are candidates. A file shared with a component that
 * stays installed is kept untouched (never hashed: it is not a removal
 * candidate). A candidate follows `planUninstall`'s ownership rule - matching
 * bytes are removed, differing bytes are kept-modified and stay in the ledger,
 * absent files are reported and dropped. Every file owned by nobody (the host
 * plugin) or by another component stays in the ledger.
 */
export function planComponentUninstall(
  records: readonly InstalledFileRecord[],
  ownersOf: ComponentOwners,
  removing: ReadonlySet<string>,
  actualSha256: (path: string) => string | null,
): ComponentUninstallPlan {
  const plan: UninstallPlan = { remove: [], keepModified: [], alreadyAbsent: [] };
  const shared: string[] = [];
  const remaining: InstalledFileRecord[] = [];
  for (const record of records) {
    const owners = ownersOf(record.path);
    if (!owners.some((owner) => removing.has(owner))) {
      remaining.push(record);
      continue;
    }
    if (owners.some((owner) => !removing.has(owner))) {
      shared.push(record.path);
      remaining.push(record);
      continue;
    }
    const actual = actualSha256(record.path);
    if (actual === null) {
      plan.alreadyAbsent.push(record.path);
    } else if (actual === record.sha256) {
      plan.remove.push(record.path);
    } else {
      plan.keepModified.push({ path: record.path, expectedSha256: record.sha256, actualSha256: actual });
      remaining.push(record);
    }
  }
  return { plan, shared, remaining };
}
