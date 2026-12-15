# 0031 - Execute one review lens through a port and admit its result

## Context

A review today captures findings one at a time through `review_capture`: the
caller is the lens, and the server only validates and appends what it is told.
Nothing in this project runs a lens itself, so the server cannot execute the
plan it froze at start, and a finding's `attestedBy` is whatever the caller
claims.

gentle-ai executes its lenses through provider-owned reviewer actors: each
lens receives the frozen candidate, returns findings, and the native side
re-checks the candidate and admits or refuses the whole capture. This lite
model has no provider bindings and no host adapters, so the first step is the
smallest one that keeps the admission semantics: one lens, one runtime
mechanism (a command the host configures), a port the service calls, and the
same before/after candidate check and all-or-nothing admission.

## Decision

- **A port, not a binding.** `src/ports/review-executor.ts` declares
  `LensExecutionRequest` (review id, lens, base ref, diff hash, patch, frozen
  manifest), `ExecutedFinding` (lens, severity, optional path/line, message -
  no clock, no digest), `LensExecutionResult` (the attesting identity plus its
  findings) and `ExecuteLens`. The port imports domain types with `import
  type` only, so it stays dependency-free.
- **The patch is captured with the manifest.** `DiffCapture` now carries
  `patch`: the tracked diff text decoded from the exact `git diff` bytes the
  fingerprint was hashed from. Git is not run a second time for the same
  content. The 8 MiB cap is unchanged.
- **One runtime mechanism: a command.** `src/adapters/command-executor.ts`
  spawns `command` with an argv array (never a shell string), writes the
  composed prompt to its stdin and reads one JSON object from its stdout. The
  prompt is the lens paragraph taken from `skills/review/references/lenses.md`,
  the frozen manifest and the patch, followed by the exact output contract. A
  prompt over 4 MiB of UTF-8 bytes is refused as `context_budget_exceeded`
  before the spawn; the evidence is never truncated.
- **Typed refusals, never partial stores.** The closed set is
  `executor_unavailable`, `executor_timeout`, `context_budget_exceeded`,
  `malformed_result`, `candidate_moved` and `lens_not_planned`
  (`EXECUTION_REFUSALS`). The adapter raises the first three plus
  `malformed_result`; the pure validator
  `src/domain/review-execution.ts#validateExecutedResult` raises
  `malformed_result` for the first violation it finds (wrong lens, unknown
  severity, blank or over-2000 message, absolute, backslash or `..` path,
  line below 1) and normalizes the accepted findings; the service raises
  `candidate_moved` and `lens_not_planned`.
- **The service owns the order.**
  `ReviewService#executeLens` asserts the revision, requires `capturing`,
  requires the lens in `lensPlanFor(review)`, recaptures and compares
  `diffSha256`, calls the injected executor (a missing dependency is
  `executor_unavailable`, never a crash), validates the whole result, recaptures
  and compares again, and only then admits every finding through the existing
  `captureFinding` inside the store lock with the injected clock and the
  executor's `attestedBy`. Validation happens before any admission and the
  second drift check happens before the lock, so a malformed result or a moved
  candidate stores nothing.
- **The MCP surface is one tool.** `review_execute` takes
  `projectPath`, `reviewId`, `lens` and `expectedRevision`, sits next to
  `review_capture`, and returns the same `{ ok, review }` envelope as its
  siblings.
- **A clean lens is a finding, not silence.** A review seals on one finding
  per planned lens (`missing lenses` otherwise), so an execution that reports
  nothing cannot complete the plan. The prompt asks for exactly one
  `suggestion` whose message begins with `clean:` when the lens found nothing,
  and `validateExecutedResult` refuses an empty `findings` array as
  `malformed_result`. A success envelope therefore always means the lens left
  a trace the seal can count.
- **The binding is named at the process edge.**
  `commandExecutorFromEnv` reads `GENTLE_MCP_LENS_EXECUTOR`: the value is a
  command line (a quote-aware split: whitespace separates tokens, double
  quotes group a token and are stripped), its first token is the command and
  the rest are its arguments, and the prompt arrives on stdin. A value that
  exists wholesale as a path on disk is instead treated as a bare command
  with no arguments, for back-compat with configurations that name a single
  executable, including paths containing spaces. `src/index.ts` binds it once
  at startup; a server built in-process injects an executor through
  `createServer`'s third argument. Unset or blank
  configures nothing, so the tool refuses with `executor_unavailable` instead
  of guessing a host binary and spawning something nobody named.

## Scope, honestly

This is one lens on one runtime mechanism. Four lenses, four providers,
provider-issued contexts, telemetry and host adapters are out of scope; the
command adapter is a working mechanism, not the final relay. The port exists
precisely so a relay adapter (a host Task, a provider subprocess) can
implement the same `ExecuteLens` later without the service, the validator or
the admission rules changing. The server spawns only the executable the
environment names (`GENTLE_MCP_LENS_EXECUTOR`) and configures none when it is
unset, so `review_execute` reports `executor_unavailable` there by design.

## Consequences

- A lens can now run against the frozen candidate without touching the
  worktree, and everything it reports passes the same admission path as a
  hand-captured finding: artifact digest, lens plan, frozen path and line,
  evidence chain.
- A candidate that moves before or during the execution is refused and
  stores nothing, so a lens never reviews bytes other than the ones the
  review froze.
- The patch contains the tracked diff only. An untracked new file is pinned
  by its manifest entry (path, sha256, size, line count) but its content is
  not in the patch text; a lens reports on it only from the manifest. A relay
  adapter with file access can read it later without changing this contract.
- The composed prompt is bounded at 4 MiB, so a very large candidate cannot
  be reviewed by one execution; it is refused, never shortened.
- A result that omits `path` and `line` is valid; a result that cites a path
  outside the frozen manifest still fails admission (`out_of_scope`) and,
  because admission is all-or-nothing, stores nothing.

## Alternatives rejected

- **Let the caller keep capturing per finding (status quo).** No execution,
  and `attestedBy` stays a claim. The point of this step is that the server
  runs the lens it planned.
- **A relay adapter built now (host Task, provider subprocess).** It needs a
  host binding this repository does not have, and the design would be guessed
  rather than proven. The command mechanism proves the port and the admission
  path with something reproducible.
- **Shell interpolation of the prompt as a command argument.** A patch is
  arbitrary text; passing it through a shell is an injection surface. The
  prompt goes on stdin as an argv array.
- **Truncating an over-budget prompt.** A lens that sees half a candidate
  reports a verdict about bytes nobody reviewed. The budget refuses instead.
- **Admitting findings as they validate.** A malformed tail would leave a
  valid head stored from a result that was refused as a whole. Validate first,
  admit once.
