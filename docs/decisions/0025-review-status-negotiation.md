# 0025 - Derive the next review transition and revision from state (STATUS)

## Context

Callers of the lite review had to re-derive the state machine themselves:
which lenses are still missing, whether sealing is next, whether the
correction round or the acknowledgement is owed, and which revision a
mutation was made against. gentle-ai answers all of that from one place:
its STATUS response carries a single negotiated `next_transition` derived
purely from the frozen state, so no caller ever guesses the route.

References (gentle-ai, read-only):
`internal/cli/review_next_transition.go` — `ReviewNextTransition:35-47`
(the execute/collect/stop form is the sole negotiated routing decision);
`:242` `target_already_acknowledged`; `:325`
`approved_acknowledgement_required`; `:336-340` the correction-context-budget
gate ordered ahead of artifact verification with a release continuation;
`:341-346` `captured_artifacts_unverifiable`; `:1512-1519` the forecast
horizon (terminal for a stop, partial otherwise).

## Decision

- `review_status` (and the pure `nextTransitionFor` / `forecastFor` /
  `reviewStatusFor` in `src/domain/status.ts`) derives the next transition
  from state alone, in the same routing principle: `execute` names one
  complete operation bound to `{reviewId, lineageId, diffSha256, revision}`,
  `collect` names the externally supplied inputs still owed (one capture
  input per missing plan lens), and `stop` carries only a `reasonCode` —
  plus, for the correction-budget stops, a `continuation` naming
  `review_abandon` as the release, mirroring gentle-ai's correction-release
  continuation. Their transaction store, CAS token format and provider
  transports are not ported.
- The review revision is its evidence length (`revisionFor` in
  `src/domain/review.ts`): every domain mutation appends exactly one
  hash-linked event, so the length is a monotonic, tamper-evident revision
  with no stored counter to migrate or forge. Summaries and full review
  payloads surface `revision` beside `evidenceCount`.
- Every mutating review tool accepts an optional `expectedRevision`
  (compare-and-swap): inside the lock, after loading the review and before
  the domain transition, a mismatch throws `revision conflict: expected
  revision … but current revision is …` and stores nothing. This is the
  first negotiation step only — `expectedRevision` stays optional for
  backwards compatibility; requiring it is a later slice, named honestly
  here rather than silently assumed.
- The review-mode switch (ADR 0016) gates fresh starts only: with no
  existing review, mode off derives the `review_mode_disabled` stop naming
  `gentle-mcp review-mode enable`; an in-flight review's derivation is
  unaffected by the switch.
- The forecast is derived from the same state machine, not a simulation:
  the happy-path steps remaining from the current state on the approved
  path, with horizon `terminal` for a stop or when the last step is the
  acknowledgement, else `partial`.

Stop codes (ours; those marked † mirror the upstream name):

| Code | Meaning |
| ---- | ------- |
| `captured_artifacts_unverifiable` † | Evidence chain or stored fields disagree |
| `target_already_acknowledged` † | Review is acknowledged (terminal) |
| `review_abandoned` | Review was abandoned (terminal) |
| `review_invalidated` | Review was invalidated (terminal) |
| `correction_budget_exceeded` | Addressed correction exceeds its frozen budget |
| `correction_context_budget_exceeded` † | Changed cited files exceed the context budget |
| `review_mode_disabled` | Fresh start while review mode is off |
| `empty_candidate_scope` | Fresh candidate changes no files |

## Not ported

- The forecast horizon from provider assembly (upstream derives it beside
  the transaction's capture/correction assembly): ours is a pure derivation
  from the lite state machine.
- Staged workspace overlay selectors, managed-assets stops
  (`managed_assets_outdated`), capture-phase revisions, recovery/repair
  transitions, and transport collect inputs (provider tasks, artifact
  subjects, submission descriptors): the lite model has no transaction
  store or provider transports to bind them to.
- Required-revision enforcement: `expectedRevision` is optional in this
  slice (see above).

## Consequences

- A caller asks `review_status` instead of re-deriving the state machine:
  the answer names the exact next operation or input, the reason, and the
  revision that operation will be checked against.
- A stale caller fails loud at CAS instead of silently building on a
  review that moved underneath it — and stores nothing when it does.
- Broken evidence stops derivation before any routing trusts it, exactly
  as upstream's unverifiable-artifacts gate does.
