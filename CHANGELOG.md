# Changelog

All notable changes to gentle-mcp are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.3.0] - 2026-12-15

Prepared in git; npm publication rides the tag — only 1.0.0 has been
published to npm so far, and pushing the `v1.3.0` tag later runs the
trusted-publishing workflow (OIDC, no stored token).

- **Review execution engine:** one lens now executes over the frozen
  candidate and its result is admitted or rejected (ADR 0031), with
  `GENTLE_MCP_LENS_EXECUTOR` parsed as a command line and proven over
  stdio; a lens can instead be relayed to the host agent (ADR 0032),
  and the whole frozen lens plan executes in one call — concurrently,
  batched on the relay transport (ADR 0036).
- **Refutation, strengthened:** a blocker refutation can be relayed to
  the host agent (ADR 0033); the frozen candidate is materialized into
  a verified probe tree for refutation (ADR 0034); and one refuter
  command replays server-side in a fresh probe tree, admitted only on
  exit-code and stdout match (ADR 0035).
- **Review integrity bindings:** superseding a review declares a
  recovery disposition (ADR 0027); the policy content and its hash are
  frozen into every review (ADR 0028); both evidence verifiers are
  pinned to one shared corpus (ADR 0029); and a lineage generation
  counter is frozen into every review (ADR 0030).
- **Provider-bound capture:** each lens can be captured through a
  provider-bound executor — Claude (ADR 0039), Codex (ADR 0042) and
  Pi (ADR 0046) — and admitted through the same shared tail as every
  other capture path.
- **Contracts:** the review integration surface is published as
  versioned JSON contracts generated from the registered zod schemas
  — deterministic, byte-drift-gated, with a per-file sha256 manifest
  (ADR 0037). The contract version (1.2.0) is its own axis and does
  not move with the package version; the `contracts/` set now ships
  in the npm package.
- **Install lifecycle:** setup records a SHA-256 ownership ledger and
  uninstall refuses user-modified bytes (ADR 0038); managed backups
  are retained under a bounded retention policy and restorable on
  demand (ADR 0040); and an npm-registry update check runs behind a
  cooldown, applying only on explicit request (ADR 0041).
- **Hosts, skills and TUI:** per-host adapters with capability
  manifests for Claude Code and OpenCode (ADR 0043); a project skill
  registry index generated from the catalogued skills (ADR 0044);
  and read-only TUI screens for tasks and reviews with evidence and
  verdict state (ADR 0045).
- **Quality machinery:** the suite fails on new dead code against a
  frozen ratchet baseline (ADR 0047).

## [1.2.0] - 2026-12-14

Git-tagged release; npm publication is pending the trusted-publisher
configuration (pushing the tag later runs the publish workflow).

- **Review mode switch:** receipt-driven review is now user-owned with a
  global and a per-clone scope (any off wins, failures fail closed, on by
  default); writes are CLI-only, the MCP tool is read-only status, and
  the delivery gate reports `disabled/unmanaged` while off (ADR 0016).
- **Review recovery:** `review_abandon` and pristine-only
  `review_invalidate` release stuck reviews terminally with a required
  reason; approved receipts are never touched (ADR 0017).
- **Typed consent:** consent names the exact candidate `diffSha256` and
  refusals return the full typed envelope in `structuredContent`
  (ADR 0018, superseding the boolean of ADR 0013).
- **Named delivery gates:** `gate --gate post-apply|pre-commit|pre-push|
  pre-pr|release`, with `--base` required for the long-lived-ref moments
  (ADR 0019).
- **Correction budgets:** a validator-context guard (ADR 0020) plus the
  `floor_two` budget derived from the original changed lines, frozen at
  start and measured against a correction-start snapshot (ADR 0024).
- **Agent lens selection and escalation:** the agent names 1–4 lenses
  with a bounded reason, frozen at start; the medium default is one
  focus lens (ADR 0021). An agent may also escalate any candidate to
  high by citing one item of the shared high-risk list, frozen before
  lenses and consent (ADR 0023).
- **Artifact admission:** captured findings bind to frozen artifact
  subjects with canonical digests verified at capture, typed refusal
  codes, and refuter independence from the capturer (ADR 0022).
- **STATUS negotiation:** `review_status` derives the sole next
  transition (execute/collect/stop) with typed reason codes from
  state; every review mutation requires the derived revision (CAS
  over the evidence-chain length) (ADR 0025, ADR 0026).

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

Real-host smoke is partially proven live, not done: Pi connected
(`pi mcp list`), an OpenCode session called `health`, and `claude mcp list`
connected from a project `.mcp.json`. Still manual: plugin-envelope loading
in a genuine Claude Code / OpenCode session, live provider captures, and
OpenCode tool-restriction. It remains the manual gate in `README.md` (and
`docs/birth-decisions.md`, decision 8) and is not claimed as done by this
release.
