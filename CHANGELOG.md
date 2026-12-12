# Changelog

All notable changes to gentle-mcp are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.0.0] - 2026-12-12

First release: an engineering environment — memory, workflow, and evidence —
built MCP-first for Claude Code and OpenCode.

- **Slice 0 — spike:** MCP server registration and the short always-on
  `health` notice injected through each host's native channel.
- **Slice 1 — setup core:** idempotent, verified, rollback-safe registration
  in the Claude Code and OpenCode user configs, per-project JSON state, and
  the `dist/cli.js` setup/uninstall/status CLI.
- **Slice 2 — workflow:** evidence-gated tasks (`task_create`, transitions,
  `task_attach_evidence`) with the canonical `workflow` skill.
- **Slice 3 — skills over MCP:** the skill catalog served as tools, the
  SEP-2640 `skills/list`/`skills/get` protocol surface, `skill://`
  resources, `context_get`, and SessionStart context injection.
- **Slice 4 — lite review:** diff-fingerprint review through four lenses
  with a deterministic verdict and acknowledgement, plus the canonical
  `review` skill — a server-enforced state machine, explicitly without
  candidate freeze, receipts, or authority burn (ADR 0005).
- **Slice 5 — Engram, evals, distribution:** `setup --register-engram`
  registers the separately installed Engram MCP server in the same
  single-backup transaction (verified via `mem_save`, recorded in state,
  removed on uninstall only when recorded); offline skill-triggering evals
  (`npm run eval:skills`, an honestly labeled description-routing proxy —
  not a live-model eval); npm package and Claude Code marketplace
  distribution at version 1.0.0 (ADR 0006).

### Honest pending item

Real-host smoke is still a manual gate: nobody has yet loaded the plugins
in a genuine Claude Code / OpenCode session and called `health` there.
It is listed as the remaining manual gate in `README.md` (and
`docs/birth-decisions.md`, decision 8) and is not claimed as done by this
release.
