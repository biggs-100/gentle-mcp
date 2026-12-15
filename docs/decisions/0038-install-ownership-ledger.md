# 0038 - Record a SHA-256 ownership ledger for installed files; uninstall only byte-identical files

## Context

Feature 0056 (R1) asks for the managed-ownership semantics gentle-ai
enforces: setup records what it installed, and uninstall refuses to delete
bytes the user has since modified. Before this change, uninstall had only
proxy proofs of ownership. The copied OpenCode plugin was removed whenever
it still embedded our entrypoint — so a plugin the user had edited (adding
a tweak, keeping the entrypoint line) was deleted anyway. Copied skill
files were removed per skill only when every file of that skill was
byte-identical to the *current* canonical skill: a sound check against
user edits, but one that proves "equals today's canonical copy", not "is
what setup installed". Nothing in persisted state recorded the installed
bytes themselves.

A write-site audit of `setupHost` (`src/server/setup.ts`) fixed what a
ledger can honestly cover:

- **Owned wholesale (ledgered):** for the `opencode` host, the copied
  plugin file (`<pluginsDir>/gentle-mcp.ts`, written whole by `planPlugin`)
  and every copied skill file (`SKILL.md` plus `references/**`, written
  whole by `planSkills`). Setup writes these files entire; the bytes on
  disk after a successful setup are exactly setup's bytes.
- **Merged, never ledgered:** the shared host configs (`~/.claude.json`,
  `~/.config/opencode/opencode.json`). Setup merges its named entry into a
  document other tools and the user also write. Hashing that file would
  claim ownership of bytes setup does not own.
- **Not setup's writes at all:** config backups (`<config>.bak-<ts>`) are
  snapshots, not installed files; and `engram setup <agent>` writes
  Engram's own host plugin — files written by that external binary, whose
  paths this codebase does not know. Neither is ledgered.
- **Claude host:** `setupHost('claude', ...)` writes no wholesale-owned
  file at all — only the merged `mcpServers.gentle-mcp` entry. Its ledger
  is therefore honestly empty; there is nothing installed to prove.

## Decision

- **A SHA-256 ledger per host setup, in the domain.** The pure module
  `src/domain/install-ledger.ts` defines `InstalledFileRecord { path,
  sha256 }` (absolute path as written, lowercase hex digest) and
  `planUninstall(records, actualSha256)`, which classifies each record in
  input order: current hash matches → remove; file exists but hash differs
  → keep-modified (both hashes named); reader returns null → already-absent.
  The domain module touches no disk, network or clock; the caller supplies
  the byte reader.
- **State carries the ledger additively.** `HostSetupRecord.installedFiles`
  is optional. `parseProjectState` validates it strictly (array of
  `{ path, sha256 }`, non-empty paths, lowercase 64-hex digests, no
  duplicate paths) and clones it deeply, following the file's existing
  conventions for the narrow rules it duplicates. State written before
  this feature has no `installedFiles` key and parses exactly as before.
- **Setup records the exact installed bytes.** After `setupHost` has
  written, verified, and run any Engram plugin setup — still inside the
  transaction, so a hashing failure rolls every byte back like any other
  failure — it hashes (SHA-256 over the exact file bytes, via
  `node:crypto` in the adapter; the project-confined evidence hasher
  refuses out-of-project paths and is not reused) every wholesale-owned
  destination: the plugin copy plus every skill file, written or already
  byte-identical. The fresh ledger replaces the previous host ledger on
  re-setup, so bytes setup just (re)wrote are owned as installed — a user
  edit overwritten by re-setup becomes removable again, because setup
  factually re-installed those bytes.
- **Uninstall is hash-gated per file, and only ever more conservative.**
  Before removing anything, uninstall hashes each ledgered file and runs
  `planUninstall`. A hash-differing ledgered file is vetoed from removal
  even when a legacy check would still call it ours — the copied plugin
  that still embeds our entrypoint but carries a user edit is now kept.
  The ledger never expands the removal set beyond what the legacy checks
  already planned (entrypoint embed for the plugin; per-skill
  byte-identity against canonical for skills): it is an additional proof
  of ownership, not a new deletion path. The result reports all three
  groups additively — `ledgerRemoved` (actually removed, ledger order),
  `ledgerKeptModified` (`{ path, expectedSha256, actualSha256 }[]`), and
  `ledgerAlreadyAbsent` — present only when a ledger exists. Dry-run
  reports `ledgerRemoved: []` with the kept/absent groups planned, mirroring
  the existing `skillsRemoved`/`pluginRemoved` dry-run semantics. Config
  entry removal, backups, rollback, and directory handling are unchanged;
  uninstall still prunes nothing it did not prune before.
- **Per-skill atomicity is retained.** Existing uninstall keeps a whole
  copied skill when any of its files differs (ADR 0005 semantics, pinned
  by the setup/uninstall suite). With a ledger, a hash-matching sibling
  inside a kept skill therefore survives too and is reported through
  `skillsKept`. The ledger's guarantee is one-directional and absolute:
  it refuses to uninstall user-modified bytes. It does not promise that
  every untouched byte is removed when a sibling edit keeps its skill.

## Scope, honestly

Full managed-ownership semantics for the files this architecture installs
entire — the ledger proves exact installed bytes, uninstall removes only
byte-identical files among them, preserves and reports user-modified ones
by path and both hashes, and re-setup refreshes the proof to the bytes it
just wrote.

Residual boundaries, named rather than hidden:

- **Merged shared configs are not owned wholesale.** Entry removal there
  keeps today's merge-inverse semantics (delete only our named key;
  remove recorded external entries only when state says we registered
  them). The ledger proves ownership only for files setup installs
  entire; it cannot prove anything about a JSON document the user and
  other tools co-own.
- **Legacy installs without a ledger keep today's behaviour.** Ownership
  cannot be proven retroactively, so a setup recorded before this feature
  uninstalls exactly as it did (embed check for the plugin, per-skill
  canonical identity for skills) and reports no ledger groups. The first
  re-setup under this feature records a ledger.
- **The ledger vetoes; legacy checks still gate.** A ledgered file whose
  installed bytes no longer match today's canonical skill (the package
  updated between install and uninstall) is kept by the legacy canonical
  check even though the ledger matches. The error direction is safe —
  uninstall keeps bytes it could have proven ours — and a re-setup under
  the new package refreshes both proofs together.
- **Bytes are the only identity.** A file replaced with byte-identical
  content is indistinguishable from the installed file and is removed;
  a file restored to the installed bytes is owned again. That is the
  semantics of a content ledger, stated plainly.
- **Engram's own plugin files are outside the ledger.** `engram setup`
  writes them with its own binary; their paths and bytes are not known to
  this codebase, so uninstall neither hashes nor removes them (it removes
  only the MCP *entry* state recorded as ours, as before).
- **The TUI done screen is unchanged.** The CLI prints the full result
  JSON including the ledger groups; the TUI's structural summary already
  shows skills/plugin kept, and displaying the three ledger groups there
  is cosmetic follow-up, not a correctness boundary.

## Consequences

- A user edit to any installed file now survives uninstall byte-identical
  and is named in the result with the expected and actual hashes, instead
  of being silently deleted (plugin) or silently kept whole-skill without
  per-file proof (skills).
- Uninstall can never delete more than it could before this change: the
  ledger only subtracts from the legacy removal set, so every previously
  passing setup/uninstall test passes unchanged.
- State grows by one entry per installed file (plugin plus each skill
  file) per host — small, and exactly the ownership record the feature
  asked to keep.

## Alternatives rejected

- **Hashing the whole merged configs.** The ledger would then "prove"
  ownership of a document full of other tools' entries, and any unrelated
  user edit would make the file unremovable-in-principle while entry
  removal still had to happen. Ownership of merged bytes is entry-scoped;
  the ledger is file-scoped. Different files, different proofs.
- **Timestamp-based ownership.** mtime proves nothing about content: an
  editor touch, a checkout, or a backup restore changes it without
  changing a byte, and a same-timestamp rewrite changes bytes without
  moving it. Bytes are the truth a content hash checks directly.
- **Refusing the whole uninstall when any file differs.** One edited
  skill file would strand every other installed file and the config
  entry. The reference semantics are per-file: remove what is provably
  ours, preserve and report what is not, and report what is already gone.
- **Replacing the legacy checks with the ledger outright.** The plugin's
  entrypoint-embed check and the skills' canonical-identity check are the
  only proofs available for legacy installs without a ledger, and the
  per-skill atomic keep is deliberate, tested behaviour. The ledger is
  layered as a veto over them rather than substituted for them.
