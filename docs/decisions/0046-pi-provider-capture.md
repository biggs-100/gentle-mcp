# 0046 - Capture one lens through a provider-bound pi executor

## Context

Feature 0057 (ADR 0039) shipped the provider-bound transport for `claude`,
and feature 0060 (ADR 0042) added `codex` alongside it, both behind the
`ExecuteLens` port with the closed refusal set. The pi descriptor was
deferred pending verification of its invocation shape against the real
host CLI (ADR 0042 residual (d)). That verification is now done on this
host: **pi 1.10.0** is installed (`pi --version` exits 0 via
`%USERPROFILE%\.pi\agent\bin\pi.ps1`), and `pi --help` verifies every flag
this descriptor relies on. The direct user directive carried from feature
0054 applies unchanged: no lite adaptations — full gentle-ai-grade
provider capture where verifiable on this host, residuals named honestly
in this ADR rather than hidden, and recorded sweeps completed rather than
left standing. This feature adds the `pi` descriptor alongside
`claude`/`codex`, through the same port and the same closed refusal set;
no new refusal codes, no contract change.

## Decision

- **One shared runner core, three descriptors.**
  `src/adapters/provider-executor.ts` spawns the host CLI shell-less
  (`shell: false`), enforces the 300 s default timeout
  (`PROVIDER_DEFAULT_TIMEOUT_MS`), the 8 MiB stdout cap
  (`MAX_RESULT_BYTES`), the `MAX_PROMPT_BYTES` pre-spawn budget check, and
  the settle-on-close discipline (a triggered refusal sends SIGTERM,
  escalates to SIGKILL after 2 s, drops further chunks, and is delivered
  on the child's `close` — never at kill initiation). The claude and codex
  descriptors are observably unchanged except for the codex `-o` size
  bound below.
- **Pi invocation (verified shapes only).** Default binary `pi` (the
  existing `bin` option / `GENTLE_MCP_LENS_PROVIDER_BIN` command-line
  tokenization is unchanged). Argv is exactly:
  `-p --mode text --no-tools --no-mcp --no-session --no-context-files
  --no-extensions` plus `--model <model>` when a model is configured,
  followed by `@prompt.txt`. `-p/--print` is the non-interactive mode
  ("process prompt and exit"); `--mode text` is the default output mode,
  so stdout carries the final assistant text. There is NO prompt
  positional argument and NO stdin delivery claim: pi's help never states
  that a piped prompt is read, and a positional prompt would break at the
  4 MiB budget on Windows command-line limits. The help DOES verify
  `@files...` inclusion in the initial message (`pi @prompt.md ...`), so
  the composed prompt travels as `@prompt.txt` (see below).
- **Tool restriction is by flag, strongest available.** `--no-tools`
  disables all tools (built-in and extension, per the help);
  `--no-extensions` disables extension discovery so no extension can
  register tools back; `--no-mcp` prevents MCP servers/tools entirely;
  `--no-session` keeps the run ephemeral (nothing persisted);
  `--no-context-files` disables AGENTS.md/CLAUDE.md discovery. The
  reviewer is tool-less by flag — a smaller residual than codex's
  read-only sandbox (ADR 0042 residual (a)), because there are no tools
  left to act with at all.
- **Working directory is a fresh temp dir per execution.** `mkdtemp`
  under `os.tmpdir()`, passed as the spawn `cwd`, removed in `finally`
  on every outcome after settle-on-close. The `prompt.txt` file lives
  inside that temp dir and is the only entry at spawn. The composed
  prompt already embeds patch + manifest, so the reviewer needs no live
  worktree.
- **Result extraction.** After a successful close, stdout (the final
  assistant text in `--mode text`) is passed through the domain's
  `extractFindingsJson` (unchanged), then the same shape checks as the
  claude/codex paths. Accepted results carry `attestedBy: "provider:pi"`
  plus `":<model>"` when configured, clipped to the 200-character finding
  bound like every other transport.
- **Failure mapping lands ONLY on the closed refusal set — no new codes:**
  spawn error or non-zero exit is `executor_unavailable` (with the output
  tail, mirroring the existing discipline), an over-time run is
  `executor_timeout`, extraction/shape failure is `malformed_result`, and
  an over-budget prompt is `context_budget_exceeded` refused before any
  spawn (and before the temp dir is created).
- **Env resolution.** `providerExecutorFromEnv()` now accepts
  `GENTLE_MCP_LENS_PROVIDER=claude|codex|pi` (trimmed, case-insensitive).
  An unknown non-blank value — `opencode` included (relay-only, ADR 0039)
  — throws a plain `Error` naming the value and listing the supported
  providers (`claude`, `codex`, `pi`) at startup.
  `createProviderExecutor()` likewise rejects any other runtime, naming
  all three supported providers. `GENTLE_MCP_LENS_PROVIDER_MODEL` and
  `GENTLE_MCP_LENS_PROVIDER_BIN` behave exactly as they did for
  claude/codex.

### Verified on this host (Step 0, feature 0064)

No live model call was made. `pi --version` reports `1.10.0`; `pi --help`
verifies: `-p/--print` non-interactive mode; `--mode <text|json|rpc>`
(default text); `--model <pattern>` (supports `provider/id` and
`:<thinking>`); `--no-tools/-nt` (disable all tools);
`--no-builtin-tools`, `--tools/-t <allowlist>`, `--exclude-tools/-xt`;
`--no-extensions/-ne`; `--no-mcp`; `--no-session` (ephemeral);
`--no-context-files/-nc`; `--no-skills`, `--no-prompt-templates`;
the read-only example `pi --tools read,grep,find,ls -p "..."`; file
inclusion `pi @prompt.md @image.png "..."`; and the dash-prompt guard
`pi -p -- "- ..."`. The help offers NO last-message file flag and NO
stdin-delivery statement, so this descriptor uses `--mode text` stdout
and `@file` delivery. Decision rule taken: verified delivery + verified
output shape + a verified (indeed total) tool restriction → implement
with temp-cwd containment.

## Scope, honestly

Semantics parity with gentle-ai holds for pi exactly as for claude and
codex: pi owns reviewer execution tool-less in an ephemeral temp cwd; the
server materializes the identical composed prompt (`composeLensPrompt`,
same bytes, delivered by `@file`) and admits the result through the
shared tail; the capture result shape is the published v1 contract.
`review_execute`, `review_execute_plan` and the relay paths are untouched
— the pi descriptor is just another `ExecuteLens` behind the same port.

Residual gaps, named rather than hidden:

- **(a) Live capture is unverified end-to-end.** Tests pin the descriptor
  with fake pi binaries (node scripts that resolve the `@file` token from
  their own argv, read it relative to their cwd, record argv/cwd/entries,
  and print findings only when the prompt file carries the lens marker)
  plus an invocability probe (`pi --version` exits 0 where resolvable,
  named-skip when absent, test name stating it proves invocability only,
  NOT live capture). No test makes a live model call; the first real
  capture against the host CLI is a manual smoke gate by the operator who
  configured the provider — the same posture as claude (ADR 0039) and
  codex (ADR 0042). In particular, that `--mode text` stdout in `-p`
  mode is exactly the final assistant text (no banner/noise) is
  help-derived, not live-verified; `extractFindingsJson` tolerates
  surrounding prose, so the risk is bounded, but it is stated, not
  solved.
- **(b) Tool restriction achieved is total on paper, unverified live.**
  `--no-tools` plus `--no-extensions` plus `--no-mcp` should leave the
  reviewer with no tools at all. If a future pi build let extensions or
  MCP servers re-enable tools despite these flags, a prompt-injected
  reviewer could read absolute paths the OS permits beyond the temp cwd;
  the findings it could smuggle in are capped by the domain validator at
  admission, but this is stated, not solved. There is no read of the
  live worktree by usage (empty temp cwd, `--no-context-files`), exactly
  as for codex.
- **(c) Windows shim reality.** On this host `pi` is an npm-style
  `.ps1` shim at `%USERPROFILE%\.pi\agent\bin\pi.ps1`; shell-less spawn
  of the bare name fails like the other shims. The remedy is the existing
  bin override (`bin` option, or `GENTLE_MCP_LENS_PROVIDER_BIN` at the
  shipped edge) naming a real executable. The adapter does not resolve
  `PATHEXT`, parse shims, or fall back to a shell to hide this.
- **(d) Opencode remains relay-only.** `GENTLE_MCP_LENS_PROVIDER=opencode`
  still throws at startup naming it and listing `claude`, `codex`, `pi`
  (ADR 0039). Its invocability probe test was removed in this feature:
  it proved nothing about a provider path that does not exist.
  `createProviderExecutor({ runtime: 'opencode' })` likewise rejects.

## Recorded-residual sweep (this feature)

- The stale provider-adapter test comment describing deleted opencode
  argv tokens (`run`, `--format json`) was corrected to name the three
  real descriptor argvs.
- The orphaned opencode invocability probe was removed (see (d)), and a
  pi invocability probe added in its place.
- The codex `-o` last-message read is now bounded: `stat` runs before
  reading, and a file over the 8 MiB `MAX_RESULT_BYTES` cap is refused
  `malformed_result` naming its size, mirroring the stdout cap semantics
  (pinned by an oversized-fake-`-o` test).
- The `join` import in `provider-executor.ts` was audited for the
  recorded sweep and KEPT: it is live (temp dir and `-o` path in the
  codex branch, prompt file in the pi branch), so removing it would not
  build.

## Consequences

- An operator with pi already configured on the host can point
  `review_execute` at it with `GENTLE_MCP_LENS_PROVIDER=pi` (plus
  `GENTLE_MCP_LENS_PROVIDER_BIN` where the bare name cannot be spawned
  shell-less, plus `GENTLE_MCP_LENS_PROVIDER_MODEL` if wanted) and get
  the same capture semantics as every other transport, with
  `provider:pi[:<model>]` bound to every admitted finding.
- Every pi failure lands on the existing closed refusal set, so the
  service, the MCP envelopes and the v1 contracts needed no changes
  (`npm run contracts:check` passes unchanged).
- The extraction logic still lives once in the domain, so a future
  descriptor reuses it instead of re-deriving JSON-from-prose heuristics
  per adapter.

## Alternatives rejected

- **Guessing shapes from memory or docs without host verification.**
  Every flag above comes from this host's `pi --help` (pi 1.10.0). The
  descriptor invents no invocation shape the help does not state.
- **Stdin prompt delivery.** Pi's help never claims it. Piping the prompt
  on stdin would be a guessed shape; `@prompt.txt` inclusion is the
  verified surface and also sidesteps Windows command-line length limits
  at the 4 MiB prompt budget.
- **Positional prompt argument.** Verified by the help examples, but a
  composed prompt can reach 4 MiB — far beyond Windows argv limits — so
  the descriptor would break on exactly the large reviews it exists for.
- **Scraping the `--mode json` event stream.** Pi offers no
  last-message file flag, but `--mode text` stdout in `-p` mode is the
  final-text surface: one stream, one final message. Event-stream
  scraping would couple admission to an interleaved event grammar (tool
  calls, reasoning deltas, partial messages) the descriptor does not
  need — and with tools disabled there are no tool-call events to parse.
- **Read-only tool allowlist (`--tools read,grep,find,ls`).** The help's
  own read-only example. Rejected in favour of `--no-tools`: the
  composed prompt already embeds patch + manifest, so the reviewer needs
  no reads at all, and granting read tools would only widen what a
  prompt-injected reviewer could pull in beyond the temp cwd (residual
  (b) shrinks to the flag being ignored by a future build).
- **New refusal codes for pi failures.** The closed set already says
  everything a caller must act on (ADR 0039); a prose-only pi reply is a
  malformed result, not a new failure class.
