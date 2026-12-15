# 0035 - Replay one refuter command in a fresh probe tree

## Context

Feature 0051 shipped `review_relay_refute_request` /
`review_relay_refute_submit` (ADR 0033), and feature 0052 materialized the
frozen candidate into a hash-verified probe tree the relayed refuter can
run commands inside (ADR 0034). In both steps the refuter's reasoning is
*attested, not reproduced* server-side: the host agent runs whatever it
runs in the probe tree and submits a `by`/`reason`, and the server admits
through the shared locked `admitRefutation` on the strength of that
attestation. ADR 0033/0034 named this deferred step explicitly: gentle-ai
replays one command in a probe tree and admits only on a match.

## Decision

- **The refuter claims one reproduction; the server regenerates it.** A
  relayed submit may carry `reproduction: { argv, exitCode, stdout }`.
  `relayRefuteSubmit` (`src/server/review.ts`) keeps today's order - the
  candidate-hash comparison (`candidate_moved`) first - then, only when a
  reproduction is present: validate the claim, materialize a **fresh**
  probe from the just-captured manifest, run the claimed argv inside it,
  dispose the probe in `finally`, compare, and only then fall through to
  the unchanged shared `admitRefutation`. Without a reproduction the
  behaviour is exactly today's. Replay uses the submit-time probe, never
  a request-time directory (which the host agent could have mutated
  between the two stateless calls).
- **The claim is validated in the domain, purely.**
  `validateReplayClaim` in `src/domain/probe-tree.ts` (mirroring
  `validateExecutedResult`'s shape) requires argv of 1..16 strings of
  1..1024 characters, an integer exit code, and stdout of at most
  `REPLAY_MAX_CLAIM_STDOUT_CHARS` (65_536) characters. A malformed claim
  refuses as `replay_malformed` *before* the materializer is called, so
  no probe tree exists for a claim the server would not run anyway.
- **A new runner port, a spawn adapter, the familiar discipline.**
  `src/ports/probe-tree.ts` declares `ProbeCommandRequest` (`cwd`, `argv`,
  optional `timeoutMs`/`maxStdoutBytes`), `ProbeCommandResult`
  (`exitCode: number | null`, `stdout`, bounded-tail `stderr`) and
  `RunProbeCommand`. `ReviewServiceDeps.runProbeCommand` defaults in the
  constructor preamble to `createProbeCommandRunner()`
  (`src/adapters/probe-runner.ts`), exactly like `captureDiff` /
  `materializeProbe`. The adapter spawns `argv[0]` with `argv.slice(1)`,
  `shell: false`, cwd forced to the request cwd, stdin closed, and reuses
  `command-executor.ts`'s discipline (settled-once, timer `unref`, EPIPE
  swallow). A timeout kills and refuses `replay_timeout`; a spawn error
  refuses `replay_unavailable`; stdout over the cap refuses
  `replay_output_too_large` - output is never truncated silently. The exit
  code comes from the close event (signal death yields `null`). The
  service passes `REPLAY_TIMEOUT_MS` (60_000) and
  `REPLAY_MAX_STDOUT_BYTES` (256 KiB) explicitly.
- **Matching is exit plus normalized stdout, nothing more.**
  `replayClaimsMatch` requires equal exit codes (null never matches) and
  byte-equal stdout after `normalizeProbePaths`, which replaces every
  `gentle-mcp-probe-<token>` segment with `gentle-mcp-probe-<probe>` - so
  output embedding the request-time probe path and the replay-time probe
  path compare equal, and nothing else is normalized. A mismatch refuses
  as `replay_mismatch` naming the claimed and actual exit codes, after
  disposal, storing nothing. The five `replay_*` codes extend the closed
  `PROBE_REFUSALS` set, carried by `ProbeTreeRefusedError` with the code
  as message prefix, mirroring the lens-execution refusals.
- **The prompt teaches the claim.** `composeRefutationPrompt` extends its
  output contract with the optional reproduction form
  (`"reproduction": {"argv": [...], "exitCode": 0, "stdout": "<exact stdout, keep it small>"}`),
  states that argv runs without a shell inside a fresh verified probe
  tree and is admitted only on exit+stdout match after probe-path
  normalization, and tells the refuter to prefer relative paths in
  command output.
- **The MCP surface is one optional field.** `review_relay_refute_submit`
  gains `reproduction: { argv: string[] (min 1), exitCode: int, stdout: string }`
  (Zod shape only; the domain validator remains the authority) and a
  description stating that a claimed reproduction is replayed server-side
  in a fresh probe tree, admitted only on exit+stdout match, argv without
  a shell.

## Trust

This tool makes the server execute one host-agent-recommended argv. That
sentence deserves to be read plainly, with its bounds: **no shell** (argv
array, `shell: false`), **cwd forced** to a fresh verified probe tree,
**fixed timeout** (60 s), **capped output** (256 KiB, refusal rather than
truncation), and the **probe disposed afterwards** whether the replay
matched, mismatched, or refused - so the executed command can touch only
a throwaway copy of the frozen candidate, never the project worktree.

The privilege question answers itself honestly: the MCP caller is the
user's own host agent, which already has local shell access and just ran
commands in a request-time probe tree to produce the claim. The server
adds no new capability to that caller; it adds *determinism and
evidence* - the claim is regenerated against the frozen bytes at submit
time and admitted only if the regeneration matches. What replay does
*not* do is authenticate the refuter's reasoning beyond that one
command: the `by`/`reason` still attest, and the domain rules (blocker
only, once, refuter differs from capturer, frozen citation) still govern
admission. A refuter that wants admission without a reproduction can
still submit one without - today's behaviour - so replay is a stronger
evidence path, not a new gate for the old one.

## Scope, honestly

One command, once, at submit. The replay proves that the claimed command
produces the claimed exit and stdout (modulo probe-path segments) against
the frozen candidate bytes in a fresh tree. It does not prove the
refuter ran that command at request time, does not sandbox the command
beyond the cwd/no-shell/timeout/output bounds above (the command runs
with the server process's privileges and could, in principle, reach
outside its cwd - the same trust posture as the lens command executor),
and does not store the reproduction as structured evidence: the
refutation reason is the record, bound by the existing refutation digest.

## Consequences

- A relayed refutation can now carry machine-checked evidence: the
  server itself regenerated the claimed stdout/exit from the frozen
  bytes, so an invented or stale reproduction refuses as
  `replay_mismatch` and stores nothing.
- Every replay failure mode is typed in the closed `PROBE_REFUSALS` set
  (`replay_malformed`, `replay_mismatch`, `replay_output_too_large`,
  `replay_unavailable`, `replay_timeout`) and leaves no probe tree
  behind; the recovery is to fix the claim and re-submit.
- The project worktree is still never written to, and the request-time
  probe tree is still never trusted at submit: each replay materializes
  anew from the hash-matched capture and disposes its tree in `finally`.

## Alternatives rejected

- **Trusting a claimed stdout hash.** An agent cannot reliably compute a
  sha256 by hand, so a hash claim would be fiction dressed as evidence.
  The claim carries the stdout itself (capped at 65_536 characters) and
  the server regenerates it; equality is checked on bytes, not hashes.
- **Shell-string commands.** A string invites injection and quoting
  drift across platforms. The claim is an argv array, spawned without a
  shell - the same discipline as every other adapter in this repo.
- **Storing structured reproduction evidence on the finding.** Persisting
  argv/stdout/exit on the finding would churn the stored shape and the
  verifier parity for every stored review, to record what the refutation
  reason plus the existing refutation digest already bind. The replay is
  an admission gate, not a new stored artifact.
- **Replaying in the request-time probe directory.** That tree was handed
  to the host agent and is agent-writable between the two stateless
  calls; a replay there would prove nothing about the frozen bytes. A
  fresh submit-time materialization, hash-verified against the captured
  manifest, is the only tree whose bytes the server can vouch for.
