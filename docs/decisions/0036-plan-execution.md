# 0036 - Execute the whole frozen lens plan in one call

## Context

Features 0048-0053 shipped the two single-lens transports: `review_execute`
runs ONE planned lens through the `ExecuteLens` port (the command adapter),
and `review_relay_request` / `review_relay_submit` relay one lens in two
stateless calls. Both share one admission tail in `src/server/review.ts`
(`admitExecutedResult`: whole-result validation, recapture and hash compare,
then locked admission through `captureFindingInDomain` with one clock and one
save, re-asserting revision, capturing status and plan membership inside the
lock).

gentle-ai does not execute lenses one at a time from the caller side: it
executes the WHOLE frozen lens plan per transaction. Capture operations
launch concurrently, admission and reduction are serialized and own the
outcome (completion order is not authority), and results are per-lens slots
that can be reoffered individually. This feature brings that semantics here:
`executePlan` on the command route and `relayPlanRequest` on the relay route,
exposed as `review_execute_plan` and `review_relay_plan_request`.

## Decision

- **One call executes the whole frozen plan.** `executePlan`
  (`src/server/review.ts`) runs its pre-checks once: revision CAS
  (`assertRevision`), capturing status, one recapture whose `diffSha256`
  must still match the frozen candidate (`candidate_moved` refuses the whole
  call, executor never called), and the executor-presence check
  (`executor_unavailable`, whole-call, exactly as `executeLens`). The plan
  source is `lensPlanFor(before)` in canonical order; an empty (passive)
  plan succeeds with zero outcomes and the unchanged review, needing no
  executor at all.
- **Captures launch concurrently.** Every planned lens gets its own
  `LensExecutionRequest` (same pre-check capture patch) and all executor
  calls launch together under `Promise.allSettled`, so a per-lens executor
  refusal settles as that lens's slot and is never thrown out of the batch.
  Concurrency is observable behavior, not an accident: the service test
  pins a fake executor whose maximum in-flight count reaches at least 2 on
  a two-lens plan.
- **Admission is serialized in canonical plan order.** After all executions
  settle, lenses admit strictly in plan order through the existing shared
  tail (`admitExecutedResult`), threading the evolving revision: `current`
  starts at `before`, and each successful admission's returned review
  becomes `current` and supplies the next `expectedRevision`. Validation,
  the post-execution hash re-check, locked CAS/plan re-assertion and the
  one-clock/one-save rule per lens are therefore identical to single-lens
  execution. Completion order is not authority: a lens that resolves first
  but sits later in the plan is still stored after its predecessors, which
  the reverse-completion service test pins.
- **Per-lens slots, partial success.** The call returns
  `{ review, lenses }` in plan order: `{ lens, ok: true, findings }` for an
  admitted lens (the count admitted) or `{ lens, ok: false, error }` for a
  refused one (executor refusal, `malformed_result`, `candidate_moved` at
  admission, ...). An admission refusal for one lens never poisons the
  others - later lenses still attempt through their own tail - and stored
  findings exist exactly for the ok lenses. Partial success is a successful
  call; the existing seal rule still requires every planned lens captured,
  so a plan with a refused slot refuses to seal naming the missing lens.
  `review` is the latest admitted review, or the unchanged `before` when
  nothing admitted.
- **The relay batches the request side only.** `relayPlanRequest` runs the
  same once-only pre-checks (revision, capturing, hash compare ->
  `candidate_moved` for the whole call), then composes one prompt per
  planned lens via the domain `composeLensPrompt` over the hash-matched
  capture and budget-checks each against `MAX_PROMPT_BYTES`: entry
  `{ lens, ok: true, prompt }` or `{ lens, ok: false, error }`, so one lens
  over budget never blocks the remaining lenses' prompts. It stores
  nothing, bumps nothing and records no evidence; submission stays per-lens
  via the existing `review_relay_submit`, exactly as gentle-ai captures per
  lens. The MCP tools `review_execute_plan` and
  `review_relay_plan_request` declare output schemas with the per-lens
  outcome/entry unions and state this contract in their descriptions.
- **Single-lens behavior is unchanged.** `executeLens`, `relayRequest` and
  `relaySubmit` keep their exact semantics and validators; the only refactor
  is extracting `assertCapturing` from `assertExecutable` so the plan paths
  share the status check. All pre-existing tests pass unchanged.

## Scope, honestly

Semantics parity with gentle-ai: the whole frozen plan executes per call;
command-route captures launch concurrently; admission is serialized in
canonical plan order with completion order carrying no authority; results
are per-lens slots with independent refusal (one bad lens never poisons the
plan, and sealing still requires all of them).

Residual gaps, named rather than hidden:

- **(a) Provider-bound in-process capture remains host-adapter-layer work.**
  gentle-ai's Claude/Codex runtimes materialize provider contexts natively
  and capture in process; this architecture admits a different seam. Here
  the command adapter spawns an operator-configured executable fed the
  byte-identical composed prompt the relay route produces
  (`composeLensPrompt`), so the command and relay routes execute the same
  bytes - but the capture itself is host-configured subprocess work, not a
  provider-bound in-process capture.
- **(b) Relay plan prompts are composed statelessly per call.** Like ADR
  0032's single-lens relay, there is no persisted in-flight transaction
  behind `review_relay_plan_request`: the batch is composed fresh from the
  hash-matched capture each call, stores nothing, and each lens is still
  submitted individually. The batching is a caller convenience (one prompt
  per lens, host-side parallelizable), not a suspended transaction.
- **(c) Legacy manifests are sourced from the capture on plan paths.**
  Reviews stored before frozen manifests existed carry no manifest of
  their own. The refutation path already sources its plan-time manifest
  from the hash-matched capture (since feature 0052); the plan-execution
  and relay-plan paths do the same here (executor requests and composed
  prompts take `frozenFiles` from the hash-matched capture). The
  single-lens paths are unchanged and still use the stored manifest.

## Consequences

- A caller executes a multi-lens review with one `review_execute_plan`
  call instead of orchestrating per-lens calls and revision threading by
  hand; a slow or failing lens degrades to a per-lens outcome instead of
  aborting the batch, while the seal still refuses an incomplete plan.
- The command route's concurrency is real and tested (max in-flight >= 2),
  and the stored finding order is deterministic plan order regardless of
  executor completion order - the property gentle-ai's serialized
  admission exists to guarantee.
- The relay route gains the same batching on the request side: one call
  returns every planned lens's prompt (or its per-lens refusal), ready for
  host subagents to run in parallel and submit per lens.

## Alternatives rejected

- **Sequential-only execution.** Launching lenses one at a time would
  still be correct - admission order and results would match - but weaker
  and slower, and gentle-ai launches captures concurrently. The
  concurrency is observable behavior (wall-clock and in-flight overlap),
  so sequential execution was rejected rather than approximated.
- **All-or-nothing plan admission.** Refusing the whole batch when one
  lens is malformed or times out would discard good captures to punish a
  bad slot. Per-lens slots are the reference semantics: each lens's result
  is validated and admitted (or refused) independently, and completeness
  is enforced where it belongs - at seal time.
- **Batch relay submit.** Submitting all relayed results in one call
  would couple the per-lens slots into one transaction the reference
  shape does not have: gentle-ai captures per lens, and this relay is
  stateless by design (ADR 0032). `review_relay_plan_request` therefore
  batches only the request side; `review_relay_submit` stays per-lens.
