# 0008 - Register CodeGraph and Context7 in setup

## Context

Setup already registers two servers in one transaction: gentle-mcp
itself and, optionally, Engram. gentle-ai additionally registers
CodeGraph and Context7, which are the other two servers its agents
rely on daily. Our setup should offer the same without growing a
special case per server.

## Decision

- `--register-codegraph` merges a `codegraph` entry (stdio) into the
  same single-backup config plan and verifies it over stdio
  `initialize` + `tools/list` requiring a `codegraph_*` tool. The
  command defaults to the resolved `codegraph` binary plus
  `serve --mcp`; `--codegraph-bin "<template>"` overrides it. An
  unresolvable binary fails before any write, like Engram.
- `--register-context7` merges a remote entry (`http` for Claude,
  `remote` for OpenCode) pointing at `https://mcp.context7.com/mcp`
  by default (`--context7-url` overrides) and verifies it over
  Streamable HTTP: `initialize`, `notifications/initialized`, then
  `tools/list` must contain `resolve-library-id`. Responses may be
  plain JSON or SSE-framed; both are parsed.
- Both follow the Engram ownership rules exactly: recorded in state
  (`setups.<host>.codegraph` / `.context7`) only after verification,
  preserved by later plain setups, removed by uninstall only when
  recorded (hand-added entries survive), and rolled back with the
  whole transaction on any failure. Dry-run plans them and writes
  nothing.
- Local (stdio) Context7 via `npx` is deliberately not offered: the
  hosted endpoint needs no local binary, no startup latency, and no
  version to pin.

## Alternatives

- Registering CodeGraph's index or running `codegraph init` for the
  user: rejected — indexing is the user's decision, and the server
  answers per project via `projectPath`.
- A generic `--register-server name=template` escape hatch: rejected
  for now; two named servers with verification semantics are clearer
  than an untyped registry, and the merge/verify helpers they share
  make a third server a small addition.

## Consequences

- Seeking code context and current docs stop being manual config steps.
- Context7 verification needs outbound network; in offline
  environments it fails the setup loudly and rolls back (use
  `--skip`-style opt-out by simply not passing the flag).

## Enforcement

- `tests/setup/cli.test.ts` pins both registrations, both entries'
  shapes, rollback on verify failure, conditional uninstall, and
  dry-run with a fake CodeGraph and a fake Context7 HTTP endpoint.
- `tests/domain/project-state.test.ts` coverage via the CLI suite pins
  persisted record validation for both new records.
