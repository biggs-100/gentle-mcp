# 0010 - Chain review evidence with a hash-linked event log and burn authority on acknowledgement

## Context

The lite review (ADR 0005) and the frozen candidate manifest (ADR 0009)
proved *which bytes* a review described, but not *how the stored review
came to be*. Findings, the verdict and the acknowledgement were plain
fields in project state: editing any of them in the state file left no
detectable trace, and acknowledging a `changes_requested` verdict
recorded the outcome of a review that had demanded changes.

## Decision

- Every review carries an append-only, hash-linked evidence chain
  (`evidence`): one event per transition — `started` (seeded by
  `review_start`), `finding_captured` (per captured finding), `sealed`
  (the verdict), and `acknowledged` (the acknowledgement). Each event
  records its sequence number, timestamp, the previous event's hash and
  its own hash, plus the payload that transition decided (finding
  index/lens/severity/path/line/attestation/message, verdict and finding
  count, or the acknowledging identity).
- The hash is canonical: sha256 over the JSON serialization of the event
  payload built in a fixed key order (`seq`, `kind`, `at`, `prevHash`,
  then the optional payload fields in declaration order, omitting
  undefined fields). The first event chains from a genesis prev-hash of
  64 zeroes (`REVIEW_EVIDENCE_GENESIS`). `verifyReviewEvidence` recomputes
  every hash and linkage and contrasts each event payload with the stored
  findings, verdict, diff and acknowledgement fields; a tampered field —
  in an event or in those stored fields — breaks the chain.
- Transitions enforce the chain: capture, seal and acknowledge refuse to
  run on a review whose stored evidence does not verify
  (`review evidence chain is broken`). Shape validation on load checks
  structure only (sequence, kinds, hex digests, payload types); hash
  recomputation stays with the transitions.
- Legacy reviews persisted before the chain existed load with an empty
  chain. The first transition after upgrade rebuilds the chain
  deterministically from stored state — a `started` event anchored at
  `createdAt`, one `finding_captured` per stored finding anchored at its
  `recordedAt`, and a `sealed` event when a verdict is already stored —
  then appends the new event. The rebuild is a *reconstruction anchor*,
  not original proof: it makes the stored fields hash-consistent from
  that point on, but it cannot prove how those fields were originally
  produced.
- Acknowledgement burns authority, and only for `approved` verdicts:
  acknowledging a `changes_requested` review is rejected. Acknowledging
  an approved review appends the terminal `acknowledged` event;
  summaries report `burned: true` for acknowledged reviews. This is
  still not a receipt system — no signed envelopes are issued — but the
  stored lifecycle can no longer silently extend past its verdict.

## Alternatives

- Signing each transition with a key: rejected for this slice — there is
  no key management story in gentle-mcp yet, and an unsigned hash chain
  already makes casual or accidental edits to stored state detectable.
  A later slice can sign the chain tip when receipt issuance lands.
- Recomputing and rejecting broken chains at load time: rejected —
  a state file whose chain was damaged would become unloadable and
  every tool would fail, including read-only listings. Load validates
  shape; transitions refuse to extend a broken chain, which is where
  new authority would be minted.
- Allowing acknowledgement of `changes_requested` verdicts as a plain
  "outcome seen" record: rejected — acknowledgement is the act that
  burns the review's authority, and burning a review that demanded
  changes would launder a failed verdict into a closed one. Fix the
  code and start a new review instead.

## Consequences

- Sealing and acknowledging now also prove continuity: the sealed event
  commits to the finding count and diff fingerprint, and the
  acknowledged event commits to the verdict that was burned.
- Tampering with stored findings, verdict or acknowledgement metadata
  after the fact breaks verification at the next transition instead of
  passing silently.
- Reviews persisted before this change gain a rebuilt chain on their
  next capture/seal/ack; the rebuilt prefix is an anchor over stored
  fields, not evidence they were captured that way. A rebuilding review
  is verified before the rebuilt chain is used: a contradiction that
  survives the rebuild -for example an `acknowledged` status without its
  `acknowledged` event- is refused as a broken chain instead of being
  persisted with a chain its own verifier rejects. A stray verdict on a
  `capturing` review is not a surviving contradiction: the rebuild
  reconciles it by omitting the `sealed` event the status cannot carry,
  so no sealed event is ever minted for a review that never sealed.
- Timestamps are cross-checked, not only payloads: the `started` event
  must carry `createdAt`, each `finding_captured` event its finding's
  `recordedAt`, and the `acknowledged` event `acknowledgedAt`. Editing a
  timestamp in stored state breaks verification exactly like editing a
  severity or a verdict.
- Summaries expose `evidenceVerified` because an acknowledged review
  has no later transition where verification could run: `review_list`
  reports the verifier's answer alongside `evidenceCount`,
  `evidenceTipHash` and `burned`, so a tampered terminal review is
  visible instead of silently trusted.
- Residual gap, unchanged: a genuinely pre-chain review is
  indistinguishable from one whose evidence was stripped, so an empty
  chain is a consistency anchor, not proof. It is accepted (outside
  `correcting`) and rebuilt on the next transition; it cannot show how
  the stored fields were produced.
- Residual gap, stated plainly: the chain proves the internal
  consistency of stored state — that the recorded events follow from
  each other without later edits. It does not prove reviewer
  independence; lens isolation remains attested by the capturing
  session, exactly as ADR 0009 documented.

## Enforcement

- `tests/domain/review.test.ts` pins chain seeding, per-transition
  appends and linkage, tamper detection (events and stored fields) at
  capture/seal/ack, the approved-only acknowledgement burn, legacy
  rebuilds on capture, seal and ack, and structural evidence validation
  (missing, malformed hash, sequence gap, unknown kind).
- `tests/mcp/server.test.ts` pins the stdio flow: `evidenceCount`
  growth across start/capture/seal, `evidenceTipHash` present after
  seal, `burned` flipping only on an approved acknowledgement, and a
  `changes_requested` acknowledgement rejected over MCP.
- `tests/setup/cli.test.ts` pins the persistence parser rejecting a
  malformed evidence event in stored state.
