# Changelog

All notable changes to gentle-mcp are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.1.0] - 2026-12-13

- **State lock:** project state is locked across processes, so two hosts
  cannot lose updates.
- **Setup registration:** the Engram host plugin is installed during
  registration, and CodeGraph and Context7 can be registered alongside
  Engram with the same verified, rollback-safe transaction.
- **Skills and prompts:** canonical `testing`, `commits` and `slices`
  skills, plus the `workflow-start`, `review-session` and `context-brief`
  MCP prompts.
- **Review, RDD slices:** candidates freeze with a per-file snapshot
  manifest (ADR 0009); reviews carry a hash-linked evidence chain and
  acknowledgement burns authority on approved verdicts only (ADR 0010);
  a `changes_requested` review gets one bounded correction round,
  validated against the frozen manifest (ADR 0011); blocker findings can
  be refuted with frozen-snapshot citations and are then excluded from
  the verdict (ADR 0012).
- **Releases:** npm publishes run through GitHub Actions trusted
  publishing (OIDC), with no long-lived token.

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
