# 0032 - Relay one lens execution through the host agent and admit its submitted result

## Context

Feature 0048 shipped `review_execute`: the server runs one planned lens
in-process through the `ExecuteLens` port, with the command adapter spawning
a configured executable (`GENTLE_MCP_LENS_EXECUTOR`). That proves the port and
the admission path, but it only works where the server process can spawn the
lens tool itself.

gentle-ai's second adapter shape is a relay: the host agent runs the lens
between two MCP calls, using its own subagent mechanism — the one mechanism
only the host can invoke — and submits the result back. The server cannot
spawn a host subagent, and it should not pretend to. What it can do is hand
the host the exact prompt a lens would receive, then admit what comes back
through precisely the same validation, candidate-hash re-check and locked
admission the command path uses, so the transport differs but the admission
semantics do not.

## Decision

- **One lens, relayed through the host agent in two stateless MCP calls.**
  `review_relay_request` composes the prompt for one planned lens over the
  frozen candidate and returns `{ reviewId, lens, expectedRevision, prompt }`;
  the host runs that prompt with its own subagent mechanism and submits the
  JSON result with `review_relay_submit`, which returns the updated review
  like `review_execute`. Neither call spawns anything in the server process.
- **Prompt composition moves to the domain.** `composeLensPrompt` and
  `LENS_INSTRUCTIONS` move from `src/adapters/command-executor.ts` into
  `src/domain/review-execution.ts` as pure string building over a structural
  request shape, so the domain stays importable without the port. The command
  adapter imports the composer from the domain; its output is byte-identical,
  and the existing adapter tests pinning prompt content pass unchanged. The
  prompt budget (`MAX_PROMPT_BYTES`, 4 MiB) stays in the adapter for its
  pre-spawn check, and the relay request enforces the same budget before
  returning a prompt (`context_budget_exceeded`).
- **The relay request stores nothing.** `ReviewService#relayRequest` runs the
  same pre-execution checks as `executeLens` — revision CAS, `capturing`
  status, lens in the frozen plan (`lens_not_planned`), and a recapture whose
  `diffSha256` must still match the frozen candidate (`candidate_moved`) —
  then composes the prompt from the fresh capture and returns it. It bumps no
  revision and records no evidence.
- **In-flight persistence is deliberately absent.** There is no persisted
  relay transaction between the two calls. Revision CAS plus the
  candidate-hash re-check at submit time make a stale or foreign submission
  refuse instead of admitting against the wrong bytes, at the cost of
  re-requesting after any concurrent mutation: if anything moved the
  candidate or the revision between request and submit, the submit refuses
  (`candidate_moved` or a revision conflict) and stores nothing, and the host
  simply requests again. Statelessness is the mechanism, not an oversight.
- **One shared admission tail.** `relaySubmit` builds the candidate result
  `{ attestedBy, findings }` from the submitted identity and findings and
  runs it through the same post-execution tail `executeLens` uses, extracted
  into one internal helper in `src/server/review.ts`: whole-result validation
  first (`validateExecutedResult`; empty findings are `malformed_result`),
  then recapture and candidate-hash comparison (`candidate_moved`), then
  locked admission re-asserting the revision, the `capturing` status and the
  frozen plan, admitting every finding through `captureFinding` with the
  injected clock and the submitted `attestedBy`, in one save. Refusal order
  and atomicity are identical on both paths; a refused submit stores nothing.
- **The command adapter remains the in-process mechanism.** Nothing about
  `review_execute` changes observably: the shared tail is a refactor of its
  post-execution half, and its pre-execution checks are unchanged. A host
  that can configure an executor keeps using it; a host that can only run its
  own subagents relays instead. Both transports end in the same admission.

## Scope, honestly

This relays one lens at a time, through two calls the host must make in
sequence; it does not schedule subagents, track in-flight work, or bind the
submitted result to the requesting session beyond the revision and the
candidate hash. Four-lens orchestration, provider-issued contexts and host
adapters that invoke the subagent themselves remain out of scope. The
`attestedBy` on a relayed result is still the identity the submitter claims —
the server validates its shape and bounds it, exactly as it does for the
command path, and no stronger claim is made.

## Consequences

- A lens can now run anywhere the host agent can run a subagent, without the
  server spawning a configured executable, and what it reports passes the
  same admission path as a command-executed finding: whole-result validation,
  candidate-hash re-check, artifact digest, lens plan, frozen path and line,
  evidence chain.
- The relay is stateless: a crash, restart or concurrent mutation between
  request and submit loses only the in-flight prompt, never stored state,
  and the recovery is to re-request. The price is that any concurrent
  mutation anywhere in the candidate forces a re-request, even when the
  mutation is unrelated to the lens.
- Prompt composition now lives in the domain beside the result validator, so
  the command and relay transports cannot drift apart in what a lens is
  asked to produce.
- A result that cites a path outside the frozen manifest still fails
  admission (`out_of_scope`) and, because admission is all-or-nothing,
  stores nothing — on either transport.

## Alternatives rejected

- **Persisted in-flight transactions.** Storing the request between calls
  would let a submit resume after drift with server-side context, but it
  costs a schema field for in-flight state plus verifier-parity corpus churn
  for every stored shape that touches evidence, and it buys nothing the
  revision CAS and hash re-check do not already guarantee: a submit against
  moved bytes must refuse either way. Re-requesting is cheaper than
  persisting.
- **MCP sampling.** Asking the host to run the lens through the sampling
  capability would keep the exchange in one call, but host support for
  sampling is not guaranteed; a relay that only works on hosts advertising
  it would silently narrow the feature. Two plain tool calls work everywhere
  `review_execute` does.
- **Per-finding capture as the relay.** Having the host call
  `review_capture` once per finding is the status quo this feature replaces:
  it bypasses whole-result validation, so a malformed tail would leave a
  valid head stored, and there is no candidate-hash re-check at admission.
  The relay submit exists precisely to keep the whole-result, all-or-nothing
  semantics of `review_execute`.
