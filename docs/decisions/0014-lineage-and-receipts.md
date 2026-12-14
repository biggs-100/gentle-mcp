# 0014 - Link superseded reviews by lineage and issue deterministic receipts on acknowledgement

## Context

The lite review (ADR 0005), the frozen manifest (ADR 0009) and the
evidence chain (ADR 0010) make one review auditable: which bytes it
described, how its stored fields came to be, and that an approved
verdict was burned on acknowledgement. What they do not answer is the
question a delivery gate actually asks: *is this exact change
approved?* A `changes_requested` review followed by a fixed replacement
looked like two unrelated reviews, and an approved acknowledgement left
no compact, reproducible artefact naming the diff it approved. gentle-ai
keeps a lineage across a correction chain and issues a receipt per
approval for exactly this reason.

## Decision

- A review gains two optional bookkeeping fields: `supersedes` (the id
  of the review it replaces) and `lineageId` (the id shared by a whole
  supersession chain). `review_start` accepts `supersedes`:
  - an unknown id fails with `superseded review not found: <id>`;
  - a superseded review that was acknowledged fails with
    `cannot supersede an acknowledged review: <id>` (acknowledgement is
    terminal);
  - the replacement stores `supersedes = id` and
    `lineageId = superseded.lineageId ?? superseded.id`, so a chain of
    replacements keeps one lineage id;
  - a review started without `supersedes` stores no `lineageId`: it is a
    root, and its receipt names its own id as lineage when queried.
- Acknowledging an approved review (already the only acknowledgeable
  verdict, ADR 0010) attaches a `receipt`:
  `{ id, verdict, acknowledgedAt, diffSha256, lineageId }`. `receipt.id`
  is deterministic - sha256 over
  `` `${review.id}\n${review.diffSha256}\n${verdict}\n${acknowledgedAt}` ``
  (exported as `receiptIdFor` for tests) - so the same review, verdict
  and instant always recompute to the same id, and any field change
  yields a different one.
- `review_coverage { projectPath?, baseRef? }` answers the gate
  question read-only: it captures the current diff (like
  `review_assess`) and looks for an acknowledged, approved review whose
  `diffSha256` equals the captured one and whose frozen manifest is
  equivalent (the canonical comparison `frozenManifestMoved` already
  uses). It returns
  `{ covered, reviewId?, receiptId?, lineageId?, diffSha256 }` for the
  newest match, and writes nothing.
- `lineageId`, `supersedes` and `receipt` are structurally validated by
  both shape parsers (non-empty strings, receipt id and diff as hex
  digests, a known verdict, and a receipt only on an acknowledged
  review) but they are **not** part of the evidence chain.

## Alternatives

- Persisting a separate receipts table: rejected - it duplicates state
  that already lives on the review, and two stores can disagree. Deriving
  the receipt id from the review's own fields keeps one source of truth.
- Enforcing coverage through host hooks: rejected as host-dependent and
  out of scope for an MCP server - the server can expose the answer, but
  only the host decides when to ask, and each host spells hooks
  differently.

## Consequences

- Lineage is metadata, not authority: it is not hashed into the
  evidence chain, so a hand edit to `supersedes`/`lineageId` is not
  tamper-evident the way the acknowledged event is. The receipt is the
  auditable artefact - its id is reproducible from the review's chained
  fields, so a mismatch between a stored receipt and a recomputed one is
  detectable by comparison, even though the server does not re-verify
  it on load.
- Coverage is exact-diff: it matches the diff fingerprint and the frozen
  manifest, so any edit - even one line - voids it and requires a new
  review. That is intentional: "approved" describes bytes, not intent.
- A superseded chain keeps one lineage id, so querying by lineage shows
  every attempt in order, while each attempt keeps its own evidence chain
  and receipt.
- Reviews persisted before this change have no lineage and no receipt;
  coverage still matches them by diff hash and manifest when their evidence
  chain verifies, but their `receiptId` is absent until acknowledged again -
  which a burned review cannot do. They remain valid under the old rules.
- Coverage never trusts an empty evidence chain: a review with no `started`
  event is not genuine (every review seeds one), so it cannot cover a diff
  even when its stored status, verdict and receipt look plausible.

## Enforcement

- `tests/domain/review.test.ts` pins lineage resolution (root, nested
  inheritance, unknown id, acknowledged rejection), the deterministic
  receipt id and its sensitivity to acknowledgedAt/verdict/diff, the
  receipt attached on acknowledgement with the correct lineage, and both
  shape parsers accepting and rejecting lineage, supersedes and receipt
  fields.
- `tests/mcp/server.test.ts` pins the stdio flow: a blocker review seals
  `changes_requested`, a replacement started with `supersedes` shares the
  lineage id, acknowledging the approved replacement exposes
  `receiptId` in summaries, `review_coverage` reports `covered: true`
  with that receipt on the unchanged diff and `covered: false` after an
  edit.
- `tests/setup/cli.test.ts` pins `verifyEntrypoint` requiring
  `review_coverage` in the served tool surface.
