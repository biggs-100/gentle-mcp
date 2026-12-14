# 0015 - Delivery gates: `gate` as a thin CLI over coverage

## Context

gentle-ai installs pre-commit and pre-push gates backed by review
receipts: a delivery step runs only when the exact change carries an
approved receipt. Our server already answers that question over MCP:
`review_coverage` captures the working-tree diff and reports whether an
acknowledged, approved review covers the same diff hash and frozen
manifest. What was missing is a way for a git hook or a CI job - a
process, not an MCP client - to ask the same question and branch on the
answer.

## Decision

- Add one CLI verb, `gate [--project DIR] [--base REF] [--json]`. It
  calls the same `coverage()` implementation the `review_coverage` tool
  uses; there is no second matcher to drift from the first.
- Exit codes are the contract: `0` covered, `1` not covered, `2`
  usage or environment error (not a git repo, bad flag) with the error on
  stderr as `gentle-mcp: <message>`. Hooks and CI branch on the code, so
  `1` (a real answer: not approved) is never conflated with `2` (the
  check could not run).
- Human output names the proof: `covered by <reviewId> (receipt
  <receiptId>, lineage <lineageId>)`, receipt omitted when the legacy
  review has none; not covered prints the reason plus one hint. `--json`
  prints the coverage object in the tool's shape.
- Hooks are the human's to install: the README documents pre-commit
  (`gate`, the diff against `HEAD`) and pre-push (`gate --base
  origin/main`) examples, nothing writes into `.git/hooks`. Pre-push
  runs after the change is committed, so a bare `gate` would capture an
  empty diff against `HEAD` and block approved work; the explicit base is
  what makes the hook meaningful.

## Alternatives

- Auto-installing hooks into `.git/hooks`: rejected. It mutates the
  user's repository outside the project state, needs its own consent
  flow, and a hook the tool silently installed is a hook the user
  cannot reason about. Documentation keeps the human in control.
- A separate gate state machine (its own approvals, its own store):
  rejected. Coverage already is the check - an approved, acknowledged
  review with a verified evidence chain and matching frozen manifest -
  and a second state machine would be a second source of truth that can
  disagree with review state.
- A `--strict` flag that also fails on a missing project state: rejected
  for now. A project with no state has no approved receipt, so `1` (not
  covered) is the honest answer, not an error.

## Consequences

- The gate is exact-diff: any edit to a changed file - or a new untracked
  file - changes the diff hash and requires a new review. That is the
  point, and it is what makes `1` meaningful.
- A missing `.gentle-mcp/state.json` is not an error: it is not covered.
  A directory that is not a git repository is an error (`2`), because no
  diff can be captured at all.
- CI can call the same command: `gentle-mcp gate --base origin/main`.
  The job fails when the change is not covered (`1`), and errors when
  the check cannot run (`2`: not a git repo, an invalid or empty
  `--base`, a bad flag) - so a CI author must not read an invalid
  `--base` as a missing approval.
- Delivery authority stays outside the gate: `0` means an approved
  receipt covers this diff, not that pushing, merging or releasing is
  authorized. The gate informs; the human decides.

## Enforcement

- `tests/setup/cli.test.ts` pins the contract: not covered with no state
  (exit 1), a genuine acknowledged review covering the diff (exit 0,
  `covered by` with its receipt), a legacy acknowledged review without a
  receipt still covering with no `receipt` segment in the human line,
  uncovered again after an edit, `--json` parseable with
  `covered` true/false, `--base <real ref>` covering a committed diff
  reviewed against that base (and blocking after a further edit), and
  usage errors (missing or empty `--base` value, not a git repo, unknown
  flag once `gate` was read - before or after it) exiting 2 for `gate`
  while other subcommands stay at exit 1. An error thrown before any
  verb is read (`--bogus gate`) cannot know the intent and stays at
  exit 1: it fails closed, never as covered.
