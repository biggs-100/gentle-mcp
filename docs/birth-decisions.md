# Birth decisions — gentle-mcp

The twelve decisions that had to exist before the first file. Each line is the
answer for this project, not a placeholder.

| # | Decision | Answer |
| --- | --- | --- |
| 1 | Artifacts language | English everywhere: code, comments, tests, docs, commits, UI copy. One answer, no mixing. |
| 2 | Runtime envelope | Offline-first, local MCP server over stdio. Node >= 22.18.0 (no single binary, no recurring cost; 22.18 is the floor for default `.ts` type stripping in tests). The host launches one `node dist/index.js` process per session; the only platform-specific surface is path expansion via `${CLAUDE_PLUGIN_ROOT}` in the Claude envelope. |
| 3 | Write vs read validation | Split on purpose. Writes (future) validate at the adapter boundary (zod input schemas), then domain invariants reject; a rejected write mutates nothing. Reads validate nothing on the way in beyond the schema and never mutate; they return derived DTOs. In this spike the only tool is a read (`health`), so the write rule is recorded, not yet exercised. |
| 4 | Irreversible effects & idempotency | None in v1: `health` is read-only and idempotent. Rule for every future effect: mint an opaque handle before performing it, persist handle → result, and a replay with the same handle returns the stored result instead of repeating the effect. |
| 5 | Background work | None. No daemon, timers, pollers or queues. The server lives for the host session and exits when stdin reaches EOF; the operator sees exactly the host's MCP server log (banner on stderr). |
| 6 | Derived artifacts | `dist/` (tsc output, entrypoint `dist/index.js`) and `node_modules/` (from `package-lock.json`) are derived, gitignored, and regenerated — never hand-edited, never identity-bearing. Their identity is "the build of this tree"; rebuilding overwrites in place, which is safe because nothing serves from a partially written tree in v1. |
| 7 | Screens | None in v1. There is no UI surface to inventory; "tested" means the wire protocol and the host envelopes, proven by `tests/mcp/server.test.ts`. |
| 8 | Human gates | Real-host smoke: load the Claude Code plugin (`/plugin` install of `plugins/claude-code`) and the OpenCode plugin in a genuine session and confirm the `health` tool is listed and callable. No agent closes this gate; it stays named and pending until a human runs it. |
| 9 | Review load | ~400 authored lines per slice, excluding generated output (`package-lock.json`, `dist/`, `node_modules/`). One task-doc step per slice; chain slices when a step would exceed the budget. |
| 10 | Documents shape | `brief.md` (vision/fence), `odd/tasks/<feature>.md` (plan + history + residual), `docs/birth-decisions.md` (this file), `docs/decisions/` (ADRs), `README.md` (operator entrypoint). Residual risks and open questions live in the task doc, not in chat. |
| 11 | What the platform refuses | Arbitrary shell execution, network egress, telemetry, and silent degradation. Failures surface as tool errors or a non-zero exit; a host that cannot reach the server sees the error, never a fabricated success. |
| 12 | End-to-end proof command | `npm test` — builds with `tsc` and runs the full suite, including the stdio subprocess test against the built entrypoint and both host-envelope tests. |
