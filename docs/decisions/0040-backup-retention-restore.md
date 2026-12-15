# 0040 - Managed setup backups: manifest, count-based retention, verify-then-write restore

## Context

Feature 0058 (R1) asks for gentle-ai's backup semantics at full strength:
setup snapshots what it is about to overwrite, snapshots are retained
under a bounded policy, and any retained snapshot can be restored on
demand. (The user directive carried from feature 0054 forbids lite
adaptations; where this architecture cannot admit the full semantics, the
residual boundary is named below instead of papered over.)

An audit of the pre-existing mechanism (`src/server/setup.ts`) fixed the
starting point honestly:

- The only backup setup ever took was a byte copy of the merged host
  config, written beside it as `<config>.bak-<timestamp>` (`backupPathFor`),
  and only when the config was about to change and already existed
  (`copyFileSync` in `setupHost`; `uninstallHost` takes the same snapshot
  before removing entries). The copied plugin and skill files were never
  backed up at all.
- Nothing tracked those `.bak` files: no manifest, no retention, no
  restore, no delete. They accumulated unboundedly beside the config, and
  uninstall neither read nor removed them.
- Project state recorded nothing about backups. The nearest precedent is
  the SHA-256 ownership ledger (ADR 0038, `HostSetupRecord.installedFiles`):
  setup already hashes every wholesale-owned file it installs, and
  uninstall preserves files whose bytes differ from the ledger.

## Decision

- **Managed backups are manifest snapshots taken before any write.** The
  pure policy lives in `src/domain/backup-policy.ts`: `BackupFileRecord
  { path, backupPath, sha256, existedBefore }`, `BackupRecord { id,
  createdAt, pinned, host, files }`, `BackupManifest { backups }`, and
  `planRetention(backups, keep)`. From this feature on, a setup that is
  about to change anything first snapshots the prior state of every
  destination it will write — the merged config when it changes, the
  copied plugin and changed skill files — including destinations that do
  not exist yet (`existedBefore: false`, no backed-up bytes). A setup that
  changes nothing takes no snapshot, exactly like the legacy `.bak`.
- **Snapshots live beside the host config, with their manifest.** The
  per-host root is `<configDir>/.gentle-mcp-backups/<host>/` (overridable
  with `--backups-dir` / `backupsDir`), the same neighbourhood the legacy
  `.bak` files have always occupied. Each backup is `<backupId>/` holding
  the copied bytes at `files/<n>` plus its own `manifest.json`; the host
  `manifest.json` lists every retained backup with id, createdAt, pinned
  flag and per-file SHA-256 of the backed-up bytes. The manifest persists
  WITH the backups — never in project state — so it survives state loss.
  Backup ids are `<sanitized-timestamp>-<sequence>`, sorting
  chronologically per host, with the sequence advanced past any existing
  id so rapid or same-instant setups still order correctly.
- **Retention is count-based, pinned-exempt, and never prunes the newest.**
  `BACKUP_RETENTION_DEFAULT` is 5. After a successful setup that created a
  backup, `planRetention` keeps the newest `keep` unpinned backups (by
  createdAt, then id — fully deterministic), pinned backups always
  survive, and the newest backup overall always survives. The backup a
  just-finished setup created is exempt from pruning in that same run, even
  when clock skew makes it sort oldest, so the reported `backupId` always
  exists afterwards. Every removal path — pruning, explicit delete, and the
  rollback of a failed setup's just-created snapshot — persists the filtered
  manifest before deleting any directory, so a failure in between can strand
  orphan directories (invisible to list/restore, which read the manifest),
  never ghost entries listing backups whose directories are gone. A pruning failure is collected
  into the setup result's `warnings` and never fails an already-successful
  setup. A failed setup rolls its just-created snapshot back with its
  bytes (directory and manifest entry removed), so the manifest never
  points at a snapshot of a setup that did not happen.
- **Restore verifies first, then writes — and preserves user bytes.**
  `restoreBackup(host, { backupId?, dryRun? })` defaults to the newest
  backup. VERIFY: every backed-up file must exist and hash to its manifest
  SHA-256, and every recorded destination must be confined to the owned
  roots setup writes to — the merged config itself, the copied plugin path,
  and everything under the host skills directory (on opencode; a claude
  backup records only the merged config) — enforced at restore verify, so a
  tampered manifest with a traversing `backupPath`, a relative destination,
  a traversing backup id, a destination outside those roots, or an
  `existedBefore: false` entry carrying a non-empty `sha256`/`backupPath`
  (which would otherwise defeat the kept-modified guard by matching a
  user-modified file's current hash) is refused;
  any failure refuses before a single destination byte is written, naming
  the file. All destination comparisons go through one platform-aware
  normalization — the resolved absolute path, case-folded on win32 (where
  a case variant is the same physical file, so ledger keys built from
  records and the lookup key from the manifest destination fold
  identically; elsewhere case is significant and does not fold) — covering
  the ledger join, the exact config/plugin equality checks, and the
  inside-root checks. Confinement is also physical at verify: every
  record's real location (`realpath` of the file itself when it exists,
  else of its nearest existing ancestor joined with the remaining
  segments) must stay inside the realpath of its owning root (the skills
  root realpath for subtree destinations; the expected real location for
  the exact config/plugin files), compared realpath-to-realpath so roots
  sitting under symlinked directories still pass — the lexical checks
  remain the cheap first gate, and realpath is the authority, so a
  symlinked or junctioned final component or ancestor resolving outside
  refuses, naming the destination, before any write. WRITE then per file:
  `existedBefore` copies the backup bytes back; `existedBefore: false`
  removes the destination. One guard overrides both: if the destination
  currently exists, the 0056 ledger has an entry for it, and its current
  hash differs from BOTH the ledger hash and the backup hash, the file is
  the user's now — restore preserves it byte-identical and reports it in
  `keptModified` (with both hashes), while every other file is restored.
  Dry-run reports the same `restored` / `removed` / `keptModified` /
  `alreadyAbsent` groups and writes nothing. The result also reports
  `ledgerProtection: 'active' | 'unavailable'` — active only when a setup
  record for the host was actually loaded from the named project state —
  and the CLI warns explicitly when it is unavailable, instead of silently
  restoring without the preservation guard.
- **List, pin, delete complete the surface.** `listBackups(host)` returns
  summaries (id, createdAt, pinned, file count, files) newest first.
  `deleteBackup` removes directory plus manifest entry and refuses pinned
  backups with a clear error. `setBackupPinned` updates both manifests.
  Unknown host or backup id is a clear error everywhere. The CLI exposes
  all of it as `backup list|restore|delete|pin|unpin --host
  <claude|opencode> [--id ID] [--dry-run] [--json]`, human-readable by
  default like its sibling verbs. The MCP surface is unchanged: setup
  writes are CLI-operated in this repo, so backup operations are too.

## Scope, honestly

Managed manifest backups with bounded count-based retention and
verify-then-write restore for everything setup writes — at full strength
for the destinations this architecture owns.

Residual boundaries, named rather than hidden:

- **Legacy `.bak` files are untouched.** The `<config>.bak-<ts>` snapshots
  setup has always taken are still taken (existing behaviour, existing
  tests), but they carry no manifest and no provable bytes, so list,
  prune and restore deliberately ignore them: never listed, never pruned,
  never restored from, never deleted. A user who wants one back copies it
  by hand, as before.
- **Restore preservation relies on the 0056 ledger.** Where state recorded
  an ownership ledger, user-modified ledgered files are preserved. Where
  there is no ledger for a destination (a pre-ledger install, or the
  merged config, which is never ledgered), restore writes the snapshot
  semantics plainly: backup bytes over the destination, or removal when
  the file did not exist before the snapshot. For pre-ledger installs
  that means restore can overwrite bytes the user edited after setup —
  the snapshot is what the user asked to restore, and no proof exists to
  do better. The risk is stated, not smoothed over: restore a
  pre-ledger snapshot only when overwriting is acceptable.
- **Uninstall still takes only the legacy `.bak`.** Managed snapshots are
  a setup feature: they capture the state setup is about to overwrite so a
  later setup decision can be undone. Uninstall's pre-write snapshot
  stays the legacy config copy; restoring post-uninstall state is a
  hand-copy of that `.bak`, as it was before this feature.
- **Plain directory copies, not tar.gz archives.** Each backup is a
  directory of copied files. That is a format difference from gentle-ai's
  archives: no compression, no archive tooling dependency (none exists
  reliably on Windows), and — the compensating virtue — partial restore
  is natural, since every file is individually addressable and hashable.
- **TUI backup screens are deferred.** Capability first: the service and
  CLI carry the whole feature; the TUI shows setup results as before and
  gains backup screens as follow-up, not as a correctness boundary.

## Consequences

- Every setup that changes anything leaves a restorable, hash-verified
  snapshot of exactly what it overwrote, and the retained set is bounded
  by construction: at most the keep count of unpinned backups per host,
  plus whatever the user explicitly pinned.
- Restore can no longer destroy user-modified installed bytes silently,
  and a tampered or truncated backup refuses wholesale instead of
  restoring a corrupt half-state.
- Setup output grows additively (`backupId`, `backupsPruned`, `warnings`);
  every previously passing setup/uninstall test passes unchanged, because
  the legacy `.bak` mechanism, rollback, and ledger semantics are
  untouched.

## Alternatives rejected

- **Age-based pruning.** "Delete backups older than N days" prunes
  differently depending on when it runs, which no test can pin and no user
  can predict. Count-based retention over a deterministic order is the
  same bound with reproducible behaviour.
- **Restore always overwrites.** Snapshot semantics with no preservation
  guard would let one restore command destroy a user's edited skill or
  plugin file — the exact bytes ADR 0038 taught uninstall to refuse to
  delete. The ledger-aware guard costs one classification pass.
- **Pruning pinned backups under pressure.** A pin is an explicit user
  instruction to retain; silently overriding it when storage grows makes
  pinning meaningless. Disk pressure is reported, never obeyed over a pin.
- **Deleting legacy `.bak` files during pruning.** They are the user's
  only pre-feature snapshots, however unprovable. Pruning silently deletes
  what it does not manage; this feature manages only what it manifests.
- **Storing the manifest in project state.** State loss would orphan every
  backup directory, and backups are host-level (per config), not
  per-project. The manifest lives with the backups it describes.
