---
name: review
description: Use before marking work done or committing, or when asked to review my diff or check this change. Start a gentle-mcp lite review first to fingerprint the diff, capture findings per required lens in separate passes, seal for a deterministic verdict, and acknowledge the outcome before closing the work.
---

# Review

A lite review checks the working-tree diff through the lenses its risk tier
requires — risk, readability, reliability, resilience — and ends in a
deterministic verdict: `changes_requested` when any unrefuted blocker was
captured, otherwise `approved`.
The server enforces the state machine; the findings are yours.

## Procedure

1. Start the review FIRST, before you fix anything:
   `review_start` (pass `taskId` when the diff belongs to a task, and
   `baseRef` when the base is not `HEAD`). Starting freezes a snapshot:
   the diff fingerprint (`diffSha256`), the changed-file list, and a
   per-file manifest (`frozenFiles` with sha256, size and line count).
   Fixing code before starting means the review describes a diff that no
   longer exists. The start also assesses the candidate's risk:
   `review_assess` previews it without writing anything (tier, reasons,
   required lenses). A passive candidate (documents only) starts freely;
   a medium or high one refuses until you pass
   `consent: { diffSha256 }` naming the exact candidate hash from
   `review_assess` (or from the refusal's `structuredContent.consent`),
   which accepts the tier and its lens plan for this review. A bare
   boolean is not accepted. The refusal names the tier and the reasons
   and creates no review.
2. Capture findings with `review_capture` in one separate pass per
   required lens (the frozen plan: none for passive, one focus lens for
   medium - `reliability` by default, or the lens named by `focus` - all
   four for high; an agent may instead select 1-4 lenses at start with
   `lenses` + `lensesReason` on a medium or high candidate, or escalate any
   candidate to high by citing `escalateItem` (1 data/irreversible,
   2 security, 3 contracts, 4 concurrency, 5 delivery/environment,
   6 no test catches it) together with `escalateReason` — applied before
   lens selection and consent and frozen into the started review), in canonical
   order risk, readability, reliability, resilience. Capturing a lens
   outside the frozen plan is refused.
   Work each lens on its own before moving on; when the host supports
   subagents or isolated sessions, run each lens in its own isolated
   session and pass that session's identity as `attestedBy`. Consult
   `references/lenses.md` for the short checklist per lens. Cite the
   frozen snapshot: a finding `path` must be one of the frozen files and
   `line` must exist in it — the server rejects citations outside the
   snapshot. Record a finding for every required pass even when the lens
   is clean (severity `suggestion` with a short "no issue found" message is
   fine): sealing requires at least one captured finding per required lens.
3. Seal with `review_seal` only when every required lens is captured.
   Sealing re-checks the diff fingerprint and computes the verdict.
4. Acknowledge with `review_ack` (pass `by` when you can name the reviewer).
   Acknowledging records the outcome; it does not fix code and does not
   transition any linked task.

`review_status` derives the next transition and the current revision from
state (execute the named operation, collect the named lens inputs, or stop
with a reason). Every mutation must pass that binding revision as
`expectedRevision` (required, ADR 0026): derive it via `review_status`,
pass it on the mutation, and re-derive after each step — each mutation
increments the revision by exactly 1, and a missing or stale value is
refused storing nothing.

Every transition appends to a hash-linked evidence chain on the review
(`started`, one `finding_captured` per finding interleaved with one
`finding_refuted` per refuted blocker, `sealed`, then the optional
correction round — `correction_started`, one `finding_addressed` per
addressed blocker, `correction_validated` — and finally `acknowledged`),
so the stored findings, verdict and acknowledgement
cannot be edited afterwards without breaking verification at the next
transition. Summaries surface `evidenceCount`, `evidenceTipHash` and
`burned`. Acknowledgement burns the review's authority and is terminal,
and it only works on an `approved` verdict — a `changes_requested`
review rejects `review_ack`. For a `changes_requested` review, use its
one bounded correction round when every blocker cites a frozen path:
`review_correction_start` moves it to `correcting`, you fix the
blockers, mark each one addressed with
`review_finding_addressed {findingIndex, by}` naming who fixed it, and
`review_correction_validate` recaptures the diff and checks it against
the frozen manifest — only files cited by blocker findings may change,
and every cited file must have changed. Validation recomputes the
verdict over the new manifest (approved once every blocker is
addressed), after which `review_ack` burns the review as usual. If a
blocker cites no path or the fix outgrows the blocker-cited files, fix
the code and start a new review instead.

While the review is still capturing, a blocker finding can be refuted with
`review_refute {findingIndex, by, reason, path?, line?}`: `by` names who
refutes it, `reason` says why the finding does not hold, and `path`/`line`
cite the frozen snapshot when a specific location is claimed (the server
rejects citations outside the snapshot; pathless refutation is allowed for
lens-level findings). Refuted blockers are excluded from the verdict, so a
review whose every blocker was refuted seals `approved`. The refuter should
be a different session than the finding's author — like `attestedBy`, the
`by` is an attestation with the same residual trust gap, so the value is in
an independent session actually checking the claim. Refutation is only
possible before sealing; after the seal, the correction round is the path.

## Lineage and approved coverage

When a review ends `changes_requested` and you fix the code, start the
replacement with `review_start {supersedes: <old reviewId>}`: the new
review inherits the chain's `lineageId`, so every attempt stays one
lineage in `review_list`. An acknowledged review cannot be superseded -
it is terminal. Superseding declares a recovery disposition: pass
`disposition` (`scope_changed`, `invalidated` or `escalated`), why
(`dispositionReason`) and who declares it (`actor`) — plus
`maintainerAuthorization` for `escalated` — and the declaration is frozen
into the successor's evidence; a `scope_changed` successor of a predecessor
that already spent its correction round inherits that spent attempt and
cannot correct again.

Acknowledging an approved review attaches a `receipt` (`id`, `verdict`,
`acknowledgedAt`, `diffSha256`, `lineageId`); summaries expose its
`receiptId`. Before closing the work, `review_coverage` reports whether
the current diff is already covered by an acknowledged approved review
(`{covered, reviewId?, receiptId?, lineageId?, diffSha256}`). Coverage
is exact-diff: any edit after the approval makes it `covered: false`
and needs a new review.

## Rules

- If `review_seal` says the review is stale, the diff moved since capture:
  start a NEW review and capture fresh findings. Never edit findings on a
  sealed review — findings are append-only while capturing and frozen once
  sealed.
- A missing-lens seal failure names the lenses still needed; capture those
  passes and seal again.
- `changes_requested` means at least one blocker: if every blocker cites
  a frozen path, use the one correction round (`review_correction_start`,
  fix, address each blocker, then `review_correction_validate`), after
  which `review_ack` can burn the approved review; if a blocker cites no
  path or the fix outgrows the blocker-cited files, fix the code and
  start a new review. A `changes_requested` verdict cannot be
  acknowledged — only an `approved` review burns on ack.
- Link the review to its task with `taskId` at `review_start` when there is
  one, so `review_list` filtered by task tells the whole story.
