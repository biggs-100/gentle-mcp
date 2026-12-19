# Next session

## Where we are

`master` is at `d5d6114` with PRs #1-#9 merged. This session closed nine
features (0087-0095), each with its task doc, review verdict and proof:

- **0087**: subagent/command component kinds delivered per host - Claude
  (`~/.claude/agents|commands`) and OpenCode (`<configDir>/agents|commands`);
  Pi exposes neither. `OwnedFilePlan` now groups by component id.
- **0088**: `doctor` verb - per-review diagnosis plus `--repair`, which backs
  up `state.json` and quarantines only schema-invalid reviews. One corrupt
  review no longer bricks the project.
- **0089**: the captured review patch persisted in a content-addressed store
  under `.gentle-mcp/objects/sha256/`, with a pointer keyed by `diffSha256`
  (an identity, never an object key) and `doctor --patch` retrieval.
- **0090**: doctor branches pinned by tests (evidence-broken path, `--repair`
  guard, no state file, report wording).
- **0091**: sync's mass-retirement guard keys on file-backed deliverable
  kinds, not `catalog.length`.
- **0092**: `export`/`import` of a verified review bundle (envelope, digest,
  schema and evidence chain all checked before object -> pointer -> state
  under the lock).
- **0093**: the state store's file lock extracted to `file-lock.ts` and shared
  with the global review-mode file; the refusal baseline shrank 322 -> 321.
- **0094**: the object store rooted in the git common dir, shared by every
  worktree, with a read-only legacy fallback.
- **0095**: git-failure classification - only a confirmed not-a-repository
  falls back silently; anything else is reported and `doctor` exits 1.

## What was measured

- Full suite green at every close: the last close is **1116 tests** (1113
  pass, 3 pre-existing platform skips).
- Refusal ratchet: 398 sites, baseline 321 (shrunk once, deliberately), 0 new.
- Reviews ran on the session model through the `odachi-reviewer` subagent;
  every feature was approved with only non-blocking findings.
- A real parity inventory of gentle-ai was read (authorized) and is the base
  of the residuals below.

## Decisions waiting on the human

1. **npm trusted publisher** for `gentle-mcp-server` (docs/trusted-publishing.md)
   is still unconfigured; npm serves 1.0.0 while a large unreleased body sits
   on master. Consider cutting the next release.
2. Interactive real-host smoke: load the plugins in genuine Claude Code /
   OpenCode sessions, and for Pi a real `pi mcp list`, `engram setup pi` and
   live skill discovery.
3. Live provider captures with a real model when quota allows.

## Standing residuals (recorded, not blocking)

- 0088: none.
- 0089: `ReviewPatchDiagnosis` does not declare the `unreadable` field that is
  spread into it, and the human report says "no pointer"/"missing" for it; the
  over-cap branch has no test.
- 0091: the new refusal test pins the whole message text, fragile to rewording.
- 0092: the `--json` branches of `export --out` and `import` have no test.
- 0093: the timeout test burns 5 real seconds; `withLock` is discovered by cast
  instead of being declared on `ReviewModeStore`.
- 0094: a transient git failure is now reported, but a damaged `.git` can still
  print "not a git repository" and be misclassified.
- 0095: same classification residual, recorded above.
- 0079 (2), 0084 (1), 0085 (3) remain frozen in their task docs.
- Hosts beyond claude/opencode/pi remain **paused by explicit user decision**.
- `docs/decisions/` carry the deferred compatibility-diff verification (0041).

## Parity against gentle-ai (inventory read this session)

Biggest remaining gaps, in order:

1. **Review authority store**: gentle-ai keeps an append-only content-addressed
   event chain per lineage under the git common dir, with a compact authority
   store, receipts, per-store and maintenance locks, and authority verbs
   (`repair`, `recover`, `reclaim`, `store-reset`, `inspect-authority`,
   `inspect-candidate`, `reopen-results`, `lens-context`, `capabilities`,
   `schema`, `opencode-transport`, `review-resume`, `review-validate`,
   `capture-*` per role). We have the seed (CAS, patch pointer, bundle
   export/import, doctor repair, one lock) but not the chain store.
2. Hosts: 18 there, 3 here (others paused by decision); direct review capture
   verified only for OpenCode here.
3. Bench with real journeys (we have an offline triggering proxy).
4. Release policy/provenance and Minisign-signed checksums; their shell
   installer provisions a private runtime, which does not apply to an npm
   MCP server.
5. Contracts: they have review-integration v1 and v2, a provider contract
   bundle and telemetry contracts; we have v1.
6. Telemetry and the extra hosts are deliberately excluded.

## Suggested next features (need human approval, one at a time)

- The lineage authority store, as a program: first the per-lineage event chain
  in the common dir, then receipts, then the authority verbs.
- Bench with real journeys.
- The residuals above, smallest first.
