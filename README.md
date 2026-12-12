# gentle-mcp

An engineering environment — memory, workflow, and evidence — built MCP-first
for Claude Code and OpenCode from day one.

This repository currently holds **Slice 4**: the registration/setup core,
the workflow surface, skills served over MCP, and lite review. The MCP
server exposes `health`, `project_init`, `setup_status`, the
evidence-gated task tools (`task_create`, `task_list`, `task_get`,
`task_transition`, `task_attach_evidence`), the lite review tools
(`review_start`, `review_capture`, `review_seal`, `review_ack`,
`review_get`, `review_list`), and the skill/context tools (`skills_list`,
`skills_get`, `context_get`) plus the SEP-2640 skills protocol surface
(`skills/list`, `skills/get`, `skill://` resources); injects a short
"always available" notice through each host's native channel; and keeps
per-project state — including workflow tasks and reviews — in
`.gentle-mcp/state.json` (see `docs/decisions/0002-json-state-store.md`,
`docs/decisions/0003-workflow-tasks.md`,
`docs/decisions/0004-skills-over-mcp.md`, and
`docs/decisions/0005-lite-review.md`). A CLI (`dist/cli.js`) registers
or removes gentle-mcp in a host's user config idempotently, prints project
context (`context`), and `setup opencode` also installs every canonical
skill (workflow and review). Memory is built on top of this setup core in
later slices.

## Prerequisites

- Node.js >= 22.18.0 (developed and verified on Node 24; the `.ts` test files rely on Node's default type stripping, stable from 22.18)
- npm

## Build and test

```sh
npm install
npm run build   # tsc: src/** -> dist/ (entrypoint: dist/index.js)
npm test        # build + full suite (domain, purity guard, stdio subprocess, both host envelopes)
```

## The server

`src/index.ts` serves the factory from `src/server/create-server.ts` over
stdio using MCP SDK v2 (`@modelcontextprotocol/server`). The business rules
live in the pure domain core (`src/domain/`): `getHealth()` returns
`{ "status": "ok", "service": "gentle-mcp" }`, `project-state.ts` owns the
per-project state shape, and `setup-plan.ts` owns the pure config
merge/remove plans. The boundary is enforced by
`tests/architecture/domain-purity.test.ts`, which fails if `src/domain/**`
imports anything beyond `node:` builtins or sibling domain files. Tools:
`health` (read-only), `project_init` (creates `.gentle-mcp/state.json` if
absent, idempotent), and `setup_status` (read-only; reports
`initialized=false` and creates nothing when the project was never
initialized).

Workflow tools: `task_create` (auto-initializes project state on first
use; title trimmed to 1..200 chars), `task_list` (summaries, optional
status filter), `task_get` (full task including evidence),
`task_transition`, and `task_attach_evidence`. The state machine is
evidence-gated: `pending → in_progress|cancelled`,
`in_progress → blocked|done|cancelled`, `blocked → in_progress|cancelled`;
`done`/`cancelled` are terminal, same-status transitions reject, and
`done` requires at least one attached evidence item first. Evidence is
append-only (`file` refs are sha256-hashed from disk, confined to the
project and capped at 10 MiB; `command`/`note` refs are hashed from their
text). A transition `reason` (max 500 chars) is stored as `lastReason`.
Domain/service errors return `isError: true` with
`structuredContent: { ok: false, error }`.

Review tools (lite review, ADR 0005): `review_start {projectPath?,
taskId?, baseRef?}` captures the working-tree diff against `baseRef`
(default `HEAD`) via `git diff --binary` plus untracked file contents,
fingerprints it as `diffSha256`, and returns a summary (status, hash,
changed files); it auto-initializes state and an optional `taskId` must
exist. `review_capture {reviewId, lens, severity, path?, line?, message}`
appends one finding (lens: risk/readability/reliability/resilience;
finding paths must be relative with no `..`). `review_seal {reviewId}`
requires at least one finding per lens and re-checks the fingerprint:
incomplete fails naming the missing lenses, a moved diff fails with
`review is stale: diff changed since capture` — start a new review then,
never edit findings. Any blocker yields verdict `changes_requested`,
otherwise `approved`. `review_ack {reviewId, by?}` records the outcome
only (it does not fix code or transition the linked task); `review_get`
returns the full review and `review_list {status?, taskId?}` summaries.
gentle-mcp's own `.gentle-mcp` state is excluded from the fingerprint, so
capturing findings never invalidates the review; ignored files are likewise
excluded via git's own rules (`ls-files --exclude-standard`), so they never
move the fingerprint. This is a
server-enforced state machine only — no candidate freeze, receipts, or
authority burn, and findings are self-reported (see ADR 0005).

Skills tools: `skills_list {projectPath?}` returns the served catalog —
canonical package skills (`skills/`) merged with project-local
`<projectPath>/.agents/skills/` — as `{name, description, uri, resources:
[{uri, digest, size}]}` entries (`digest` is `sha256:<hex>` of the file
bytes), with `ttlMs: 300000` and `cacheScope: "public"`. `skills_get
{name, projectPath?}` returns one entry or a structured `ok:false` error.
`context_get {projectPath?, maxTasks?, budgetChars?}` returns
`{initialized, openTasks, openReviews, openReviewsTotal, openReviewsTruncated, setups, skills}` (openReviews are
capturing/verdict_ready reviews, at most 10 listed with the full count in
`openReviewsTotal`, rendered as an `open reviews` section in
the text only when any exist) plus a compact deterministic
`text` rendering of the same (default budget 6000 chars, hard cap 20000;
`maxTasks` defaults to 10). All three are read-only. The same catalog is
also served on the wire: the server declares the
`io.modelcontextprotocol/skills` extension capability, answers the
`skills/list`/`skills/get` protocol methods, and serves
`skill://<name>/SKILL.md` and `skill://<name>/references/<file>` as
`text/markdown` resources. The protocol has no project path, so it serves
the catalog for the server process working directory; use the tools'
`projectPath` to select another project. A malformed skill (missing
`SKILL.md`, duplicate name, symlink/junction escape, over 512 files or
16 MiB) fails the load loudly as a tool/protocol error.

At `initialize`, the server advertises short `instructions` (< 2048 chars)
naming gentle-mcp and its always-available `health` tool, and pointing
multi-step work at `task_create` + evidence before `done`.

## Workflow skill

The canonical workflow skill lives in `skills/workflow/` (`SKILL.md` plus
`references/transitions.md`: the transition table and evidence rules). The
Claude Code plugin ships a byte-identical copy under
`plugins/claude-code/skills/workflow/` (enforced by test), and
`gentle-mcp setup opencode` copies the canonical files into
`<configDir>/skills/workflow`; `uninstall opencode` removes a copy only
when it is still byte-identical and reports a modified copy as kept. The
same canonical skill is also served live over MCP (tools, protocol methods,
and `skill://workflow/...` resources above), and projects can add their own
skills under `.agents/skills/<name>/` — they join the served catalog under
the same rules (frontmatter `name` must equal the directory name, `.md`
files only, confined reads).

## Review skill

The canonical review skill lives in `skills/review/` (`SKILL.md` plus
`references/lenses.md`: one short checklist per lens). Its procedure:
start the review BEFORE fixing code (the start captures the diff hash),
capture findings in four separate passes (risk, readability, reliability,
resilience), seal only when every lens is captured, restart as a new
review when the seal reports the diff moved — never edit findings — and
acknowledge last, since ack records the outcome and fixes nothing. Like
the workflow skill, it is byte-identical under
`plugins/claude-code/skills/review/` (the copy test now covers every
canonical skill generically), served live over MCP, and installed by
`setup opencode` together with the other canonical skills.

## How each host loads it

### Claude Code

The plugin envelope lives in `plugins/claude-code/`:

- `.claude-plugin/plugin.json` — plugin manifest (`gentle-mcp`).
- `.mcp.json` — registers the server as `node ${CLAUDE_PLUGIN_ROOT}/../../dist/index.js`
  (the plugin sits inside this repo, so the built entrypoint is two levels up).
- `hooks/hooks.json` + `hooks/session-start.mjs` — a Node SessionStart hook
  (no bash/jq) emitting `additionalContext` that names gentle-mcp and `health`,
  plus the project's `context` text (open tasks, served skills) obtained from
  `node <repo>/dist/cli.js context --project <cwd>` (5 s timeout). On any
  failure — missing build, bad project, timeout — it emits only the static
  notice and still exits 0, so the hook never fails the session.
- `skills/workflow/` and `skills/review/` — byte-identical copies of the
  canonical skills.

Build first (`npm run build`), then install `plugins/claude-code/` as a
Claude Code plugin (e.g. via `--plugin-dir` for a local smoke test).
**Limitation:** loading the Claude plugin package itself is manual - install
this repository as a Claude Code plugin/marketplace plugin; there is no
automatic plugin installer. `gentle-mcp setup claude` does something else: it
registers the MCP server directly in your Claude user config
(`~/.claude.json`, or `$CLAUDE_CONFIG_PATH`), independent of the plugin
package. The SessionStart hook only ships with the plugin package.

### OpenCode

`plugins/opencode/gentle-mcp.ts` is a standard OpenCode plugin, loaded from
this repo checkout. Prerequisite: build first (`npm run build`), so
`dist/index.js` exists. Two ways to load it: reference the plugin file from
your OpenCode config's `plugin` array (registration then derives the
entrypoint path from the plugin file's own location; the
`__GENTLE_MCP_ENTRYPOINT__` token stays intact and the fallback applies), or
run `gentle-mcp setup opencode`, which copies the plugin into your plugins
directory with the absolute entrypoint substituted for that token.

The plugin registers the MCP server itself: its `config` hook writes a
`gentle-mcp` entry into `config.mcp` (`type: "local"`, enabled,
`node <absolute path to this repo's dist/index.js>`), so no separate OpenCode
MCP configuration is needed. Its
`experimental.chat.system.transform` hook additionally appends
`GENTLE_MCP_INSTRUCTIONS` to the system prompt of every session, so the
model always knows the `health` tool is available — and, once the `config`
hook has run, that tool genuinely exists. The instructions also name
`skills_list` and `context_get`.

## Setup CLI

After `npm run build`, `node dist/cli.js` manages the registration:

```sh
node dist/cli.js setup claude      # merge our MCP entry into the Claude user config
node dist/cli.js setup opencode    # merge into the OpenCode config + copy the plugin
node dist/cli.js uninstall claude  # remove only our entry
node dist/cli.js uninstall opencode
node dist/cli.js status            # report project initialization + host records
node dist/cli.js context           # print project context text (open tasks, skills)
node dist/cli.js context --json    # same, as structured JSON; --max-tasks N caps open tasks
```

Flags: `--project DIR` (default: current directory), `--config FILE`,
`--plugins-dir DIR`, `--entrypoint FILE` (default: this build's
`dist/index.js`), `--dry-run`. The defaults are `~/.claude.json` (or
`$CLAUDE_CONFIG_PATH`) for Claude and `~/.config/opencode/opencode.json` (or
`$OPENCODE_CONFIG`) plus `~/.config/opencode/plugins` for OpenCode.

Behavior, all covered by `tests/setup/cli.test.ts` with explicit temp paths:

- **Idempotent.** Setup merges only our key (`mcpServers.gentle-mcp` for
  Claude, `mcp.gentle-mcp` for OpenCode); unrelated keys and other servers
  survive. A second identical setup writes nothing and creates no new backup.
- **Backup.** Before rewriting a changed config, the previous bytes are
  copied to `<config>.bak-<timestamp>`. Writes are atomic (temp file +
  rename, 2-space JSON with a trailing newline).
- **Invalid config aborts.** Unparseable JSON config = error, file untouched,
  no backup, no state written.
- **Verified, or rolled back.** After writing, setup spawns the entrypoint
  and proves `initialize` + `tools/list` over stdio. On failure the original
  config bytes (and copied plugin) are restored and the command exits 1 with
  `gentle-mcp: <message>` on stderr. Only a verified setup records the host
  in `.gentle-mcp/state.json`.
- **OpenCode plugin copy.** `setup opencode` also copies
  `plugins/opencode/gentle-mcp.ts` into the plugins dir with the absolute
  entrypoint substituted for the `__GENTLE_MCP_ENTRYPOINT__` token.
  `uninstall opencode` removes that copy only if it still embeds our
  entrypoint; a modified/foreign file is left in place and reported as kept.
- **Skill copies (OpenCode).** `setup opencode` also copies every canonical
  skill under `skills/` (each `SKILL.md` + `references/` files — currently
  `workflow` and `review`) byte-for-byte into `<configDir>/skills/<name>/`
  (or under the `skillsDir` setup option, which denotes the skills root). `uninstall opencode` removes each skill copy only as a
  whole when every file of that skill is still byte-identical to canonical;
  if any file of a skill differs, that skill's files are all left in place
  (other untouched skills are still removed). Results report
  `skillsRemoved`/`skillsKept` name lists plus the backward-compatible
  `workflowSkillRemoved`/`workflowSkillKept` booleans.
- **Uninstall** removes only our config entry and our host record from state
  (never creates state); uninstalling an absent registration is a no-op
  success.
- **`--dry-run`** reports what would change and writes nothing: no config
  change, no backup, no plugin copy, no skill copy, no state.

## Honest limitations

- **Real-host smoke is still pending.** The automated suite proves the wire
  protocol and both plugin envelopes (including executing the Claude hook
  and driving the OpenCode transform), but nobody has yet loaded the plugins
  in a genuine Claude Code / OpenCode session and called `health` there.
  That is a named human gate (`docs/birth-decisions.md`, decision 8).
- Memory features do not exist yet - they are deliberately not stubbed,
  faked, or silently degraded. Workflow tasks with evidence gating now
  exist (above); memory builds on this setup core in a later slice.
- The Claude plugin package load is manual/marketplace from this repo (see
  the Claude Code section); `setup claude` registers only the MCP server in
  the user config and does not install the plugin or its SessionStart hook.
- stdio transport only; no HTTP endpoint, no auth (local child process,
  owned by the host).
- The platform refuses arbitrary shell, network egress and telemetry
  (decision 11).
- The `skills/list`/`skills/get` protocol surface serves the catalog for
  the server process working directory (the protocol carries no project
  path); per-project selection is available through the `skills_list` /
  `skills_get` / `context_get` tools. The extension emits
  `ttlMs`/`cacheScope` only on modern (>= 2026-07-28) protocol revisions;
  the tools always carry them.

## Decisions

- `docs/birth-decisions.md` — the twelve birth decisions for this project.
- `docs/decisions/0001-typescript-mcp-first.md` - ADR: TypeScript, MCP SDK
  v2, pure domain core, and how each is enforced.
- `docs/decisions/0002-json-state-store.md` - ADR: per-project state as a
  JSON file behind a port, not SQLite yet, and how each is enforced.
- `docs/decisions/0003-workflow-tasks.md` - ADR: workflow tasks with an
  evidence-gated state machine, the additive `tasks` state field, and the
  skill copies for both hosts.
- `docs/decisions/0004-skills-over-mcp.md` - ADR: the skill catalog served
  over MCP (tools, SEP-2640 protocol extension, `skill://` resources), the
  CLI `context` command, and SessionStart context injection with static
  fallback.
- `docs/decisions/0005-lite-review.md` - ADR: lite review with diff
  capture, four lenses, a deterministic verdict and acknowledgement — a
  server-enforced state machine only, with no freeze/authority/burn
  guarantees — plus the generalized setup skill copy.
