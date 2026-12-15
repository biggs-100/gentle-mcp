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
  /** Lowercase hex SHA-256 of the exact installed bytes. */
  readonly sha256: string;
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
