# 0012 - Allow refuting blocker findings during capturing, with frozen-snapshot citations

## Context

The lite review (ADR 0005), the frozen candidate manifest (ADR 0009), the
hash-linked evidence chain (ADR 0010) and the bounded correction round
(ADR 0011) left one gap: a captured blocker was unchallengeable. Findings
were append-only while capturing and frozen once sealed, so a false-positive
blocker — a lens session misreading guarded code, cited against the frozen
snapshot — forced either a correction round over a non-bug or discarding
the whole review for a fresh one. There was no way to say, on the record,
"this blocker does not hold, and here is the evidence".

## Decision

- While a review is `capturing`, a blocker finding can be refuted with
  `review_refute {reviewId, findingIndex, by, reason, path?, line?}`.
  `by` (1..200 trimmed characters) and `reason` (1..2000) are required and
  attested; the refutation is stamped onto the finding
  (`refutedBy`/`refutedReason`/`refutedAt`, always together, plus optional
  `refutedPath`/`refutedLine`) and appended to the evidence chain as
  `finding_refuted`, reusing the existing payload fields (`attestedBy` for
  the refuter, `message` for the reason, `path`/`line` for the citation) so
  the canonical evidence hash order is unchanged.
- A claimed citation is validated against the frozen manifest exactly like
  a finding citation: unknown path, deleted file and out-of-range line all
  reject. Pathless refutation is allowed — an empty legacy manifest
  therefore rejects any path citation but still permits refuting a
  lens-level finding.
- The verdict ignores refuted blockers: `changes_requested` iff some
  blocker is unrefuted. A review whose every blocker was refuted seals
  `approved` and can be acknowledged like any approved review.
- `verifyReviewEvidence` accepts `finding_captured` and `finding_refuted`
  interleaved until `sealed`, and cross-checks every refutation event
  against the stored finding fields (refuter, reason, path, line, time),
  so post-hoc tampering with `refutedBy`/`refutedReason` breaks the chain
  at the next transition. Legacy reviews with an empty chain rebuild the
  refutation events deterministically from the stored fields.
- Refutation and correction are disjoint paths. A refuted blocker never
  needs addressing, never blocks correction entry (even pathless), and is
  excluded from correction scope and the addressed count; a finding cannot
  be both refuted and addressed. Addressing a refuted blocker rejects.

## Alternatives

- Refuting any severity: rejected — only blockers move the verdict, so
  refuting a warning or suggestion would add ceremony without changing any
  outcome. Non-blocker findings stay on the record unexplained, which costs
  nothing.
- Refuting after seal: rejected — findings are frozen once sealed; the
  correction round (ADR 0011) is the post-seal path, with its own targeted
  validation. Allowing post-seal refutation would reopen a sealed verdict
  without recapturing anything.
- Requiring a citation always: rejected — lens-level findings legitimately
  cite no path, and legacy reviews have no manifest to cite against. The
  citation is required only when a path is claimed, and then it must land
  inside the frozen snapshot.

## Consequences

- A false-positive blocker no longer forces a correction round or a new
  review: an independent session refutes it on the record and the review
  seals on its merits.
- Refuted and addressed are mutually exclusive through the API, and the
  evidence verification fails closed if a stored finding ever carries
  both — the two ways off `changes_requested` can never overlap.
- Correction scope ignores refuted blockers entirely: their cited files do
  not join the allowed-change set and do not count as addressed.
- The refutation is an attestation like `attestedBy`: the server proves
  who claimed the refutation and when, not that the claim is true. The
  residual trust gap is deliberate — the value comes from the refuter being
  a different session than the finding's author.

## Enforcement

- `tests/domain/review.test.ts` pins the refutation guards (sealed status,
  out-of-range index, non-blocker, double refute, bad `by`/`reason`,
  unknown / deleted / out-of-range citations), the verdict exclusions
  (sole refuted blocker seals approved; refuted plus unrefuted still
  requests changes), post-refutation tamper detection on `refutedBy` and
  `refutedReason`, the correction interplay (pathless refuted blocker
  neither blocks entry nor needs addressing; addressed count excludes it),
  the legacy chain rebuild including `finding_refuted`, and the refuted
  field pair rules in both parsers.
- `tests/mcp/server.test.ts` pins the stdio flow: a blocker citing a real
  frozen file/line is refuted by an independent session with citation,
  seals `approved` and burns on acknowledgement; a refutation citing an
  unknown path rejects as outside the frozen candidate.
