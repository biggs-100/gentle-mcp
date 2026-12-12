# Birth decisions — gentle-mcp

The twelve decisions that had to exist before the first file. Each line is the
answer for this project, not a placeholder.

| # | Decision | Answer |
| --- | --- | --- |
| 1 | Artifacts language | English everywhere: code, comments, tests, docs, commits, UI copy. One answer, no mixing. |
| 2 | Runtime envelope | Offline-first, local MCP server over stdio. Node >= 22.18.0 (no single binary, no recurring cost; 22.18 is the floor for default `.ts` type stripping in tests). The host launches one `node dist/index.js` process per session; the only platform-specific surface is path expansion via `${CLAUDE_PLUGIN_ROOT}` in the Claude envelope. |
| 3 | Write vs read validation | Split on purpose. Writes (`project_init`, the `task_*` tools, setup CLI) validate at the adapter boundary (zod input schemas), then domain invariants reject (task transitions, the evidence gate); a rejected write mutates nothing because the domain runs before the store saves. Reads (`health`, `setup_status`, `task_list`, `task_get`) validate beyond the schema nothing, never mutate, and return derived DTOs. |
| 4 | Irreversible effects & idempotency | Reads are idempotent. Writes persist a complete validated state through the store before returning, so a result the caller saw is always in `.gentle-mcp/state.json`; `project_init` and setup are idempotent, while each `task_create` mints a fresh opaque id (a replay creates a new task, never a duplicate effect under the same handle). |
| 5 | Background work | None. No daemon, timers, pollers or queues. The server lives for the host session and exits when stdin reaches EOF; the operator sees exactly the host's MCP server log (banner on stderr). |
| 6 | Derived artifacts | `dist/` (tsc output, entrypoint `dist/index.js`) and `node_modules/` (from `package-lock.json`) are derived, gitignored, and regenerated — never hand-edited, never identity-bearing. Their identity is "the build of this tree"; rebuilding overwrites in place, which is safe because nothing serves from a partially written tree in v1. |
| 7 | Screens | None in v1. There is no UI surface to inventory; "tested" means the wire protocol and the host envelopes, proven by `tests/mcp/server.test.ts`. |
| 8 | Human gates | Real-host smoke: load the Claude Code plugin (`/plugin` install of `plugins/claude-code`) and the OpenCode plugin in a genuine session and confirm the `health` tool is listed and callable. No agent closes this gate; it stays named and pending until a human runs it. |
| 9 | Review load | ~400 authored lines per slice, excluding generated output (`package-lock.json`, `dist/`, `node_modules/`). One task-doc step per slice; chain slices when a step would exceed the budget. |
| 10 | Documents shape | `brief.md` (vision/fence), `odd/tasks/<feature>.md` (plan + history + residual), `docs/birth-decisions.md` (this file), `docs/decisions/` (ADRs), `README.md` (operator entrypoint). Residual risks and open questions live in the task doc, not in chat. |
| 11 | What the platform refuses | Arbitrary shell execution (a `command` evidence ref is hashed as text, never run), network egress, telemetry, silent degradation, and evidence files outside the project root (10 MiB cap, symlink-escape rejected). Failures surface as tool errors or a non-zero exit; a host that cannot reach the server sees the error, never a fabricated success. |
| 12 | End-to-end proof command | `npm test` — builds with `tsc` and runs the full suite, including the stdio subprocess tests against the built entrypoint (health, project tools, the evidence-gated task flow), both host-envelope tests, and the workflow-skill byte-identity/copy tests. |
