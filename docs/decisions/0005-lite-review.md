# ADR 0005 - Lite review: server-enforced state machine over a diff fingerprint, no review authority

## Context

Slice 4 adds a review step before work is marked done: look at the diff
through four lenses (risk, readability, reliability, resilience), reach a
deterministic verdict, and record that the outcome was acknowledged. The
reference implementation class (gentle-ai's receipt-driven review) carries
heavy guarantees — an immutable frozen candidate, provider-issued lineage
and receipts, independent reviewer/refuter roles, and a one-time
acknowledgement that burns the review authority. Slice 4 deliberately
builds the **lite** version: a server-enforced state machine in this
process, persisted in the same `.gentle-mcp/state.json`, with none of that
authority machinery.

## Decision

- **Pure domain aggregate** (`src/domain/review.ts`, stdlib-only): a Review
  is `{id, taskId?, baseRef, diffSha256, filesChanged, findings, status,
  verdict?, createdAt, updatedAt, acknowledgedAt?, ackBy?}` with status
  `capturing | verdict_ready | acknowledged`. A Finding is
  `{lens, severity, path?, line?, message, recordedAt}`; message is trimmed
  to 1..2000 chars, path (when present) must be relative with no leading
  `/`, no backslash and no `..` segments, line (when present) an integer
  ≥ 1. Pure functions own every rule: `createReview` (capturing, no
  findings), `captureFinding` (append-only, capturing only, immutable),
  `capturedLenses` (sorted unique), `verdictFor` (throws listing the missing
  lenses unless all four lenses were captured; `changes_requested` iff any
  blocker, else `approved`), `sealReview` (capturing → verdict_ready +
  verdict) and `acknowledgeReview` (verdict_ready → acknowledged, optional
  `by` ≤ 200 chars). Every invalid transition throws a pinned-message
  Error. `validateReviewShape` is the same narrow persisted-shape validator
  exported for reuse; `project-state.ts` duplicates those narrow checks in
  its parser exactly as it already duplicates the task shape checks (the
  `.ts`-direct tests cannot resolve a runtime sibling import from
  project-state, so the duplication pattern is forced by the test setup).
- **State**: `reviews: Review[]` joins project state back-compatibly like
  `tasks` (missing key → `[]`, wrong type or invalid entries reject, no
  schema version bump). `withReviews` mirrors `withTasks`.
- **Git adapter** (`src/adapters/git-diff.ts`): `captureDiff(projectRoot,
  baseRef?)` resolves the project realpath, requires a git repository
  (`git rev-parse --git-dir`, else `not a git repository`), verifies an
  explicit baseRef with `git rev-parse --verify <base>^{commit}`, and
  fingerprints `git diff --binary <base> -- .` bytes plus, for each
  untracked file in sorted order, its path and bytes — so new files affect
  `diffSha256` exactly like edits. Enumeration uses NUL-terminated plumbing
  output: `filesChanged` is the sorted union of `git diff --name-only -z`
  and `git ls-files --others --exclude-standard -z`, so non-ASCII names are
  never quoted and ignored files stay out via git's own rules. With no
  commits yet (unborn HEAD) the fingerprint is `git diff --cached --binary`
  (the index against the empty tree) followed by `git diff --binary` (the
  working-tree delta against the index), `filesChanged` is the sorted union
  of both `--name-only -z` listings plus untracked files, and the stored
  baseRef is `""`, which recapture passes back as that same
  index-plus-worktree mode.
  Total hashed bytes are capped at 8 MiB (`diff too large`). Git always
  runs via `execFile` argument arrays, never shell strings. One deliberate
  exclusion: gentle-mcp's own `.gentle-mcp` state directory is left out of
  the diff and the untracked fold, because capturing findings rewrites
  `state.json` — without the exclusion every review would seal as stale
  against its own bookkeeping.
- **Service** (`src/server/review.ts`): load → domain → save per operation,
  auto-initializing state on `review_start` like the task service. `start`
  optionally links a task (which must exist) but acknowledging a review
  never transitions the linked task — reviews and tasks stay decoupled.
  `seal` re-runs the capture against the review's own baseRef and refuses
  with `review is stale: diff changed since capture` when the fingerprint
  moved; completeness is checked first so the missing-lens error names
  what to capture next.
- **Tools** (`review_start`, `review_capture`, `review_seal`, `review_ack`,
  `review_get`, `review_list`) follow the existing ok/error structured
  envelopes. Start returns a summary (id, status, diffSha256, filesChanged
  count + list); capture/seal/ack/get return the full review; incomplete
  or stale seals fail `ok:false` with the pinned message.
- **Context**: `context_get` gains `openReviews` (capturing/verdict_ready:
  id, status, filesChangedCount; at most 10 listed, with `openReviewsTotal`
  and `openReviewsTruncated` carrying the full count) and renders an
  `open reviews` section — headed by the total, never the sliced length —
  in the text only when any exist, inside the same budget pipeline.
- **What lite does NOT guarantee** (explicitly, vs the RDD class):
  no candidate freeze or immutable evidence bundle — findings are
  self-reported by the caller and the fingerprint covers the diff, not the
  reviewer's reasoning; no provider-issued lineage, receipts, or authority
  tokens; no independent reviewer/refuter/validator roles and no
  separation between who wrote the code and who captures findings; no
  one-time burn — acknowledgement is a recorded state transition anyone
  with tool access can perform once, not a cryptographic consumption of
  authority; no risk-tier-based plan selection. What it does guarantee is
  the state machine itself: findings cannot be captured after sealing,
  sealing requires all four lenses and an unmoved diff, and the verdict is
  a deterministic function of the captured severities. **Server-enforced
  state machine only.**
- **Skill**: canonical `skills/review/` (SKILL.md + references/lenses.md)
  teaches start-before-fixes, four separate lens passes, seal-when-complete,
  restart-on-stale (never edit findings) and ack-records-outcome. The
  Claude plugin copy stays byte-identical (generic test over every
  canonical skill). `setup opencode` now copies **every** canonical skill
  (each `SKILL.md` + `references/` files) under the skills root
  (`<configDir>/skills` or the `skillsDir` override, which keeps meaning
  the root); uninstall removes per skill, all-or-nothing, reporting
  `skillsRemoved`/`skillsKept` while keeping the backward-compatible
  `workflowSkillRemoved`/`workflowSkillKept` booleans. Verify-failure
  rollback covers every copied skill file.

## Alternatives considered

- **Free-text review notes in task evidence.** Rejected: no lenses, no
  completeness rule, no verdict, nothing a later session can query.
- **Porting the full RDD lifecycle** (freeze, lineage, receipts, burn).
  Rejected for this slice: the authority machinery is the expensive part
  and buys guarantees (independent review, tamper-evidence) that a
  single-host lite tool cannot honestly offer; ADR records the gap instead
  of faking the ceremony.
- **Hashing only tracked diffs.** Rejected: a brand-new file is the most
  common review subject; untracked contents are folded into the hash so
  adding or editing a new file is detected as stale.
- **Including `.gentle-mcp/state.json` in the fingerprint.** Rejected by
  construction: the review's own writes would invalidate it (see Decision).

## Consequences

- Sealing after fixing code always fails stale until a new review is
  started — friction by design; the review skill says so up front (start
  before fixes).
- A review is evidence that four lenses were captured and a verdict
  computed, not proof that an independent party reviewed anything.
- State files grow with reviews; the narrow validator rejects malformed
  entries loudly instead of silently dropping them.
- `setup opencode` installs two skills now (workflow + review) and will
  install any future canonical skill without code changes.
- Enumeration is NUL-plumbing only (`diff --name-only -z` and
  `ls-files --others --exclude-standard -z`): no porcelain quoting to
  unescape, non-ASCII and ignored files are handled by git itself, and
  every git call is capped by a 15 s timeout.
- An unborn-HEAD review stores baseRef `""` instead of the literal `HEAD`,
  so seal's recapture round-trips the fallback instead of failing base
  verification on a ref that does not exist yet. Its fingerprint covers the
  index against the empty tree plus the working-tree delta, so staged
  content is fingerprinted at capture and re-staging changed content before
  seal reports stale.
- `start` captures before loading state and `seal` reloads and re-validates
  after recapture, with no await between that load and the save. That
  atomicity holds within this single server process only; two processes
  writing the same state file still race whole-file last-writer-wins.

## Enforcement

- `tests/domain/review.test.ts` pins the aggregate (defaults, immutable
  capture, after-seal/ack rejection, missing-lens listing, blocker vs
  approved verdicts, double seal/ack rejection, finding validation), the
  state back-compat (missing → `[]`, wrong type rejects, roundtrip), and
  the git adapter over temp repositories (stable clean hash, modified and
  untracked files, non-repo rejection, explicit baseRef, 8 MiB cap).
- `tests/mcp/server.test.ts` drives the full stdio flow (start →
  four-lens capture incl. blocker → seal → changes_requested →
  capture-after-seal rejected → ack → double-ack rejected; missing-lens
  and stale seals as structured `ok:false`; list filtered by taskId;
  open review in `context_get` within budget) and pins every canonical
  skill byte-identical to its Claude plugin copy.
- `tests/setup/cli.test.ts` pins the generalized copy (both skills
  byte-identical, per-skill all-or-nothing uninstall, dry-run copies
  neither, verify-failure rollback leaves no skill copies, `skillsDir`
  root semantics) and `verifyEntrypoint` requires the six review tools.
- `tests/architecture/domain-purity.test.ts` keeps `review.ts` stdlib-only.
