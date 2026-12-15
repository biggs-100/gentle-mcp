# 0028 - Freeze the review policy content and hash into every new review

## Context

A review freezes its candidate, its risk tier, its lens plan and its
correction budget at start, but not the rules that produced them. If the
defaults later change (a lens plan, a budget cap, an escalation item), a
stored review can no longer prove which rules it was judged under — and a
hand edit to a stored plan field is indistinguishable from a rule that was
always there.

gentle-ai already solves this: its compact state freezes the exact policy
text START read beside its hash (`FrozenPolicyContent` is "the exact policy
text START read before it derived PolicyHash"; a non-nil empty string is an
empty policy and nil remains readable historical authority,
`internal/reviewtransaction/compact.go:118-123`). START refuses when the
frozen content and the hash disagree and stores both together
(`compact.go:779-804`), state validation re-derives the hash on every read
(`compact.go:925-932`), and only the targeted validator fails closed when
the content is absent (`compact.go:2127-2128`). This ADR ports that binding
into the lite review model.

## Decision

- There is no policy FILE in this product. The frozen policy content is the
  canonical rules JSON derived at start from the domain's own constants
  (`reviewPolicyContent()` in `risk.ts`: version, tiers, per-tier lens plans
  from `requiredLensesForTier`, the default focus, the agent escalation
  items, the correction budget policy, its cap, and the correction context
  budget), and `reviewPolicyHash()` is its sha256. Building the content from
  the module's own constants means it cannot drift from the planner it
  describes; `review.ts` duplicates the derivation (type-stripped tests
  cannot runtime-import `./risk.js` from `review.ts`) and domain tests pin
  the copies together, including the `correctionContextLines` literal.
- Every NEW review is bound: `review_start` passes the canonical content
  into `createReview`, which derives the hash, refuses a supplied hash that
  disagrees (`frozen policy content does not match policy hash <hash>`), and
  freezes `policyHash` + `frozenPolicyContent` into the stored review and
  its `started` evidence event (committed last, present-only, in the
  canonical evidence hash, so historical event hashes are unchanged when
  the fields are absent). A domain-level `createReview` without either
  input defaults to the canonical pair.
- Verification re-derives, mirroring `compact.go:925-932`: the stored and
  started-event copies must agree in both directions, the fields live only
  on the started event, and when the frozen content is present its sha256
  must equal the policy hash — content without a hash fails verification.
- A hash-only review is the readable historical shape (mirroring a nil
  `FrozenPolicyContent` upstream): it verifies on stored/started agreement
  alone, but targeted validation fails closed without the semantic context
  (`validateCorrection` refuses with `no frozen policy content`, mirroring
  `compact.go:2127`). A legacy review with neither field is unaffected and
  validates correction exactly as before.
- Persisted parsing (`project-state.ts`, mirrored in `validateReviewShape`)
  accepts an optional lowercase 64-hex `policyHash` and an optional
  `frozenPolicyContent` of at most 65,536 characters on the review and its
  started event; content without a hash is a parse error, a hash without
  content is accepted. Summaries surface `policyHash` only; the full review
  (`review_get`) exposes the content and the started event carries both.

## Not ported

- The external `--policy` file: there is no policy artifact to read, so the
  frozen content is the effective rules derived from the domain constants,
  not a file's bytes.
- Request-context freezing (`RequestContextHash`/`FrozenRequestContext`,
  `compact.go:124-130`): this product freezes no request text into a review.

## Consequences

- A receipt now proves the rules its review was judged under: the frozen
  content travels with the review and its started event, and a hand edit to
  either the stored content or the hash breaks evidence verification.
- Every new review carries roughly 300 extra bytes of policy content; the
  summary surface carries only the hash.
- Hash-only historical reviews stay readable and verifiable, but can no
  longer validate a correction — they must be replaced by a new review,
  exactly as upstream authority with a nil frozen policy fails closed for
  targeted validation.
