# 0021 - Let the agent select review lenses at start, frozen with a reason

## Context

The tier used to decide both whether reviewers run and which lenses run:
passive ran none, medium ran `risk` only, and high ran all four (ADR 0013).
That conflates two decisions. Whether a candidate owes review at all is a
property of the diff; which lenses are worth running is a judgement about
where the risk in this candidate actually sits. gentle-ai separates them:
`SelectReviewLenses` maps a tier to a default plan (none for passive, exactly
one focus lens for medium, all four for high), and
`SelectAgentReviewLenses` lets the agent name any 1-4 lens subset on a
medium or high candidate when it also states why
(`ValidateLensSelectionReason`: non-blank, at most 500 characters). The
selection is frozen into the candidate at start, so the plan a review seals
against is the plan that was consented to, not one recomputed later.

References (gentle-ai, read-only): `internal/reviewtransaction/risk.go`
`SelectReviewLenses` and `SelectAgentReviewLenses`;
`internal/reviewtransaction/transaction.go` `validateAgentSelectedLenses`
and `validateSelectedLenses`; `internal/reviewtransaction/compact.go`
`LensSelectionReason` validation and its use when the selection is frozen;
`internal/cli/review_facade.go` START flow and the `--focus` default
`reliability`. The Go machinery behind those seams (CAS, revision tokens,
bindings, provider transports) is not ported - only the selection semantics
land in this domain model.

## Decision

- The tier decides whether reviewers run; focus or an agent selection
  decides which lenses run. `requiredLensesForTier` now returns the default
  plan per tier: passive `[]`, medium `['reliability']`, high all four in
  canonical order. `selectReviewLenses(assessment, focus?)` mirrors
  `SelectReviewLenses`: passive `[]`, medium `[focus ?? 'reliability']`
  (an unknown focus throws `unsupported review focus "<value>"`), high all
  four. Focus is consulted only on medium; passive and high ignore it.
- `selectAgentReviewLenses(assessment, lenses)` mirrors
  `SelectAgentReviewLenses`: the tier must be medium or high, every name
  must be a canonical lens, repeats are refused, an empty selection is
  refused, and any 1-4 subset is returned in canonical order.
- An agent selection requires a bounded reason:
  `validateLensSelectionReason` demands a trimmed non-blank string of at
  most 500 characters (`LENS_SELECTION_REASON_MAX`), so the choice is
  attributable. `review_start` accepts `lenses` + `lensesReason`, or a
  single `focus`, never both; `lensesReason` without `lenses` is refused.
  Selection runs before consent, and the consent envelope names the final
  frozen plan.
- The frozen plan travels on the review as `selectedLenses` (with
  `lensSelectionReason` when agent-selected) and into the `started`
  evidence event as canonical fields, hashed like every other field.
  Undefined fields are omitted, so historical started hashes are unchanged.
  `lensPlanFor(review)` is the single completeness source: the selected plan
  when frozen, otherwise `risk.requiredLenses` (all four for a legacy
  review with no stored risk). `verdictFor`, seal completeness and capture
  all read the plan through it. Capturing a lens outside the frozen plan is
  refused naming the plan - including on a passive review, whose empty plan
  refuses every capture.
- Verification cross-checks the stored selection against the started event
  in both directions: tampering with `selectedLenses` or
  `lensSelectionReason` after start breaks `verifyReviewEvidence`, exactly
  like tampering with the stored tier (ADR 0013).
- Persistence validates the selection shape in both parsers
  (`project-state.ts` and `validateReviewShape`): valid lens names in
  canonical order with no repeats; passive carries no lenses; medium
  without a reason names exactly one lens, high without a reason names all
  four, and any tier with a reason may name 1-4. A selection requires its
  evidence chain, like stored risk.

## The medium default change

Medium's default plan changed from `['risk']` to one focus lens defaulting
to `reliability`. This is breaking for new medium reviews: a caller that
captured only `risk` against the old default must now capture the focus
lens (or pass `focus: 'risk'`, or select lenses explicitly). Historical
reviews keep their frozen plans: a stored medium review without
`selectedLenses` still seals against its stored `requiredLenses`, and the
parsers accept the legacy medium `['risk']` plan verbatim instead of
rewriting it to the new default.

## Not ported yet

- Agent escalation that raises the tier when the agent wants more review
  than the assessment owes: the tier here stays purely assessor-derived.
- CAS / revision tokens and candidate bindings from the Go transaction
  machinery: this lite model freezes the diff hash and the plan, nothing
  more.
- Provider transports for running lenses in isolated sessions: capture
  remains caller-driven, with `attestedBy` as the attestation.

## Consequences

- A medium candidate costs exactly one lens pass by default, and the pass
  is the one named by the focus default rather than a fixed `risk` pass.
- An agent that knows where the risk sits can narrow a high candidate to
  the lenses that matter - but it must say why, in bounded words, and the
  reason is frozen into the evidence chain.
- Narrowing is one-way at start: the plan cannot be widened or narrowed
  after consent, and captures outside it are refused rather than silently
  extending the review.
