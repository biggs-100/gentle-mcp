# 0049 - Capture one lens through a provider-bound OpenCode executor with a locked-down agent

## Context

ADR 0039 shipped the provider-bound transport for `claude` and, in its
correction round, deleted the original `opencode` descriptor: `opencode run
--help` (v2.5.1) offered no verified tool-restriction flag, so the descriptor
would have spawned a tool-capable agent constrained only by the composed
prompt - which embeds untrusted patch bytes. A prompt-injected reviewer could
then act outside the frozen evidence before admission could look. OpenCode
capture was deferred pending a VERIFIED tool-restriction mechanism; the relay
(`review_relay_*`) stayed its transport. ADR 0046 added `pi` and restated the
deferral (residual (d) there), and ADR 0039's residual (a)/(c) named the same
gate.

That verification now exists, done live on this host with opencode 2.5.1: an
inline agent whose permissions are deny-all followed by read/glob/grep allow
refused a shell attempt and a write attempt, and no file was created. The
restriction is real, not prompt-only, so the reason the descriptor was
deleted no longer holds.

## Decision

- **New `opencode` descriptor in `src/adapters/provider-executor.ts`.** The
  runtime type, `createProviderExecutor` and `providerExecutorFromEnv()`
  accept `opencode` (trimmed, case-insensitive, like the other runtimes);
  an unknown provider error now lists `"claude", "codex", "pi", "opencode"`.
  `attestedBy` is `provider:opencode` plus `:<model>` when a model is
  configured, clipped to the 200-character finding bound like every
  transport.
- **Spawn argv.** Default binary `opencode` (the existing `bin` option /
  `GENTLE_MCP_LENS_PROVIDER_BIN` command-line tokenization is unchanged),
  followed by:
  `--agent gentle-reviewer [--model <model>] -f prompt.txt "<fixed message>"`.
  The message is fixed and short - "Read the attached prompt file and answer
  exactly as it asks: one JSON object, nothing else." - never the composed
  prompt: `opencode run` takes its message as an argv argument, and Windows
  argv cannot carry the multi-MiB prompt the 4 MiB budget allows.
- **Prompt delivery is the attached file.** The composed prompt
  (`composeLensPrompt`, the same bytes every transport sends) is written to
  `prompt.txt` in the per-execution temp dir, which is also the spawn cwd;
  `-f prompt.txt` attaches it. `read` is allowed to the agent anyway, so the
  model can open the file it was told to read.
- **The agent lockdown is config in that temp cwd.** `opencode.json` is
  written next to `prompt.txt` with the inline agent `gentle-reviewer`:
  deny-all first, then exactly `read`, `glob` and `grep` allowed (policy in
  the `OPENCODE_CONFIG` constant, whose comment names this ADR and the live
  verification). The reviewer needs no MCP tools, so none are exposed.
- **The shared tail is unchanged.** Budget check before any spawn
  (`context_budget_exceeded`), shell-less spawn, the 300 s default timeout,
  the 8 MiB stdout cap, SIGTERM->SIGKILL settle-on-close discipline,
  `extractFindingsJson` plus the same shape checks, and the refusal mapping:
  spawn error or non-zero exit is `executor_unavailable` (a non-zero exit is
  still a refusal even when the temp files exist), timeout is
  `executor_timeout`, extraction/shape failure is `malformed_result`. The
  temp dir is removed in `finally` on every outcome.

## Scope, honestly

Semantics parity with gentle-ai holds for opencode exactly as for claude,
codex and pi: the provider owns reviewer execution through the `ExecuteLens`
port; the server materializes the identical composed prompt and admits the
result through the shared tail; the capture result shape is the published v1
contract. `review_execute`, `review_execute_plan` and the relay paths are
untouched - the descriptor is just another `ExecuteLens`.

Residual gaps, named rather than hidden:

- **(a) The model must read the file.** Delivery is `-f prompt.txt` plus a
  fixed instruction to read it; a model that ignores the attachment answers
  without the evidence, and the shape checks would refuse or admit a
  low-quality result, not detect it. This is inherent to an argv-message CLI
  with a multi-MiB prompt.
- **(b) Opencode session startup cost.** Every execution pays the CLI's
  startup and session machinery before the model runs; the 300 s timeout
  bounds it, but the first token is slower than a tool-less one-shot runtime.
- **(c) Live capture is unverified end-to-end.** Tests pin the descriptor
  with fake opencode binaries (scripts that resolve `-f` from their own argv,
  read the prompt and config relative to their cwd, record argv/cwd/entries,
  and print findings only when the prompt carries the lens marker and the
  patch). No test makes a live model call; the lockdown was verified live,
  the first full capture against the host CLI is a manual smoke gate by the
  operator who configured the provider - the same posture as claude, codex
  and pi.
- **(d) Windows shim reality.** As for the other runtimes, the bare name may
  be an npm shim that cannot be spawned shell-less; the remedy is the bin
  override or `GENTLE_MCP_LENS_PROVIDER_BIN` naming a real executable. The
  adapter does not resolve `PATHEXT` or fall back to a shell.
- **(e) No per-tool MCP exposure is needed.** The reviewer receives only the
  attached prompt and the three read-only tools above; no MCP server is
  configured for it, matching what the reviewer actually needs.

## Consequences

- An operator with OpenCode configured on the host can point
  `review_execute` at it with `GENTLE_MCP_LENS_PROVIDER=opencode` (plus
  `GENTLE_MCP_LENS_PROVIDER_BIN` where the bare name cannot be spawned
  shell-less, plus `GENTLE_MCP_LENS_PROVIDER_MODEL` if wanted) and get the
  same capture semantics as every other transport, with an agent that cannot
  shell out or write.
- Every opencode failure lands on the existing closed refusal set, so the
  service, the MCP envelopes and the v1 contracts need no changes.
- The relay remains available for OpenCode hosts, but is no longer the only
  OpenCode transport.

## Alternatives rejected

- **Relay-only forever.** The relay needs a host-side agent to carry the
  prompt; the direct executor is the gentle-ai-grade path ADR 0039 exists
  for, and the only thing blocking it - verified tool restriction - is now
  verified.
- **Prompt-only constraint (the deleted descriptor).** Rejected in ADR 0039
  and still rejected: a prompt that embeds untrusted patch bytes is not a
  security boundary.
- **Composed prompt as the argv message.** Breaks at the 4 MiB budget on
  Windows command-line limits; `-f` attaches the identical bytes instead.
- **Granting a broad tool allowlist.** Deny-all then read/glob/grep is the
  minimum the reviewer needs; every extra tool widens what a prompt-injected
  reviewer could reach.
- **New refusal codes for opencode failures.** The closed set already says
  everything a caller must act on (ADR 0039); a prose-only reply is a
  malformed result, not a new failure class.
