# 0009 - Freeze the review candidate with a snapshot manifest

## Context

The lite review (ADR 0005) fingerprint only the aggregate diff hash.
Findings were free-floating text: nothing tied a finding to the bytes
it claims to describe, and the reviewer could cite paths or lines that
never existed in the reviewed diff.

## Decision

- `review_start` freezes a per-file manifest (`frozenFiles`): for every
  changed file, its path, sha256 of current bytes, size and line count
  (deleted or escaping paths record as `deleted` with the empty hash).
  The manifest lives in project state next to `diffSha256` and is
  re-verified at seal time alongside the diff hash.
- Findings may cite `path`/`line`; when a manifest exists the server
  rejects citations outside it (unknown path, deleted file, or line
  beyond the frozen line count). Findings without a path stay allowed
  (lens-level observations).
- Findings carry optional `attestedBy`: the identity of the isolated
  lens session that produced them. The review skill instructs hosts to
  run each lens in its own session/subagent and attest it. The server
  records the claim; it cannot verify the host actually isolated the
  contexts — that residual trust gap is documented, not hidden.

## Alternatives

- Storing full frozen file bytes in state: rejected for now — the
  manifest (hash + size + line count) is enough to validate citations
  and detect movement without duplicating the working tree into
  `.gentle-mcp/`. A later slice can snapshot bytes when a correction
  round needs to diff against frozen content.
- Requiring `attestedBy` on every finding: rejected — single-agent
  hosts have no subagent identity to report, and an unenforceable
  requirement would just invite placeholder strings.

## Consequences

- Sealing against a moved diff still fails stale, now also when only
  the manifest moved.
- Reviews started before this change have an empty manifest: they still
  seal on the diff hash alone, but path citations reject until replaced
  by a frozen review (an empty manifest is not frozen proof).
- An unreadable changed file is never frozen as deleted: the capture
  fails with a clear error (git may report the read failure first, when
  it inspects the file before the manifest is built), and a changed file
  above the diff cap fails instead of blocking the server on a whole-file
  read.

## Enforcement

- `tests/domain/review.test.ts` pins citation validation against the
  manifest and attestation validation.
- `tests/mcp/server.test.ts` pins the stdio flow: frozen manifest in
  summaries, out-of-snapshot citation rejected, attested findings
  recorded.
