# 0023 - Let the agent escalate a review to high risk by citing an item and freeze it

## Context

The risk tier was purely assessor-derived: passive ran no lenses, medium ran
one focus lens, and high ran all four (ADR 0013, ADR 0021). An agent that
knew a candidate was riskier than its paths looked had no way to say so: a
doc-only diff with an irreversible side effect still started freely.
gentle-ai closes that gap with an agent escalation: the agent cites one
item of a shared six-item high-risk list and states a bounded reason, and
the tier rises to high before lenses, consent and the frozen binding are
derived, so the consent envelope and the lens plan always see the escalated
tier and can never rerun at the lower one.

References (gentle-ai, read-only):
`internal/reviewtransaction/compact.go` `CompactAgentEscalation.Validate`
(item 1-6, non-empty reason of at most `AgentEscalationReasonMax` = 500)
and `FreezeAgentEscalation` (the one-time freeze);
`internal/cli/review_escalation.go` `escalateReviewStartAssessment` (sets
the high level, prepends the `agent_escalation` reason, and only ever
raises); `docs/review-integration.md:311` for the item list and the rule
that the item and reason flags must come together.

## Decision

- The six items, copied from gentle-ai: 1 data or irreversible effects,
  2 security, 3 contracts others consume, 4 concurrency, 5 delivery or
  environment, 6 no test would catch a regression. An escalation is
  `{ item: 1..6, reason }` where the reason is trimmed non-empty and at
  most 500 UTF-8 bytes (`AGENT_ESCALATION_REASON_MAX_BYTES`; the bound is
  bytes via `TextEncoder`, not characters). `validateAgentEscalation`
  refuses anything else with one message.
- `escalateAssessment(assessment, escalation?)` mirrors
  `escalateReviewStartAssessment`: undefined returns the assessment
  unchanged; otherwise the tier becomes `high`, `agent_escalation` is
  prepended to the reasons (deduped, order preserved), and the plan becomes
  the high plan (all four lenses). Escalation can only raise: a high
  candidate stays high.
- Ordering at start mirrors gentle-ai START: escalation is applied right
  after `assessRisk`, before lens selection and consent. `review_assess`
  applies the same pairing and reports the same escalated assessment
  without writing, so the hash a human consents to is the escalated
  candidate's. `escalateItem` and `escalateReason` must come together;
  either one alone is refused and creates nothing.
- The escalation is frozen one time at start, like gentle-ai's
  `FreezeAgentEscalation`: it travels on the review as `agentEscalation`
  and into the `started` evidence event as the last canonical field
  (`{ item, reason }`, present only), so historical started hashes are
  unchanged when it is absent. It cannot be added or edited afterwards.
- Verification cross-checks the stored escalation against the started
  event in both directions (like `selectedLenses`), and an escalation
  beside a non-high tier fails verification. Both persisted-shape parsers
  (`validateReviewShape` and `project-state.ts`, which duplicate the narrow
  rule per convention) demand item 1-6, a non-blank reason of at most 500
  UTF-8 bytes, the high tier, and an evidence chain. Historical reviews
  without an escalation are unaffected.
- Summaries and the full review surface carry `agentEscalation` when
  present, so `review_get` and `review_start` show the frozen citation.

## Not ported

- The STATUS `next_transition` carrying of escalation words
  (`reviewEscalationFollowUpArguments`): this lite model has no transition
  tokens to repeat, so the caller simply passes the same pair on every
  `review_assess`/`review_start` call.
- CAS / revision tokens and candidate bindings from the Go transaction
  machinery: the freeze here is the `started` evidence event plus the
  stored review field, nothing more.

## Consequences

- An agent can always demand the full high review — all four lenses and a
  human consent decision — by citing why the classifier tier is too low,
  and the citation is attributable in the evidence chain.
- Escalating a passive candidate now owes consent: the "starts freely"
  path applies only to an un-escalated passive candidate.
- The classifier reasons stay first-class: `agent_escalation` is prepended,
  never a replacement, so the envelope names both why the diff looked
  ordinary and why the agent overruled it.
