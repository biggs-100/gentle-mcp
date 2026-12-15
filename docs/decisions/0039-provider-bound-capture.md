# 0039 - Capture one lens through a provider-bound host CLI executor

## Context

Features 0048-0056 shipped lens execution through one shared admission tail
in `src/server/review.ts` for every transport: the command adapter
(`src/adapters/command-executor.ts`, which spawns an operator-configured
executable, prompt on stdin, JSON on stdout) and the stateless relay. Prompt
composition lives in the domain (`composeLensPrompt` in
`src/domain/review-execution.ts`, byte-identical across transports); the
4 MiB prompt budget and the closed refusal set (`EXECUTION_REFUSALS` plus
`LensExecutionRefusedError`) govern all transports, and the published v1
contracts (feature 0055, ADR 0037) define the findings JSON shape a capture
must produce.

What neither transport does is run the reviewer in the provider the host
already has configured the way gentle-ai does: its Claude/Codex runtimes
capture in process through a provider-bound executor. The direct user
directive carried from features 0054+ is no lite adaptations — gentle-ai-grade
provider capture where verifiable, residuals named honestly rather than
hidden. This feature adds the provider-bound transport: the server spawns
the HOST's CLI (`claude` — the correction round removed the `opencode`
descriptor, see below) as the reviewer executor, through the existing
`ExecuteLens` port, so `review_execute`, `review_execute_plan` and the
relay paths are untouched. OpenCode capture goes through the relay
(`review_relay_*`) in the interim.

## Decision

- **Pure findings extraction in the domain.** `extractFindingsJson(text)`
  (`src/domain/review-execution.ts`) is deterministic, does no I/O, and does
  bounded work. Preference order: (1) a direct `JSON.parse` of the trimmed
  text; (2) fenced ```json blocks, the LAST fenced block first, at most 4
  parse attempts — so a fenced answer beats a trailing unfenced example
  object quoted in prose; (3) a single-pass balanced-span scan: one forward
  pass with a stack collects every brace-balanced span in O(n) (strings and
  escapes honoured), then parses are tried from the LAST span backwards, at
  most 8 attempts, and only on spans of at most 1 MiB that contain a
  `"findings"` token and parse to an object whose key set is exactly
  `{findings}`. Brace-flood input (e.g. 2 MiB of `{`) collects no balanced
  span and attempts no parse, returning null in linear time. Null when
  nothing qualifies. Residual ambiguity, stated plainly: free-text
  extraction is heuristic — when a provider prints prose around its JSON,
  which object is "the" answer is a judgement call; the bounded preference
  order above is that call, and the envelope structure plus the domain
  validator (which receives whatever extraction returns) remain the primary
  authority. Provider runtimes rarely print bare JSON (claude wraps it in
  an envelope), so extraction is shared domain logic, not adapter
  guesswork.
- **One provider adapter behind the existing port.**
  `src/adapters/provider-executor.ts` implements `ExecuteLens` for
  `claude` only (the correction round deleted the `opencode` descriptor;
  see the tool-restriction residual below):
  - Budget-check the composed prompt first (`MAX_PROMPT_BYTES`): an
    over-budget prompt is `context_budget_exceeded` before any spawn.
  - Spawn shell-less argv (`shell: false`), never a shell string. Default
    timeout 300_000 ms (`PROVIDER_DEFAULT_TIMEOUT_MS`, exported — provider
    runs are slower than a local command's 120 s). Stdout is capped at the
    command adapter's 8 MiB (`MAX_RESULT_BYTES`); exceeding it is
    `malformed_result`, mirroring the command adapter.
  - Settle discipline: a timeout or an over-cap stdout *triggers* a
    refusal, after which further stdout/stderr chunks are dropped (memory
    stays bounded). The child is sent SIGTERM, escalated to SIGKILL after a
    2 s grace, and the already-decided refusal is delivered on the child's
    `close` event — never at kill initiation, so no refusal is observed
    while the provider process is still alive; the close code never
    converts a triggered refusal into a success. A spawn error has no child
    to wait for and settles immediately.
  - Result handling mirrors the command adapter: extract the text, run
    `extractFindingsJson`, then the same shape checks (object with a
    `findings` array; per-finding string lens/severity/message, optional
    string path, optional integer line). Accepted results carry
    `attestedBy: "provider:<runtime>"` plus `":<model>"` when a model is
    configured, clipped to the 200-character finding bound like the command
    adapter's identity. The domain validator still owns lens, severity,
    message, path and line rules at admission.
  - Failure mapping lands ONLY on the closed refusal set — no new codes:
    spawn error or non-zero exit is `executor_unavailable`, timeout is
    `executor_timeout`, extraction or shape failure is `malformed_result`.
- **Prompt delivery is stdin.** Claude receives the composed prompt on
  stdin. (The correction round removed the temp-file delivery entirely with
  the opencode descriptor that needed it.)
- **Env resolution fails loud.** `providerExecutorFromEnv()` reads three
  variables:

  | Variable | Meaning |
  | --- | --- |
  | `GENTLE_MCP_LENS_PROVIDER` | Runtime name (trimmed, case-insensitive; only `claude` is supported) |
  | `GENTLE_MCP_LENS_PROVIDER_MODEL` | Optional model (trimmed) |
  | `GENTLE_MCP_LENS_PROVIDER_BIN` | Optional binary command line (trimmed; tokenized exactly like the `bin` option) |

  Unset or blank provider means no provider executor; an unknown non-blank
  provider — `opencode` included — throws a plain `Error` naming it and
  listing the supported providers (`claude`) at startup, rather than
  silently misbinding the reviewer identity. Bin precedence: the explicit
  `bin` override argument wins over `GENTLE_MCP_LENS_PROVIDER_BIN`, which
  wins over the default binary name; `timeoutMs` remains a programmatic-only
  override. The bin env var is the shipped-edge remedy for hosts where the
  bare name cannot be spawned shell-less (residual (d)).
- **Provider wins at the process edge.** `src/index.ts` binds
  `providerExecutorFromEnv() ?? commandExecutorFromEnv()` as
  `createServer`'s executor, with the precedence stated in a comment. An
  explicitly configured host provider is a stronger statement of intent than
  an operator command line, so it takes precedence when both are set.

### Per-runtime invocation and parse notes (Step 0, this host)

Both CLIs were probed live before any descriptor was written (`--version`
and `--help` output captured; no live model call was made):

- **`claude` 2.1.87 — present.** Verified against the real `--help`:
  `-p`/`--print` non-interactive mode, `--output-format json` (choices
  `text`, `json`, `stream-json`; `json` is the single-result form),
  `--model <model>`, and `--tools ""` — the help states `""` disables all
  tools, so claude captures run tool-less by flag. The descriptor is
  `-p --output-format json [--model M] --tools ""`, prompt on stdin, and the
  result text is the envelope's `.result` string when the envelope parses
  as such, else the raw stdout. The flag set is verified; two behaviours
  rest on documented semantics pinned by fake-envelope tests, NOT on a live
  capture: that `-p` with no prompt argument reads the prompt from stdin
  (the help calls `-p` "useful for pipes" but does not spell out stdin
  delivery), and the exact envelope fields around `.result`.
- **`opencode` v2.5.1 — present, but no descriptor (correction round).**
  Verified against the real `opencode run --help`: the `run` subcommand
  takes the message as argv (`[<message...>]`), `--format json`,
  `--model/-m` in `provider/model#variant` form, and `--file/-f` to attach
  a file. `run --help` offers **no verified tool-restriction flag** (its
  permission-related flag, `--auto`, goes the other way). The original
  descriptor therefore spawned a tool-capable agent constrained only by
  the composed prompt — which embeds untrusted patch bytes — so a
  prompt-injected reviewer could act outside the frozen evidence before
  admission could look. The correction round deletes the opencode
  descriptor, its event-stream extraction, and the temp-prompt-file
  delivery entirely. OpenCode capture is deferred pending a VERIFIED
  tool-restriction mechanism (live-verified agent lockdown); in the
  interim the relay (`review_relay_*`) is the OpenCode transport, matching
  the reference product, which likewise relays OpenCode capture rather
  than spawning it unrestricted. `GENTLE_MCP_LENS_PROVIDER=opencode`
  therefore fails loud at startup naming the supported providers.

## Scope, honestly

Semantics parity with gentle-ai: the provider owns reviewer execution; the
server materializes the byte-identical composed prompt the command and
relay transports send (same bytes — stdin for claude) and admits the result
through the shared tail; the capture result shape is the published v1
contract. `review_execute`, `review_execute_plan` and relay admission paths
are untouched — the provider executor is just another `ExecuteLens`.

Residual gaps, named rather than hidden:

- **(a) Codex, pi and opencode descriptors are deferred, not
  absent-by-accident.** Only `claude` is bound. Their invocation shapes
  must be verified against their real CLIs first (the Step 0 discipline,
  not documentation guesses); for opencode that verification must also
  produce a VERIFIED tool-restriction mechanism (live-verified agent
  lockdown) before any direct spawn returns — until then the relay is its
  transport. Until then an unknown provider name in
  `GENTLE_MCP_LENS_PROVIDER` — `codex` and `opencode` included — fails
  loud at startup naming it and listing `claude`.
- **(b) Live-CLI capture is a manual smoke gate.** Tests pin parsing with
  fake provider binaries (node scripts emitting each runtime's envelope)
  and an invocability probe (`<bin> --version` exits 0, named-skip when the
  binary is absent, test name stating it proves invocability only). Nobody
  should claim a live capture ran in CI: no test makes a live model call,
  and the first real capture against each host CLI is a manual smoke check
  by the operator who configured the provider.
- **(c) Tool restriction is by verified flag, or the runtime is not
  spawned:** claude is captured with `--tools ""` (verified: all tools
  disabled) and receives only the composed prompt on stdin, admitted only
  through the shared tail. OpenCode has no verified restriction flag in
  `run --help`, so it is not spawned at all (the correction round): a
  prompt-only constraint over untrusted patch bytes is not a restriction,
  because a prompt-injected reviewer could act outside the frozen evidence
  before admission. Its transport is the relay until a verified lockdown
  mechanism exists.
- **(d) Windows shim reality.** The adapter spawns the bare default name
  shell-less, which works where the name resolves to a real executable
  (POSIX, native installs). On this Windows host, `claude` is an npm
  `.cmd`/`.ps1` shim, which Node cannot spawn without a shell (`ENOENT` for
  the bare name, `EINVAL` for the `.cmd` — both observed in Step 0). The
  spawn then refuses honestly as `executor_unavailable`; the operator
  remedy is naming a real executable — a native `claude.exe`, or a `node` +
  `cli.js` command line — through the `bin` override (accepted in the same
  command-line token form the command executor's env uses) or, at the
  shipped edge where no overrides exist, through
  `GENTLE_MCP_LENS_PROVIDER_BIN`. The adapter does not resolve `PATHEXT`,
  parse shims, or fall back to a shell to hide this.
- **(e) The invocability probe is not the executor's spawn mode.** On
  Windows the probe resolves the binary through the host shell lookup (the
  only way the `.cmd` shims answer `--version`); the executor itself always
  spawns shell-less. The probe proves the binary is invocable on the host —
  nothing more, and its test name says so.

## Consequences

- An operator can point `review_execute` at the host's already-configured
  provider with the provider env vars (plus
  `GENTLE_MCP_LENS_PROVIDER_BIN` where the bare name cannot be spawned
  shell-less) and get gentle-ai-shaped capture semantics — composed prompt
  in, attested findings out — with the reviewer identity
  (`provider:<runtime>[:<model>]`) bound to every admitted finding.
- Every provider failure lands on the existing closed refusal set, so the
  service, the MCP envelopes and the v1 contracts needed no changes; a
  provider misconfiguration is visible as the same typed refusals operators
  already handle for the command executor.
- The extraction logic lives once in the domain, so a future runtime
  descriptor (codex, pi) reuses it instead of re-deriving JSON-from-prose
  heuristics per adapter.

## Alternatives rejected

- **Shell-string invocations.** Spawning `<bin> -p ...` through a shell
  would make the Windows `.cmd` shims work, at the price of reintroducing
  shell interpolation between the server and a configured binary — the exact
  ambiguity the command adapter's shell-less argv exists to refuse. The
  honest cost (residual (d)) is named instead.
- **Scraping `--help` at runtime.** Descriptors are code, finalized against
  probed help output and pinned by fake-binary tests. Parsing help text at
  startup would couple capture to prose formats that change without any
  contract, and fail in ways no test here could pin.
- **New refusal codes for provider failures.** The closed set is deliberate:
  `executor_unavailable` / `executor_timeout` / `malformed_result` /
  `context_budget_exceeded` already say everything a caller must act on.
  A provider-specific code would fragment the refusal contract across
  transports for no decision-making gain.
- **Prompt delivery via argv.** Command lines have hard length limits (a
  composed prompt may legitimately approach 4 MiB) and leak the evidence
  into process listings. Stdin (claude) delivers the identical bytes
  without either cost. (The temp-file attach the removed opencode
  descriptor used existed only because that runtime took its message as
  argv; it went away with the descriptor.)
- **Resolving `.cmd` shims ourselves** (PATHEXT walks, shim parsing, or a
  node re-exec of the shim's target). That reimplements npm's launcher
  logic inside the reviewer path, coupling capture to one host's install
  layout. Naming the real executable through `bin` — programmatically or
  via `GENTLE_MCP_LENS_PROVIDER_BIN` at the shipped edge — is explicit,
  testable, and fails loud when wrong.
