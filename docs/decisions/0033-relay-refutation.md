# 0033 - Relay one blocker refutation through the host agent and admit its submitted result

## Context

Feature 0049 shipped `review_relay_request` / `review_relay_submit`
(ADR 0032): one lens execution can be relayed through the host agent, which
runs the prompt with its own subagent mechanism between two MCP calls, and
the submitted result is admitted through the same validation,
candidate-hash re-check and locked admission the command path uses.
Refutation, by contrast, still only had the direct form: `review_refute`,
where the calling agent itself supplies findingIndex, `by`, `reason` and an
optional frozen citation, and the domain `refuteFinding` enforces
blocker-only, not-already-refuted, refuter independence and frozen-citation
validity. A host that keeps its refuter as a separate subagent had no relay
form: it would have to hand the refuter the evidence itself and then submit
with the calling agent's hands, outside the prompt the server composes.

This feature relays refutation the same way lenses were relayed: the host
runs a refuter subagent between two MCP calls; the server admits only
through the existing domain rules.

## Decision

- **One blocker refutation, relayed through the host agent in two
  stateless MCP calls.** `review_relay_refute_request` composes the
  refutation prompt for one blocker finding and returns
  `{ reviewId, findingIndex, expectedRevision, prompt }`; the host runs
  that prompt with its own subagent mechanism and submits the result with
  `review_relay_refute_submit` (`{ findingIndex, expectedRevision, by,
  reason, path?, line? }`), which returns the updated review with its
  revision, in the same envelope as `review_refute`. Neither call spawns
  anything in the server process.
- **The refutation prompt is composed in the domain.**
  `composeRefutationPrompt` in `src/domain/review-execution.ts` builds the
  prompt deterministically from the frozen candidate and the finding: that
  this is a refutation of one blocker finding, the finding block (lens,
  severity, path and line when present, message, and the capturer's
  `attestedBy`), an explicit instruction that the refuter's identity must
  not be the capturer, the frozen manifest, the patch, and the exact output
  contract — one JSON object
  `{"by":"<refuter identity>","reason":"...","path":"optional relative frozen path","line":1}`,
  or exactly `{"upheld":true}` if the blocker holds. The manifest formatting
  is one shared helper both composers use, so the lens and refutation
  prompts cannot drift apart in how they present the frozen candidate.
- **The prompt budget moves to the domain.** `MAX_PROMPT_BYTES` (4 MiB)
  moves from `src/adapters/command-executor.ts` into
  `src/domain/review-execution.ts`, beside the composers; the adapter
  imports and re-exports it so existing imports keep working. The relay
  request enforces the same budget (`context_budget_exceeded`) before
  returning a prompt, exactly like the lens relay.
- **The relay request stores nothing.** `ReviewService#relayRefuteRequest`
  asserts the revision, requires `capturing` status, pre-checks the target
  with the domain `refuteFinding` refusals mirrored (index in range,
  severity `blocker`, not already refuted) so a prompt is never composed
  for nonsense, recaptures the diff and compares `diffSha256`
  (`candidate_moved`), then composes the prompt from the fresh capture. It
  bumps no revision and records no evidence.
- **One shared refutation admission.** `relayRefuteSubmit` recaptures and
  compares the candidate hash first (`candidate_moved`), then admits through
  the existing refute path: the locked block the direct `refute` service
  method uses is extracted into one internal helper, so revision CAS,
  domain `refuteFinding`, one clock and one save happen exactly once on
  both paths, with `review_refute` observable behaviour unchanged. Zod only
  shapes the tool input types; the domain remains the authority on bounds,
  independence and citation. A submission whose `by` equals the capturer's
  `attestedBy` therefore refuses through the domain independence rule and
  stores nothing — there is no second check in the service.
- **"Upheld" is never submitted.** The submit tool schema requires
  `by`/`reason`; there is no uphold recording and no domain state for one.
  If the host subagent answers `{"upheld":true}`, the host simply does not
  submit, and the absence of a submission is the uphold signal.

## Scope, honestly

This relays one blocker refutation at a time, through two calls the host
must make in sequence; it does not schedule subagents, track in-flight
work, or bind the submission to the requesting session beyond the revision
and the candidate hash. The server-checkable evidence is the refuter
identity (enforced ≠ capturer by the domain independence rule) plus the
optional frozen citation (path/line validated against the frozen
manifest). The reasoning itself is attested, not reproduced server-side:
the server stores `by`, `reason`, the citation and the refutation digest,
never the refuter's argument, so a relayed refutation carries exactly the
evidence a direct `review_refute` carries — no stronger claim is made.

The step explicitly deferred: gentle-ai materializes a probe tree from the
frozen candidate and replays one command there. This repo's frozen
candidate stores hashes, not bytes, so materialization is its own later
feature; until then a relayed refuter reasons over the prompt's patch and
manifest, and admits only what the domain checks above.

## Consequences

- A blocker refutation can now run anywhere the host agent can run a
  subagent, without the server spawning anything, and what it submits
  passes the same domain rules as a direct refutation: blocker-only, once,
  refuter ≠ capturer, frozen citation, evidence chain, refutation digest.
- The relay is stateless: a crash, restart or concurrent mutation between
  request and submit loses only the in-flight prompt, and the submit
  refuses (`candidate_moved` or a revision conflict) storing nothing; the
  recovery is to re-request.
- Prompt composition now covers both relayed transports in the domain, so
  what a lens and what a refuter are asked to produce cannot drift apart.

## Alternatives rejected

- **Persisted refutation transactions.** Storing the request between calls
  would buy nothing the revision CAS and the candidate-hash re-check do
  not already guarantee, at the cost of schema state for in-flight work,
  for the same reason ADR 0032 rejected persisted lens transactions.
  Re-requesting is cheaper than persisting.
- **Self-refutation by the capturer through relay.** Mirroring the domain
  independence rule into a relay-specific allowance would reopen exactly
  what ADR 0022 closed: the identity that captured a finding cannot refute
  it, on either transport. The relay changes who runs the prompt, not who
  may refute.
- **Recording "upheld" verdicts.** There is no domain state for an upheld
  blocker, and the verdict machinery already reads an unrefuted blocker as
  `changes_requested`. Recording upholds would add evidence shapes no
  consumer reads; absence of a submission is the uphold signal.
