# ADR 0018 - Typed review consent: the decision names the exact candidate

Supersedes the boolean consent of ADR 0013 (its `consent: true` bullets are
amended by this record).

## Context

`review_start` on a medium or high risk candidate used to require
`consent: true` - a bare boolean. A boolean is a decision with no subject: a
host (or an agent relaying on the human's behalf) can send it without ever
putting the consent envelope in front of the human, and nothing ties the
"yes" to the bytes that were assessed. It also cannot go stale: the same
`true` grants consent after the diff has changed a dozen times.

The reference contract (gentle-ai / gentle-pi, `docs/review-integration.md`,
the `gentle-ai.review-integration.consent/v2` and `/v3` envelopes) already
models consent as a typed, target-bound choice: the envelope carries what is
being approved, the choices and their effects, and an exact invocation per
choice, so a host can relay it losslessly and return only what the human
selected.

## Decision

- Consent is an object that names the candidate: `consent: { diffSha256 }`,
  where `diffSha256` is the exact fingerprint `review_assess` (or the
  refusal itself) reported for the current diff.
- `src/domain/consent.ts` owns the pure rules. `consentRequest(assessment,
  diffSha256)` builds the typed envelope for a medium/high candidate
  (`required: true`, `tier`, `reasons`, `requiredLenses`, `diffSha256`,
  `offPath: "leave this candidate unreviewed"`) and returns `undefined` for a
  passive one. `checkConsent` answers `ok`, `stale` (a hash that is not the
  current one) or `missing` (anything else: a boolean, `null`, a string, an
  array, an object without a hash).
- The refusal is a `ConsentRequiredError` carrying the envelope. `review_start`
  returns it as `structuredContent: { ok: false, error, consent }`: over MCP
  there is no blocking prompt, so the typed envelope is the only artifact the
  host can put in front of the human. The machine-readable envelope is in
  `structuredContent`, not folded into the error text.
- The input schema only accepts the object with a 64-hex `diffSha256`; a bare
  boolean is rejected by the schema before the domain ever sees it.

## What this does NOT do

- It does not bind a maintainer or attest who consented: the hash proves the
  decision was made about these bytes, not who made it.
- It does not prompt the human: the host still has to relay the envelope and
  return the answer. The server only makes the envelope complete and exact.
- It does not freeze the candidate: consent is checked at start against the
  captured diff, and seal re-checks staleness as before.

## Consequences

- Stale consent is impossible by construction: a hash that no longer matches
  is refused as `stale` with the current envelope attached, so the host can
  re-assess and ask again instead of silently starting an unconsented review.
- A host that ignores the envelope and sends a boolean simply cannot start a
  medium/high review any more - the failure is loud and typed.

## Enforcement

- `tests/domain/consent.test.ts` pins the envelope shape per tier, the
  `checkConsent` matrix (passive with garbage, exact, stale, boolean,
  undefined, null, string, array, object without a hash) and both error
  messages.
- `tests/mcp/server.test.ts` drives the refusal over stdio: the envelope in
  `structuredContent` (tier, reasons, lenses, 64-hex hash, off path), the
  boolean rejection, the stale mismatch naming the current hash, and a start
  with the exact assessed hash - with no review created by any refusal.
