# 0024 - Derive the correction budget from the original changed lines and freeze it at start

## Context

The correction round had exactly one size bound: the ADR 0020 context guard,
which refuses a correction whose changed blocker-cited files exceed 20_000
lines because the validator would have to read them. That bounds what the
validator reads, but nothing bounds how much of the candidate a "correction"
may rewrite: a 4-line candidate could be replaced wholesale inside its single
correction round and still validate.

gentle-ai derives the allowed correction size from the authored candidate
itself instead of a fixed cap, and freezes the derivation at START so neither
side can renegotiate it mid-flight.

References (gentle-ai, read-only):
`internal/reviewtransaction/risk.go:24`
(`MaxCorrectionChangedLines = 200`); `risk.go:287-292` (`CorrectionBudget(n)`
= min(200, ceil(n/2)), negative refused); `risk.go:301-310`
(`CompactCorrectionBudget`, the `floor_two` rule: n>0 with a legacy budget
below 2 yields 2, n=0 yields 0); `risk.go:275-283` (`CountChangedLines`:
additions+deletions, generated-golden/binary/mode-only changes skipped);
`internal/reviewtransaction/compact.go:27-33` (the persisted policy name
`floor_two`); `compact.go:804-805` (budget and policy frozen at START);
`compact.go:822-832` (`CompactExpectedBudget` re-derives the budget and
rejects unknown policies).

## Decision

- The budget formula is copied from gentle-ai exactly (`floor_two`):
  `correctionBudgetFor(n)` in `src/domain/risk.ts` refuses negative or
  non-integer `n`, takes min(200, ceil(n/2)), then floors a positive
  candidate at 2. `MAX_CORRECTION_CHANGED_LINES = 200` and
  `CORRECTION_BUDGET_POLICY = 'floor_two'` are the named constants. The tiny
  formula is duplicated in `review.ts` and `project-state.ts` per the domain
  convention (no new runtime sibling imports), pinned by tests on both sides.
- The budget is frozen at START: `review_start` derives it from the captured
  `originalChangedLines` and stores `originalChangedLines`,
  `correctionBudget` and `correctionBudgetPolicy` on the review and in the
  `started` evidence event (present-only canonical fields appended at the
  end, so historical hashes are unchanged when absent). `review_assess`
  previews the same pair without writing. `createReview` re-derives and
  refuses a mismatched budget or a non-`floor_two` policy, and verification
  cross-checks the stored triple against the started event in both
  directions; a stored budget without its original line count, with an
  unknown policy, or unequal to the re-derived value fails verification and
  shape validation on both parsers.
- `originalChangedLines` is counted by the git adapter at capture: for a
  born repo, additions+deletions from `git diff --numstat -z <base>` (binary
  rows count zero) plus the line count of every untracked non-binary frozen
  file; for an unborn repo, the line count of every non-binary frozen file.
- Actual correction lines are measured between the correction-start snapshot
  and the validated files: `review_correction_start` snapshots every
  blocker-cited existing file to a git blob (`git hash-object -w`) and the
  domain stores that baseline internally (never exposed over MCP);
  `review_correction_validate` diffs each blob against the current file
  (`git cat-file blob` + `git diff --numstat --no-index`, binary rows zero)
  and the domain sums the changed cited paths. Over-budget corrections throw
  `CorrectionBudgetExceededError` before anything is applied — the review
  stays `correcting`, unchanged, and the error names `review_abandon` and
  reviewing the change as smaller candidates. A within-budget success
  records `correctionActualLines`, surfaced in summaries and the full review.
  The measurement fails closed: correction start recaptures and refuses when
  a cited file changed since sealing, requires a baseline entry for every
  existing cited path on budgeted reviews, and validation refuses any
  changed path without a measurement instead of counting it as zero.
- The ADR 0020 context-lines guard (20_000) remains, unchanged and separate,
  applied after the budget check: the two bounds measure different things.
  The budget bounds the size of the fix relative to the candidate it repairs;
  the context guard bounds what a validator must read to judge that fix,
  regardless of how small the edit was on a huge candidate. Both refuse
  rather than truncate, and both name abandoning as the exit.
- Legacy reviews persisted without a frozen budget keep context-only
  enforcement: no budget, no baseline, no actual-lines check — exactly the
  ADR 0020 behavior they were sealed under. Both parsers accept their shape
  unchanged.

## Not ported

- gentle-ai's generated/golden-file exclusion inside `CountChangedLines`:
  this lite model has no generated-file registry to skip against, so every
  changed line counts. Noted in the adapter code where the numstat is parsed.
- The Go transaction's CAS/revision machinery around the freeze: here the
  freeze is the `started` evidence event plus the stored review fields.

## Consequences

- A small candidate can no longer be rewritten wholesale under cover of a
  correction: a 4-line candidate owes a fix of at most 2 changed lines,
  measured honestly against the correction-start blobs.
- A large candidate is not strangled: the budget grows with the candidate,
  capped at 200 changed lines however large the original change was.
- The context guard and the budget guard can each refuse independently, and
  the error a user sees names which bound was hit and its exact numbers.
