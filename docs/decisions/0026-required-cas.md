# 0026 - Require the expected revision on every review mutation

## Context

ADR 0025 made the review revision (evidence length, `revisionFor` in
`src/domain/review.ts`) available from `review_status` and let every
mutating review tool accept an optional `expectedRevision` compare-and-swap
guard. Optional meant a caller could simply omit it, and the mutation went
through unbound: the CAS was advice, not identity. gentle-ai binds every
transition to the STATUS-derived expected revision and fails closed on a
mismatch, so a stale caller can never build on a review that moved
underneath it.

References: ADR 0025 (`docs/decisions/0025-review-status-negotiation.md` —
the STATUS binding `{reviewId, lineageId, diffSha256, revision}` and the
optional first step); gentle-ai's `next_transition` binding, where every
returned transition carries the revision the next command must present.

## Decision

- Compare-and-swap is mandatory on every review mutation: `review_capture`,
  `review_refute`, `review_seal`, `review_correction_start`,
  `review_finding_addressed`, `review_correction_validate`, `review_ack`,
  `review_abandon` and `review_invalidate` all require `expectedRevision`
  at the MCP schema (`expectedRevisionField` in
  `src/server/create-server.ts` is no longer optional) and at the service
  (`assertRevision` in `src/server/review.ts`).
- The required value is the binding revision from `review_status` — or,
  equivalently, the last summary/full-review `revision`, since both are the
  evidence length (ADR 0025). Callers re-derive it after each step: every
  mutation appends exactly one evidence event, so the revision increments
  by exactly 1 per mutation and the previous step's returned revision is
  the next step's expected revision.
- Missing and stale both refuse, storing nothing: a missing, negative or
  non-integer `expectedRevision` throws `expectedRevision is required:
  call review_status and pass the binding revision`; a mismatched one keeps
  the `revision conflict: expected revision … but current revision is …`
  refusal. The check stays inside the lock, after loading and before the
  domain transition, exactly where ADR 0025 placed it.
- `ack` takes `expectedRevision` as its third parameter (`by` moves after
  it), so the bound revision reads uniformly across the service surface.

## Not changed

- Revision identity: still the evidence length (ADR 0025) — no stored
  counter, no token format.
- Everything outside reviews stays optional where it was: the review-mode
  toggle (`review_mode` remains read-only at the MCP surface, writes stay
  CLI-only), tasks, and all read-only tools carry no CAS guard. The
  requirement binds review mutations only, because only they have a
  STATUS-derived binding to present.

## Consequences

- A caller must ask `review_status` (or read the last `revision`) before
  each mutation; the flow is derive → mutate → re-derive, mirroring
  gentle-ai's STATUS-bound transitions.
- Truly concurrent mutations on one review now fail loud at CAS instead of
  silently interleaving: the second caller gets the conflict refusal and
  stores nothing, then re-derives the current revision.
- In-process callers of `createReviewService` must pass `expectedRevision`
  explicitly; the type makes omission a compile error, and the runtime
  guard covers untyped (dist-imported) callers.
