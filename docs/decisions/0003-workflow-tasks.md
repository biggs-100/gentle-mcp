# ADR 0003 - Workflow tasks with an evidence-gated state machine

## Context

Slice 2 adds the workflow surface: engineering work is tracked as tasks
whose completion must be backed by verifiable evidence, not by an agent's
assertion. The tools must run identically on Claude Code and OpenCode over
one MCP server, and the usage guidance must ship as a skill in both hosts.

## Decision

- **Pure domain aggregate** (`src/domain/task.ts`, stdlib-only): a task has
  `id`, `title`, optional `requirement`, `status`, append-only `evidence`,
  timestamps, and an optional `lastReason`. Transitions:
  `pending -> in_progress|cancelled`, `in_progress -> blocked|done|cancelled`,
  `blocked -> in_progress|cancelled`; `done`/`cancelled` are terminal and a
  same-status transition is invalid. `done` requires at least one evidence
  item. Evidence (`file|command|note`, each with a sha256 of its ref or
  bytes) attaches only to non-terminal tasks and cannot be removed.
- **State shape**: project state gains `tasks: Task[]`. No `schemaVersion`
  bump: the field is additive, older state files without `tasks` load as
  `[]`, and wrong-typed entries are rejected by `parseProjectState`.
- **Evidence adapter** (`src/adapters/evidence.ts`): `hashFile` resolves a
  ref against the project root, rejects absolute paths outside the project,
  lexical `../` escapes and symlink escapes (realpath confinement), rejects
  directories and files over 10 MiB, and returns the sha256 hex. Contents
  never leave the function.
- **Service + tools** (`src/server/tasks.ts`, `src/server/create-server.ts`):
  mutations load through the `StateStore` port, apply pure domain rules, and
  save the whole validated document. `task_create` auto-initializes state on
  first use. Tools: `task_create`, `task_list`, `task_get`,
  `task_transition` (optional reason stored as `lastReason`, max 500 chars),
  `task_attach_evidence`. Errors return `isError: true` with
  `structuredContent: { ok: false, error }`; successes carry `ok: true`.
- **Skill distribution**: the canonical workflow skill lives in
  `skills/workflow/` (`SKILL.md` + `references/transitions.md`). The Claude
  plugin carries a byte-identical copy under
  `plugins/claude-code/skills/workflow/`. `setup opencode` copies the
  canonical files to `<configDir>/skills/workflow` (overridable via the
  `skillsDir` option); `uninstall opencode` removes a copy only when it is
  still byte-identical to canonical and reports a modified copy as kept.

## Alternatives considered

- **Free-form status strings with client-side discipline.** Rejected: the
  evidence gate is the product's core claim. If `done` without evidence is
  merely discouraged, nothing verifies it.
- **A separate tasks file (`.gentle-mcp/tasks.json`).** Rejected for now:
  one validated document per project keeps the existing atomic-save story,
  and the additive field is back-compatible. The state-store port still
  isolates the choice if tasks ever outgrow the file.
- **Mounting the skill only through each host's plugin mechanism.**
  Rejected for OpenCode: setup already copies the plugin file there, so
  copying the skill alongside it keeps one proven distribution path and one
  byte-identical uninstall rule for both artifacts.

## Consequences

- A task transition to `done` is now a checked claim: it either carries
  evidence (with hashes an auditor can recompute) or the server rejects it.
- State files grow with task history; evidence is append-only, so a long
  project accumulates tasks. Accepted at this scale; see ADR 0002 on the
  adapter-local escape hatch.
- Two skill copies must stay byte-identical; a test, not a convention,
  enforces it.

## Enforcement

- `tests/domain/task.test.ts` pins the transition matrix, the evidence
  gate, title/reason validation, known hash vectors, old-state loading,
  and the evidence adapter's confinement rules.
- `tests/architecture/domain-purity.test.ts` keeps `src/domain/task.ts`
  stdlib-only.
- `tests/mcp/server.test.ts` drives the full stdio flow (create ->
  in_progress -> done-without-evidence rejected -> attach -> done) and
  asserts canonical == Claude plugin copy bytes.
- `tests/setup/cli.test.ts` asserts `setup opencode` copies the skill
  byte-identically (including the `skillsDir` override), dry-run copies
  nothing, and uninstall removes identical copies while keeping modified
  ones.
