# 0017 - Review recovery: abandon and invalidate release stuck reviews, never approved receipts

## Context

A review in gentle-mcp could only end one way: seal it, and (when approved)
acknowledge it. A review stranded mid-flight — a reviewer who went missing, a
correction round going nowhere, a review started against the wrong base —
had no honest exit. Leaving it in state forever pollutes `review_list`, and
deleting rows by hand would break the evidence chain's meaning.

Upstream gentle-ai already separates the two recovery verbs this lite model
needs. Its `compact.go` carries a pristine guard: a transaction that has
admitted nothing can be discarded outright, with nothing to account for. And
`review_correction_context.go` shows the other side: once findings were
admitted, releasing the review is a heavier, explicitly reasoned act because
real evidence is being given up. This record adopts the same two trust levels
at lite scale.

## Decision

- **Two verbs, two trust levels.**
  - `review_invalidate {reviewId, reason, by?}` is the light verb: it
    destroys nothing admitted — no findings, no verdict, no receipt — so a
    stated reason suffices.
  - `review_abandon {reviewId, reason, by?}` is the heavy verb: it releases
    a review whose captured findings are given up. The findings stay in the
    record as history, but the review is terminal, so giving them up is an
    explicit, reasoned act rather than a quiet discard.
- **Pristine, defined for this lite model.** A review is pristine when it is
  still `capturing`, has zero captured findings, and its evidence chain holds
  only the `started` event (an empty legacy chain counts: the transition
  rebuilds it to exactly that before appending). Anything else refuses to
  invalidate with a message containing `pristine`. Once a finding exists, the
  honest verb is abandon — invalidation must never pretend admitted evidence
  does not exist.
- **Abandon's reach.** `abandonReview` is allowed from `capturing`,
  `verdict_ready` and `correcting` — the states a review can be stranded in —
  and refused from every terminal status. It sets no verdict and mints no
  receipt.
- **Approved receipts are untouchable.** An `acknowledged` review can never be
  abandoned or invalidated, and neither verb removes or alters a receipt.
  Acknowledgement stays the single terminal burn (ADR 0014), and a refused
  release leaves an approved receipt covering exactly as before.
- **Reason required, `by` optional.** Both verbs require a trimmed, non-empty
  reason and carry an optional, trimmed `by` (whitespace-only normalizes to
  absent) — the acknowledgement precedent (`ackBy`), not upstream's
  maintainer binding with compare-and-swap. That machinery is disproportionate
  here: the per-project state lock serializes the transition, and the
  hash-linked evidence chain carries the integrity, so a stated reason plus
  an optional attestation is the proportionate guard.
- **Evidence, cross-checked like acknowledgement.** Each release appends its
  own terminal event (`abandoned` / `invalidated`) carrying the reason and
  the optional `by`, hashed into the chain. `verifyReviewEvidence` requires
  the stored release fields to match the terminal event, and a released
  status whose terminal event is missing or mismatched does not verify.
- **Superseding from a released review is allowed.** Only `acknowledged`
  blocks supersession. An abandoned or invalidated predecessor may be
  superseded, and the replacement inherits its lineage id: coverage counts
  only acknowledged approved reviews, so a released predecessor can never
  cover a diff, and lineage continuity stays honest.
- **Coverage exclusion by construction.** No coverage change was needed:
  `review_coverage` already counts only `acknowledged` + `approved` reviews
  with a verifying chain, so a released review is excluded simply by not
  being acknowledged.
- **MCP-only.** There is no CLI verb. The gate (`gentle-mcp gate`) remains the
  only CLI review surface, mirroring how every other review transition lives
  on MCP while delivery decisions stay with the human at the gate.

## Alternatives

- One release verb for every state: rejected. Pretending a review with
  captured findings is the same act as discarding an untouched one hides
  evidence loss; the pristine guard keeps the light verb honest.
- Deleting the review row on release: rejected. The evidence chain is the
  audit trail; a terminal status plus a terminal event keeps the history
  verifiable instead of leaving a gap.
- Requiring `by` and binding it to an operator identity (upstream-style
  maintainer binding/CAS): rejected as disproportionate for a lite model —
  the state lock plus the hash chain already make the transition atomic and
  attributable in the record.
- Blocking supersession from released reviews: rejected. The replacement
  inheriting the lineage is what keeps a recovery chain honest; coverage
  already refuses to count the released predecessor.
- A CLI `review abandon|invalidate` verb: rejected. Release is an
  in-flight review operation like capture/seal/ack, which are MCP-only; the
  gate stays the sole CLI review surface.

## Consequences

- A stuck review now has an honest terminal exit that never disturbs an
  approved receipt: invalidate the pristine mistake, abandon the stranded
  one, then start fresh — superseding the released attempt if lineage
  continuity matters.
- Two new terminal statuses (`abandoned`, `invalidated`) and two new
  evidence kinds ride the same persisted-review parsing on both duplicated
  sides (domain validator and project-state parser), each requiring its
  timestamp and reason once present.
- Capture, refute, seal and the correction round needed no changes: their
  existing status guards already refuse terminal statuses, including the
  two new ones.

## Enforcement

- `tests/domain/review.test.ts` pins abandon from capturing/verdict_ready/
  correcting, refusal from acknowledged/abandoned/invalidated, empty-reason
  refusal, `by` normalization, fields plus evidence event, chain verification
  (and non-verification when the terminal event is missing or mismatched),
  pristine-only invalidation and its refusals, terminal guards on the other
  transitions, supersession from released predecessors, and the
  project-state/validator round-trip.
- `tests/mcp/server.test.ts` pins the end-to-end surface: abandon releases
  with seal rejecting and coverage uncovered, pristine invalidate succeeding
  while a captured finding makes it reject, superseding an abandoned review
  inheriting its lineage, and abandon/invalidate refusing an acknowledged
  approved review whose receipt still covers.
