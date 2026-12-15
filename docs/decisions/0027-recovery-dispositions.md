# 0027 - Declare a recovery disposition when a review supersedes another

## Context

A superseding `review_start` used to record only that the new review replaced
the old one (`supersedes` plus the inherited `lineageId`, ADR 0014). Nothing
declared why the predecessor was being replaced, so after the fact nobody
could audit whether the supersession was routine, a reaction to an
invalidated predecessor, or a maintainer escalation — and nothing stopped two
generations of one lineage from each spending a full correction round.

gentle-ai already solves this: a recovery successor freezes
`CompactRecoveryProvenance` into its authority
(`internal/reviewtransaction/compact.go:714-725`) — predecessor lineage and
revision, disposition (`scope_changed` | `invalidated` | `escalated`,
`compact.go:706-712`), reason, actor, recovered-at, maintainer authorization
for escalations, and the correction accounting the predecessor already spent —
validated at `compact.go:844-870` with `MaxCompactCorrectionAttempts = 1`
(`compact.go:20-23`). This ADR ports that provenance into the lite review
model, adapted to its identities.

## Decision

- A superseding `review_start` must declare `disposition`, `dispositionReason`
  and `actor` together; any of them without `supersedes` is refused
  (`recovery disposition requires supersedes`). The service builds the
  provenance inside the lock after `resolveSupersession`, so
  `predecessorRevision` is the predecessor's evidence length at supersede
  time, and freezes it into the successor's stored `recovery` and its
  `started` evidence event (committed last in the canonical evidence hash).
- Validation mirrors `compact.go:844-870`: predecessor lineage non-blank and
  different from the successor, predecessor revision a non-negative integer,
  reason trimmed non-blank within 500 UTF-8 bytes, actor within 200
  characters, `escalated` requires `maintainerAuthorization`, `evidenceRefs`
  are escalated-only, consumed attempts are 0..1, consumed lines are
  0..successor correction budget, zero attempts spend zero lines, and only
  `scope_changed` may preserve a consumed attempt. In this lite model a
  generation's unique identity is its review id (the shared `lineageId` is
  the chain id every generation inherits, unlike gentle-ai's per-generation
  lineage ids), so `predecessorLineageId` names the predecessor review id and
  the differ-check is against the successor's own review id.
- Disposition preconditions by predecessor status: `invalidated` requires the
  predecessor to actually be `invalidated`; `scope_changed` and `escalated`
  carry no extra rule beyond the existing supersession guard (an acknowledged
  predecessor still cannot be superseded).
- Correction accounting is preserved only for `scope_changed`: the successor
  records the predecessor's consumed attempt (a `correction_started` event in
  its evidence) and spent correction lines. A preserved consumed attempt
  blocks the successor's correction round (`startCorrection` refuses), so one
  lineage spends its single correction attempt exactly once.
- `evidenceRefs` (predecessor finding artifact digests) may be carried only
  by `escalated` recoveries; the service collects them from the predecessor's
  findings and refuses any ref that is not one of those digests.
- `maintainerAuthorization` is stored as attested text, exactly like
  `attestedBy`/`ackBy`: there is no cryptographic binding between the
  authorization text and the predecessor in this transport, and the record
  does not claim one. It proves a declaration was made and frozen, not who
  made it.

## Not ported

- The CAS predecessor revision token format: the lite revision is the
  evidence length (ADR 0025), not gentle-ai's revision digest.
- Recovered-evidence reuse into capture slots: predecessor findings are
  referenced by digest for escalations, never admitted as successor results.
- Repair, reclaim and store-reset recovery paths: this port covers the
  declared-disposition supersession only.

## Consequences

- Every supersession is auditable after the fact: disposition, reason, actor
  and the predecessor revision observed are frozen in the successor's
  evidence chain, and a hand edit to the stored copy breaks verification.
- Callers that supersede must now pass the disposition trio; a bare
  `supersedes` refuses naming the missing piece and stores nothing.
- A lineage whose predecessor already spent its correction round cannot
  correct again through a `scope_changed` successor; it seals fresh findings
  or ends `changes_requested` without a second round.
