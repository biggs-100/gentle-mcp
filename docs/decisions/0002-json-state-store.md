# ADR 0002 - Per-project state in a JSON file, not SQLite (yet)

## Context

Slice 1 adds `project_init` / `setup_status` tools and a `setup` CLI. Both
need per-project state: when the project was first initialized, and which
hosts (Claude Code, OpenCode) have been registered, with which config path,
entrypoint and timestamp. The state must be:

- created idempotently (`project_init` on an initialized project returns the
  existing state, including its original `createdAt`);
- readable read-only (`setup_status` before init reports `initialized=false`
  and creates nothing);
- written atomically, so a killed process never leaves half a state file;
- corrupted-state safe: invalid JSON on load is a loud error, never a silent
  reset to a fresh state (a reset would forget prior host registrations).

## Decision

Store state as one JSON file per project at `<project>/.gentle-mcp/state.json`:

```json
{
  "schemaVersion": 1,
  "project": { "rootPath": "...", "name": "..." },
  "createdAt": "<ISO timestamp>",
  "setups": {
    "claude":   { "configPath": "...", "entrypoint": "...", "registeredAt": "..." },
    "opencode": { "configPath": "...", "entrypoint": "...", "registeredAt": "..." }
  }
}
```

- The shape, `initialState`, `withSetup` / `withoutSetup` and validation live
  in the pure domain core (`src/domain/project-state.ts`, stdlib-only).
- Persistence sits behind the `StateStore` port (`src/ports/state-store.ts`);
  the only adapter is `JsonStateStore` (`src/adapters/json-state-store.ts`),
  confined under `<project>/.gentle-mcp/`, refusing nonexistent or
  non-directory project roots.
- Saves are atomic: write a temp file in the same directory, then rename.
  Load parses and validates; invalid JSON or an unsupported `schemaVersion`
  throws.

## Alternatives considered

- **SQLite (via `node:sqlite`).** Rejected for now, not forever: Slice 1
  state is a handful of scalars per host - no queries, no relations, no
  concurrent writers. A database file would add a binary artifact to every
  project directory and a second failure surface (WAL sidecars, locking)
  before there is a workload that needs it. The port isolates the choice:
  swapping the adapter later does not touch the domain or the tools.
- **State in the host user config.** Rejected: registrations are per-project
  facts (which entrypoint, when), and `setup_status` must answer without
  touching either host's config. Host configs stay host-owned; we only merge
  our own key into them.
- **No state file; derive status from host configs.** Rejected: it cannot
  answer "initialized?" or "registered when, from where?" once a user removes
  an entry by hand, and it couples a read-only status call to parsing two
  foreign config formats.

## Consequences

- One human-readable file per project; deleting `.gentle-mcp/` fully
  un-initializes a project (host configs are untouched by that and are
  managed by `uninstall`, not by state).
- Concurrent writers are last-writer-wins per whole file. Acceptable today:
  one CLI/server process per project in practice, and every save is a
  complete validated document, never an incremental edit.
- If a future slice needs history, queries or multi-writer safety, the move
  is adapter-local: keep the port and the domain shape, replace
  `JsonStateStore` (or add a second adapter), and bump `schemaVersion`.

## Enforcement

- Domain purity guard (`tests/architecture/domain-purity.test.ts`) keeps the
  state rules stdlib-only.
- `tests/domain/project-state.test.ts` pins immutability and validation.
- `tests/setup/cli.test.ts` (JSON state store adapter suite) pins the
  save/load roundtrip, no temp file left behind, invalid-JSON throws, and
  nonexistent-root refusal; the MCP stdio tests pin `project_init`
  idempotency (`createdAt` stable) and `setup_status` creating nothing.
