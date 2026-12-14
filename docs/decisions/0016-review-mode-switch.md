# 0016 - Review mode switch: a user-owned on/off with global and clone scopes

## Context

Receipt-driven review is on by default in gentle-ai, and upstream keeps a
user-owned mode switch (`rdd_mode.go`): the human can stand review down
entirely, explicitly, and the tool then reports the delivery gate as
`disabled/unmanaged` instead of blocking. Two upstream lessons shape this
record. First, reversing a disable is reserved to the operator: an
agent-callable enable could undo a standing opt-out unbidden, so the write
surface is the CLI in both hosts. Second, declining one candidate's consent
envelope is scope-limited and temporary; it is not the switch, and must
never be read as one.

gentle-mcp had the consent envelope (ADR 0013) and the delivery gate
(ADR 0015), but no standing opt-out: a user who did not want receipt-driven
review at all had no honest way to say so.

## Decision

- Two user-owned, uncommitted stores hold one preference each:
  - **global** — `review-mode.json` (`{"schemaVersion":1,"mode":"on"|"off"}`)
    under `<GENTLE_MCP_HOME ?? home>/.gentle-mcp`, written atomically
    (temp file + rename in the same directory) by
    `JsonReviewModeStore`.
  - **clone** — the additive `reviewMode` field on per-project state
    (`.gentle-mcp/state.json`), written inside the state lock.
  `GENTLE_MCP_HOME` overrides the home root for the global store (tests and
  sandboxes point it at a temp home).
- **Any off wins.** Clone `off` beats everything; otherwise global `off`
  wins; otherwise the mode is on — decided by clone, then global, then by
  default when neither scope is set. On-by-default: an unset world reviews
  exactly as before this switch existed.
- **Failures fail closed.** Coercion (`coerceReviewModePreference`) maps
  anything unrecognized to `off`; an existing-but-corrupt global file loads
  as `off`; an invalid stored clone value parses as `off` and never throws.
  A broken store can only ever turn review *off*, never silently back on.
- **Off blocks new starts only.** `review_start` checks the mode first,
  before capturing the diff, and refuses with a `disabled` error naming
  `gentle-mcp review-mode enable` as the operator reversal; it writes
  nothing. In-flight operations (capture, seal, correction, ack) and
  `review_assess` are unchanged: a review already under way finishes.
- **Coverage and the gate go unmanaged.** `review_coverage` answers
  `{covered:false, disabled:true}` when off, and `gentle-mcp gate` prints a
  `disabled/unmanaged` line and exits `0` before the covered check. Off
  never reads as "not covered": exit `1` stays reserved for a real
  missing approval while the mode is on.
- **Writes are CLI-only.** `gentle-mcp review-mode status|enable|disable
  [--scope global|clone]` (default scope clone) is the only write surface.
  The MCP `review_mode` tool is read-only status, following
  `review_coverage`'s shape; its description states writes are CLI-only.
- **Decline is not the switch.** Refusing one candidate's consent envelope
  (ADR 0013) leaves the mode untouched; only the CLI writes change it, and
  consent is still asked for medium/high candidates while the mode is on.

## Alternatives

- An MCP write tool for enable/disable: rejected. The whole point of a
  standing opt-out is that the human's decision sticks; an enable an agent
  can call unbidden un-does it. This mirrors upstream reserving reversal
  of a disable to the operator.
- A single global-only switch: rejected. Different clones legitimately
  want different answers (a scratch repo versus the delivery repo), and
  the clone store already lives in per-project state with its lock.
- Treating a corrupt store as unset (on by default): rejected. Fail-open
  would resurrect review exactly when the user's recorded decision is
  unreadable; fail-closed is the safe direction for a switch whose `off`
  is the explicit, human-owned answer.
- Blocking in-flight reviews when the mode turns off: rejected. A review
  a human started is a commitment; stranding it mid-capture helps no one.
  Off is a gate on new starts, not a kill switch for running ones.

## Consequences

- `gentle-mcp gate` can exit `0` without any approved receipt — but only
  ever by printing `disabled/unmanaged`, so the exit code never silently
  means "approved". Delivery authority stays human-owned; the mode only
  decides whether the gate is managing at all.
- Setup verification (`verifyEntrypoint`) now requires `review_mode` in
  `tools/list`, beside the other review tools.
- The clone preference rides existing state writes: every `with*` helper
  preserves it, and only `withReviewMode` changes or removes it.

## Enforcement

- `tests/domain/review-mode.test.ts` pins the resolver matrix (any-off-wins,
  on by default, source labelling) and fail-closed coercion.
- `tests/domain/project-state.test.ts` pins the `reviewMode` roundtrip,
  absent-means-omitted, and invalid-means-`off` without throwing.
- `tests/mcp/server.test.ts` pins `review_mode` in `tools/list` as
  read-only, the default-on status, clone-off reporting with
  `review_start` rejecting as `disabled`, `review_coverage` answering
  `disabled:true`, and a deps-injected global store whose corrupt file
  fails closed.
- `tests/setup/cli.test.ts` pins `review-mode status|enable|disable` for
  both scopes (human and `--json`), `GENTLE_MCP_HOME` pointing the
  subprocess at a temp home, the gate exiting `0` with
  `disabled/unmanaged` when clone mode is off, and usage errors for a
  missing/invalid action or scope.
