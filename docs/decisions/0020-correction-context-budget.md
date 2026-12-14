# 0020 - Refuse an over-budget correction instead of truncating its evidence

## Context

The correction round (ADR 0011) validates a fix against the recaptured frozen
manifest. The targeted validator has to read the changed blocker-cited files in
full, and the evidence it reads is never truncated: a truncated manifest would
validate a fix against bytes nobody inspected. But the amount it may have to
read was unbounded — a blocker cited a file, the author "fixed" it by growing it
to hundreds of thousands of lines, and validation happily adopted the larger
manifest.

gentle-ai hit the same wall with a model context to measure: it assembles the
targeted-validator request and measures it against the runtime budget
(`internal/cli/review_correction_context.go`). This server is an MCP server: it
has no model context of its own, so there is nothing to measure at runtime.

## Decision

- The budget is `MAX_CORRECTION_CONTEXT_LINES = 20_000`, measured in **lines of
  the changed blocker-cited frozen files**. Lines are the unbounded dimension
  the validator must read, and the one we can measure deterministically from the
  manifest we already have.
- The check runs in `validateCorrection` **after** the scope checks (so it only
  sees files the blockers actually cite) and **before** the verdict is
  computed. A deleted file contributes zero lines; the total is compared with
  a strict `>`, so exactly the limit passes.
- An over-budget correction throws `CorrectionContextExceededError` carrying
  `lines`, `limit` and `paths`. The message says the evidence is never
  truncated, that retrying cannot succeed, and names the only exit:
  `abandon this review (review_abandon) and review the change as smaller
  candidates`.
- Deterministic only: the refusal comes from a fully assembled manifest, never
  from a doubt about what the validator would need. An unproven concern changes
  nothing (gentle-ai's tri-state principle: `correction_context_budget_exceeded`
  stops, an unproven probe does not).
- The function stays pure: it throws before any state is built, so the server's
  lock body never reaches `store.save` and the review stays `correcting`.

## What it does not do

- No runtime context measurement: there is no model context in an MCP server to
  measure.
- No STATUS projection or automatic release: the refusal names `review_abandon`,
  the author decides to release the lineage.
- No truncation: the evidence is either fully readable within the budget or the
  correction is refused.

## Alternatives

- Truncating the manifest to fit: rejected — the validator would then approve a
  fix against bytes it never read.
- Measuring the diff or byte size instead of lines: rejected — the validator
  reads lines, and a line count is what the manifest already stores per file.
- Stopping on an estimate of the validator's needs: rejected — a non
  deterministic doubt must never stop a lineage.

## Consequences

- A blocker whose fix balloons the cited file past the budget can no longer be
  validated in place; the round is refused with a message that names the release
  verb and the smaller-candidates path.
- The limit is a domain constant, pinned by tests at the boundary (20_000
  passes, 20_001 refuses) and for the sum across files and for deleted files.

## Reference

gentle-ai `internal/cli/review_correction_context.go`: the typed code
`correction_context_budget_exceeded` (line 22), `NextAction: "stop"` (line 34),
the "never truncated" preamble (line 151), the abandon-only exit (line 18) and
the continuation that names the release command (lines 141-183).

## Enforcement

- `tests/domain/review.test.ts` pins the refusal (fields and exact message), the
  no-mutation guarantee, the exact-limit pass, the multi-file sum with every
  path named, and a deleted blocker-cited file counting zero.
- `tests/mcp/server.test.ts` pins the stdio flow: a 20_001-line cited file,
  correction started and addressed, a real edit keeping 20_001 lines, validation
  refusing `ok:false` with `abandon` and `never truncated`, and `review_get`
  still reporting `correcting`.
