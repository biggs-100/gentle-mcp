# 0030 - Freeze a lineage generation counter into every review

## Context

A review lineage is a chain: a root review and the successors that replace
it through supersession (ADR 0027 recovery). Until now nothing on a review
said where in that chain it sits. The chain could be reconstructed by
walking `supersedes` links, but a hand-edited link silently rewrote history,
and nothing stopped two successors from replacing the same predecessor —
the lineage could fork without any record of the fork being refused.

gentle-ai already freezes this counter. Its facade builds a recovery
successor with `Generation: prior.Generation + 1`
(`internal/cli/review_facade.go:2130`), its compact state requires a
positive generation both at START (`internal/reviewtransaction/compact.go:769`)
and in state validation (`internal/reviewtransaction/compact.go:841`), and
its recovery path refuses a predecessor that already has a successor:
"recovery predecessor already has successor \<lineage\>; inspect the
existing authority..." (`internal/cli/review_last_event_closure_test.go:1378`).

## Decision

- **Generation is frozen at START.** Every new review carries
  `generation`: 1 for a root, and predecessor generation plus one for a
  successor, mirroring the facade arithmetic above. The server computes
  the successor value inside the start lock, after resolving supersession
  against the freshest state, and passes it to the domain; the domain
  defaults an absent generation to 1 and refuses anything that is not an
  integer >= 1 (`generation must be a positive integer`).
- **The generation is evidence.** It is stored on the review and on its
  `started` evidence event, committed last in the canonical evidence hash
  (after `frozenPolicyContent`), present-only, so historical event hashes
  are unchanged when it is absent. `verifyReviewEvidence` requires the
  started event and the stored field to agree in both directions, and the
  duplicated STATUS verifier in `status.ts` mirrors the hash field and the
  cross-check exactly, per ADR 0029. An empty evidence chain beside a
  stored generation is broken, not legacy: generation counts as a
  post-evidence field, like the selected lens plan.
- **A predecessor with a successor cannot be superseded again.** Inside
  the start lock, before anything is created, `review_start` refuses a
  supersession whose predecessor already has a successor:
  `lineage fork refused: <predecessorId> already has a successor
  (<existingSuccessorId>); inspect the existing authority`. This mirrors
  gentle-ai's already-has-successor recovery refusal and keeps a lineage
  a chain instead of a tree.
- **Legacy derivation walks the chain.** A review persisted before
  generations were frozen has no `generation` field. The domain helper
  `generationOf(review, byId)` returns the frozen value when present and
  otherwise derives it by counting `supersedes` depth through the reviews
  map (root = 1), stopping at a repeated id or a missing predecessor so a
  hand-edited cycle terminates instead of looping. The server uses it to
  freeze a legacy predecessor's successor at derived generation plus one.

## Not ported

- Per-generation lineage ids: gentle-ai mints a distinct lineage identity
  per generation and links them through recovery provenance. Here a
  generation's identity stays its review id and every generation inherits
  the shared `lineageId` (ADR 0027), so the counter is the only new
  lineage bookkeeping.
- CAS predecessor revision tokens: upstream binds a successor to the
  exact predecessor revision it observed through its transaction store.
  This lite model keeps its evidence-length revision and the
  `expectedRevision` guard instead; the generation is a frozen counter,
  not a compare-and-swap token.

## Consequences

- A review's place in its lineage is now tamper-evident: editing the
  stored generation, or the started event's, breaks both verifiers, and
  `review_start` summaries report the generation so a chain reads
  1, 2, 3 at a glance.
- A lineage can no longer fork silently: the second supersession of the
  same predecessor refuses and creates nothing, so the existing successor
  remains the only continuation and must be inspected or itself
  superseded.
- Legacy reviews verify exactly as before (generation absent everywhere is
  the historical shape); only a successor started from one derives the
  counter by walking its chain once, at start.
