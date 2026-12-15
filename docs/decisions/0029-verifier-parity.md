# 0029 - Pin both evidence verifiers to one shared corpus

## Context

`src/domain/review.ts` owns the canonical evidence hash and
`verifyReviewEvidence`; `src/domain/status.ts` duplicates both so the STATUS
negotiation (ADR 0025) can derive `captured_artifacts_unverifiable` without a
runtime sibling import. The duplication is forced by the test harness: the
domain files are executed directly as `.ts` by the src-level tests, and
Node's type stripping cannot resolve a runtime `./review.js` import (only
type-only imports are erased) — see the purity note at the top of
`src/domain/status.ts`, the same pattern `review.ts` itself uses for
`risk.ts`.

Duplicated verifiers drift. The STATUS copy already missed the recovery
provenance fields when they landed (ADR 0027) and again the frozen policy
binding fields (ADR 0028), and each time the fix was a production patch after
the fact: for a window, STATUS answered differently from the review verifier
on exactly the reviews carrying the new fields. Nothing structural stopped
the next canonical field from drifting the same way.

## Decision

- The duplication stays; it is pinned instead of removed. `review.ts`
  exports `EVIDENCE_CANONICAL_FIELDS`, every field name the canonical payload
  commits to in commitment order, and `status.ts` exports
  `hashStatusEvidenceEvent` over its own copy of the canonical hash.
  `tests/domain/verifier-parity.test.ts` enforces parity three ways:
  1. **Hash equality** — for every evidence event of every corpus review,
     `hashEvidenceEvent(event) === hashStatusEvidenceEvent(event)`, and both
     equal the stored hash on a valid review.
  2. **Verdict agreement** — for every corpus review,
     `verifyReviewEvidence(review)` equals the STATUS derivation not
     answering `captured_artifacts_unverifiable`. The corpus is built
     through the domain transitions and covers a sealed `changes_requested`
     review, an acknowledged approved review, an abandoned review, an
     invalidated review, a corrected-and-validated review, a recovery
     successor (ADR 0027), an escalated review, and an agent-selected-lenses
     review; every corpus review also asserts the default frozen policy pair
     (ADR 0028). A tamper sweep then requires BOTH verifiers to reject 18
     no-rehash mutations (event hash/seq/prevHash, `started` tier and lens
     plan, stored tier/plan/reason/escalation/budget/recovery/policy fields,
     finding message and artifact digest, and a `finding_captured` message),
     plus 4 stored-only mutations whose whole chain is then rehashed with
     the review.ts hasher — internally hash-consistent under both hashers,
     so only the stored-field cross-checks can reject them.
  3. **Field inventory** — the test reads both sources and asserts every
     name in `EVIDENCE_CANONICAL_FIELDS` appears in each copy's base payload
     (`payload.<name>` or `<name>:`). A canonical field added to one copy
     only trips this alarm before it can ship.

- Checklist for adding a canonical field (the alarm names the gap; this is
  the order to close it):
  1. `review.ts`: add the field to the payload in `canonicalEvidenceHash`
     (commitment order), to `makeEvidenceEvent` and `rebuildEvidence`, to
     the cross-checks in `verifyReviewEvidence`, and to the persisted parser
     (`validateEvidenceEvents` / `validateReviewShape`).
  2. `review.ts`: add the name to `EVIDENCE_CANONICAL_FIELDS`.
  3. `status.ts`: mirror the payload field in its `canonicalEvidenceHash`,
     the cross-check in its `verifyEvidence` copy, and any parser twin.
  4. `tests/domain/verifier-parity.test.ts`: add a corpus case (and tamper
     mutations) exercising the new field, so both copies are pinned over it.

## Not ported

- A single shared verifier module: impossible under the type-stripping
  constraint above without changing how the src-level tests load the domain.
  `hashStatusEvidenceEvent` is the exported seam the parity test pins.

## Consequences

- Drift now fails a test instead of silently changing STATUS answers: a
  field added to one copy only breaks the field inventory, and a field
  committed differently breaks hash equality or verdict agreement over the
  corpus.
- The honest limitation: this is behavioral parity over the shared corpus
  and the tamper sweep, not a proof that the two copies agree on all inputs.
  A field exercised by no corpus case could still drift in behavior while
  passing the inventory check, which is why the checklist's corpus case is
  part of adding a field, not an optional extra.
