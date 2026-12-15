# 0022 - Bind captured findings to frozen artifact subjects, re-verified at admission

## Context

A captured finding here was only as bound to its review as the stored fields
claimed: `captureFinding` checked the citation against the frozen manifest
and the lens against the frozen plan, but nothing tied the finding payload
itself to the frozen candidate, and the refuter could be the very identity
that captured the finding. gentle-ai separates these concerns. Its facade
contract makes the host a relay of opaque bytes while the provider owns
admission: `AdmitArtifact` validates the result's subject, shape and
candidate scope in one provider-owned decision and refuses with typed
decisions (`binding_mismatch`, `incomplete`, `out_of_scope`); a rejected
admission consumes nothing, so the lens can be re-run on the same lineage.
The refuter is likewise a separate role from the capturing lens.

References (gentle-ai, read-only): `internal/reviewtransaction/artifact_admission.go`
(`AdmitArtifact`, `Validate`, the admission decision values, and the rule
that a rejected admission does not consume the lens slot) and the review
facade contract under `internal/cli/review_facade.go`, where the host
relays opaque payloads and the provider admits.

## Decision

- In this transport the MCP server is the provider, so admission is
  server-owned here too: the caller relays the finding payload, and the
  server computes the canonical digests at admission. Each lens and role
  (`capture` / `refute`) has a frozen artifact subject - sha256 over
  `{reviewId, diffSha256, manifest, lens, role}` in fixed key order, where
  `manifest` is the existing canonical frozen-manifest string
  (`canonicalFrozenManifest`) in frozen order. The summary exposes the
  subjects per plan lens as `artifactSubjects`.
- A finding carries `artifactDigest` (sha256 over its lens capture subject
  plus severity, path/line, the validated/trimmed message and attestedBy)
  and a refutation carries `refutationDigest` (sha256 over the finding's
  lens refute subject plus the index, the trimmed `by`/`reason` and the
  citation). Both digests are also carried on their evidence events, at the
  END of the canonical field sequence and present-only, so historical
  evidence hashes are unchanged when they are absent.
- Refusals are typed as `ArtifactAdmissionError` with codes mirroring
  gentle-ai's admission decisions: `binding_mismatch` (a caller-supplied
  digest differs from the recomputed one, or the refuter is the capturing
  identity), `incomplete` (invalid finding shape) and `out_of_scope` (path
  not frozen, deleted, line past the frozen file, or lens outside the frozen
  plan). The familiar messages are kept verbatim. A rejected capture or
  refutation consumes nothing: admission is checked before any state is
  applied, so re-capturing on the same review stays possible.
- Refuter independence is enforced at admission, not by convention: when a
  finding's `attestedBy` and the refutation's `by` are the same identity
  after trimming, the refutation refuses with `binding_mismatch`.
- `verifyReviewEvidence` re-verifies the binding: a digest must be present
  on the finding and its event together or on neither, and when present it
  must recompute from the frozen subject and equal the event's. Uniform
  absence is the legacy rule: chains persisted before this binding carry no
  digests, and they must still replay and verify, so absence on both sides
  is accepted while partial presence breaks verification. After a validated
  correction the frozen subject has intentionally moved to the corrected
  diff and manifest, and a manifest-less legacy review (empty `frozenFiles`,
  where the diff hash alone governs) has no manifest to recompute from, so
  verification then binds against the chain-committed event digest instead
  of recomputing against a subject that no longer exists in the stored
  review.

## Not ported

- The raw+canonical payload pair and its dual hashing: payloads here are
  structured values, not opaque bytes, so one canonical digest per artifact
  replaces the pair.
- The downgrade taxonomy (downgraded causal findings and their canonical
  payload reconciliation): findings here are admitted or refused, never
  silently rewritten.
- Provider transports and the Go transaction machinery (CAS, revision
  tokens, bindings, immutable lens slots): only the admission semantics -
  provider-owned subject binding, typed refusals that consume nothing, and
  refuter independence - land in this domain model.

## Consequences

- A finding can no longer drift from the review it was captured against: a
  hand-edited message, digest or refutation breaks verification, and a
  caller-supplied digest that does not bind refuses before anything is
  stored.
- A finding cannot be talked out of existence by its own author: the
  refuter must be a different identity than the capturer.
- Historical reviews keep verifying: the uniform-absence rule means
  pre-binding chains replay exactly as they did, with no migration.
