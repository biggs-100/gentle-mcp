# 0007 - Done requires file evidence

## Context

ADR-0003 gated `done` on any evidence item. A review showed a single
`note` — or a `command` whose stored hash covers only the command text —
satisfies that gate, so `done` could be reached on the agent's own
assertion with nothing an auditor can recompute. Only `file` evidence
binds a sha256 to bytes on disk inside the project.

## Decision

- `done` requires at least one `file` evidence item. `command` and `note`
  evidence remain attachable at any non-terminal status but never satisfy
  the gate alone. The pinned error is
  `cannot transition task to done without file evidence`.
- `command` evidence gains an optional `output` input: when present, its
  sha256 is stored as `outputSha256` alongside the hash of the command
  text. `output` is rejected for other kinds and capped at 1,000,000
  characters. This records what the command claimed to print; it still
  does not self-verify, which is why it cannot satisfy the gate.
- Setup transactions are all-or-nothing across config, plugin, skills,
  and the state record: the state save now runs inside the same try as
  verification, with the same rollback on any failure.
- Windows `.cmd`/`.bat` command shims are spawned through `cmd.exe`
  during verification instead of failing with EINVAL.

## Alternatives

- Requiring file evidence only for tasks with a requirement id: rejected,
  `done` semantics should not depend on optional metadata.
- Verifying command evidence by re-running the command: rejected — the
  server must never execute agent-supplied commands.
- Counting `command` evidence with `output` as satisfying: rejected —
  the output text is still agent-supplied, however it is hashed.

## Consequences

- Existing flows that attached only a note before `done` now need a real
  file (the changed artifact or a log file written into the project).
- Persisted evidence gains an optional `outputSha256` field; older state
  files without it load unchanged.

## Enforcement

- `tests/domain/task.test.ts` pins the gate matrix (note-only and
  command-only rejection, file acceptance).
- `tests/mcp/server.test.ts` pins the stdio flow and output hashing.
- `tests/setup/cli.test.ts` pins save-failure rollback and .cmd shim
  verification on Windows.
