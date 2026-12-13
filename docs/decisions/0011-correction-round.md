# 0011 - Add one bounded correction round with targeted validation against the frozen manifest

## Context

The lite review (ADR 0005), the frozen candidate manifest (ADR 0009), and
the hash-linked evidence chain (ADR 0010) left one gap: a
`changes_requested` verdict could not be acknowledged, so fixing a blocker
meant starting a brand-new review. That discarded the original lineage —
the sealed verdict, every captured finding, and the acknowledgement
history — and forced four fresh lens passes over a diff that had only
moved in the files the blockers actually cited.

## Decision

- A sealed `changes_requested` review may enter exactly one correction
  round (`correcting`). `review_correction_start` requires
  `verdict_ready` plus a `changes_requested` verdict and rejects any
  review that already carries a `correction_started` event, so there is
  one round only.
- During the round, each blocker finding is marked addressed with
  `review_finding_addressed {findingIndex, by}`. Only blocker findings
  can be addressed, at most once, and the addressing is stamped onto the
  finding (`addressedBy`/`addressedAt`, always together) and appended to
  the evidence chain as `finding_addressed`.
- `review_correction_validate` recaptures the diff and validates against
  the frozen manifest: every blocker must be addressed; every blocker
  must cite a frozen path; only paths cited by blocker findings may
  differ from the frozen manifest; and every blocker-cited path must
  have changed. On success the review adopts the recaptured manifest and
  fingerprint, recomputes its verdict (approved once every blocker is
  addressed), returns to `verdict_ready`, and appends
  `correction_validated` with the addressed-blocker count. The corrected
  review can then be acknowledged and burns authority exactly like a
  directly approved one.
- Evidence phases stay strictly ordered — `started`,
  `finding_captured*`, `sealed`, `correction_started`,
  `finding_addressed*`, `correction_validated`, `acknowledged` — and
  `verifyReviewEvidence` cross-checks the correction events against the
  stored findings, verdict and diff: the seal now commits to the
  original `changes_requested` verdict and fingerprint, addressing
  events must match the addressed findings one-to-one, and the
  validation event must match the recomputed verdict, the new diff and
  the addressed-blocker count. Legacy reviews with an empty chain keep
  rebuilding deterministically on their next transition, as before.

## Alternatives

- Starting a brand-new review after fixing blockers: rejected — it loses
  lineage. The correction round keeps the sealed verdict, findings and
  evidence chain on one review, so the fix and its validation stay
  attached to the verdict that demanded them.
- Allowing the correction to change any file: rejected — validation
  would prove nothing about the findings. Restricting changes to
  blocker-cited frozen paths makes the recaptured manifest itself the
  proof that the fix stayed inside the scope the blockers declared.
- Not requiring every blocker-cited file to change: rejected — a fix
  that leaves a cited file untouched has not addressed the finding that
  cites it, so the round must fail instead of approving an unchanged
  file.

## Consequences

- A `changes_requested` review now has a bounded path to `approved`
  without losing its history, and the evidence chain records the whole
  arc: seal, correction start, per-finding addressing, validation and
  the terminal acknowledgement.
- Summaries surface `inCorrection` and `correctionValidated`, so hosts
  can tell a review still inside its round from one already validated.
- The correction is deliberately narrow: one round, blocker findings
  only, blocker-cited frozen paths only. Anything larger still needs a
  new review, exactly as ADR 0010 prescribed for acknowledgement.
- A blocker without a frozen path is rejected at correction start
  (fail-fast) so the single round is not consumed by a review that can
  never validate: correction scope cannot be derived from a finding
  that cites no path, and entering `correcting` would strand the review
  with no exit.
- A `correcting` review always carries evidence; an empty chain in
  `correcting` status fails verification instead of being rebuilt.

## Enforcement

- `tests/domain/review.test.ts` pins the correction guards (capturing
  and approved reviews cannot start a round, a second round rejects,
  wrong-status / out-of-range / non-blocker / double addressing rejects),
  the validation failures (unaddressed blocker, pathless blocker,
  change outside the cited scope, cited file unchanged, malformed
  recaptured manifest), the successful re-verdict over the recaptured
  manifest, post-correction tamper detection, and the
  addressed-field pair rule in both parsers.
- `tests/mcp/server.test.ts` pins the stdio flow: seal to
  `changes_requested`, start the correction, address the blocker, edit
  only the cited file, validate to `approved` with the updated frozen
  hash, and burn on acknowledgement; plus the negative flow where
  editing an uncited file instead fails validation as outside the scope.
