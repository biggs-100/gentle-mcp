# 0042 - Capture one lens through a provider-bound codex executor

## Context

Feature 0057 (ADR 0039) shipped the provider-bound transport for `claude`
only: the server spawns the host CLI shell-less through the existing
`ExecuteLens` port, feeds it the composed lens prompt on stdin, and admits
the result through the shared tail in `src/server/review.ts`. The opencode
descriptor was deleted in that feature's correction round because its CLI
offers no verified tool-restriction flag. Codex was deferred pending
verification of its invocation shape against the real CLI (ADR 0039
residual (a)).

That verification is now done on this host (feature 0057 probes, re-checked
in feature 0060): **codex-cli 0.144.0** is installed, and `codex exec
--help` verifies every flag the descriptor relies on. The direct user
directive carried from feature 0054 applies unchanged: no lite
adaptations — full gentle-ai-grade semantics where verifiable, residuals
named honestly rather than hidden. This feature adds the `codex`
descriptor alongside `claude`, through the same port and the same closed
refusal set; no new refusal codes, no contract change.

## Decision

- **One shared runner core, two descriptors.**
  `src/adapters/provider-executor.ts` spawns the host CLI shell-less
  (`shell: false`), feeds the composed prompt on stdin after the
  `MAX_PROMPT_BYTES` budget check, enforces the 300 s default timeout
  (`PROVIDER_DEFAULT_TIMEOUT_MS`), the 8 MiB stdout cap
  (`MAX_RESULT_BYTES`), and the settle-on-close discipline (a triggered
  refusal sends SIGTERM, escalates to SIGKILL after 2 s, drops further
  chunks, and is delivered on the child's `close` — never at kill
  initiation). The claude descriptor is observably unchanged.
- **Codex invocation (verified shapes only).** Default binary `codex`
  (the existing `bin` option / `GENTLE_MCP_LENS_PROVIDER_BIN` command-line
  tokenization is unchanged). Argv is exactly:
  `exec --sandbox read-only --ephemeral --skip-git-repo-check -o <lastMessagePath>`
  plus `--model <model>` when a model is configured. There is NO prompt
  positional argument (the prompt travels on stdin) and NO
  `--dangerously-*` flag ever. `--json` is not used: stdout is kept only
  for error tails inside the runner; the admitted result comes from the
  `-o` file.
- **Working directory is a fresh empty temp dir per execution.**
  `mkdtemp` under `os.tmpdir()`, passed as the spawn `cwd`, removed in
  `finally` on every outcome after settle-on-close. The `-o` last-message
  file lives inside that temp dir. The composed prompt already embeds
  patch + manifest, so the reviewer needs no live worktree.
- **Result extraction.** After a successful close, the `-o` file is read
  and passed through the domain's `extractFindingsJson` (unchanged), then
  the same shape checks as the claude path. Accepted results carry
  `attestedBy: "provider:codex"` plus `":<model>"` when configured,
  clipped to the 200-character finding bound like every other transport.
  A missing or unreadable `-o` file after exit 0 is `malformed_result`.
- **Failure mapping lands ONLY on the closed refusal set — no new codes:**
  spawn error or non-zero exit is `executor_unavailable` (with the output
  tail, mirroring the existing discipline), an over-time run is
  `executor_timeout`, extraction/shape failure or a missing `-o` file is
  `malformed_result`, and an over-budget prompt is
  `context_budget_exceeded` refused before any spawn (and before the temp
  dir is created).
- **Env resolution.** `providerExecutorFromEnv()` now accepts
  `GENTLE_MCP_LENS_PROVIDER=claude|codex` (trimmed, case-insensitive). An
  unknown non-blank value — `opencode` included (relay-only, ADR 0039) —
  throws a plain `Error` naming the value and listing the supported
  providers (`claude`, `codex`) at startup. `createProviderExecutor()`
  likewise rejects any other runtime, naming both supported providers.
  `GENTLE_MCP_LENS_PROVIDER_MODEL` and `GENTLE_MCP_LENS_PROVIDER_BIN`
  behave exactly as they did for claude.

### Verified on this host (Step 0 re-check, feature 0060)

No live model call was made. `codex --version` reports `codex-cli
0.144.0`; `codex exec --help` verifies: prompt read from stdin when no
`PROMPT` argument is given (or `-`); `-s/--sandbox
<read-only|workspace-write|danger-full-access>`; `-m/--model`; `--ephemeral`
(run without persisting session files); `--skip-git-repo-check` (allow
running outside a Git repository — required, since the spawn cwd is an
empty temp dir); `-o/--output-last-message <FILE>`; `--json` JSONL events
(not used by this descriptor).

## Scope, honestly

Semantics parity with gentle-ai holds for codex exactly as for claude:
codex owns reviewer execution in its read-only sandbox; the server
materializes the identical composed prompt (`composeLensPrompt`, same
bytes on stdin) and admits the result through the shared tail; the capture
result shape is the published v1 contract. `review_execute`,
`review_execute_plan` and the relay paths are untouched — the codex
descriptor is just another `ExecuteLens` behind the same port.

Residual gaps, named rather than hidden:

- **(a) The read-only sandbox restricts writes, not reads.** `--sandbox
  read-only` forces approval-free execution and blocks writes, but reads
  are not blinded beyond the empty temp cwd: a prompt-injected reviewer
  could still read absolute paths the OS permits. The findings it could
  smuggle in are capped by the domain validator at admission, but this is
  stated, not solved. (Claude's residual is smaller — `--tools ""`
  disables tools entirely; codex has no verified equivalent flag in
  `exec --help`.)
- **(b) Live capture is unverified end-to-end.** Tests pin the descriptor
  with fake codex binaries (node scripts that read stdin, parse their own
  `-o` argv, record argv/cwd, and write findings only when the stdin
  prompt carries the lens marker) plus an invocability probe
  (`codex --version` exits 0 where resolvable, named-skip when absent,
  test name stating it proves invocability only, NOT live capture). No
  test makes a live model call; the first real capture against the host
  CLI is a manual smoke gate by the operator who configured the provider —
  the same posture as claude in ADR 0039.
- **(c) Windows npm shim reality.** On this host `codex` is an npm `.ps1`
  shim at `%APPDATA%\npm\codex.ps1`; shell-less spawn of the bare name
  fails like the other shims. The remedy is the existing bin override
  (`bin` option, or `GENTLE_MCP_LENS_PROVIDER_BIN` at the shipped edge)
  naming a real executable. The adapter does not resolve `PATHEXT`, parse
  shims, or fall back to a shell to hide this.
- **(d) The pi descriptor remains deferred** pending live CLI
  verification, exactly as codex was until this feature. Until then an
  unknown provider name in `GENTLE_MCP_LENS_PROVIDER` — `pi` and
  `opencode` included — fails loud at startup naming it and listing
  `claude`, `codex`.

## Consequences

- An operator with codex already configured on the host can point
  `review_execute` at it with `GENTLE_MCP_LENS_PROVIDER=codex` (plus
  `GENTLE_MCP_LENS_PROVIDER_BIN` where the bare name cannot be spawned
  shell-less, plus `GENTLE_MCP_LENS_PROVIDER_MODEL` if wanted) and get
  the same capture semantics as every other transport, with
  `provider:codex[:<model>]` bound to every admitted finding.
- Every codex failure lands on the existing closed refusal set, so the
  service, the MCP envelopes and the v1 contracts needed no changes
  (`npm run contracts:check` passes unchanged).
- The extraction logic still lives once in the domain, so a future pi
  descriptor reuses it instead of re-deriving JSON-from-prose heuristics
  per adapter.

## Alternatives rejected

- **Scraping the `--json` JSONL event stream.** The `-o` last-message
  file is the descriptor's contract surface: one file, one final message,
  read back after close. Event-stream scraping would couple admission to
  an interleaved event grammar (tool calls, reasoning deltas, partial
  messages) that the descriptor does not need.
- **The `workspace-write` sandbox.** A reviewer given a self-contained
  prompt needs no writes anywhere; granting them would only widen what a
  prompt-injected reviewer could change before admission.
- **Running in the live worktree cwd.** The composed prompt embeds the
  patch and manifest, so the live tree is unnecessary exposure: an empty
  temp cwd costs nothing and blinds repo reads by usage (residual (a)
  states the limit of that blindness honestly).
- **New refusal codes for codex failures.** The closed set already says
  everything a caller must act on (ADR 0039); a missing `-o` file after
  exit 0 is a malformed result, not a new failure class.
