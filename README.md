# gentle-mcp

An engineering environment — memory, workflow, and evidence — built MCP-first
for Claude Code, OpenCode, and Pi.

This repository holds **v1.0.0 (Slice 5)**: the registration/setup core,
the workflow surface, skills served over MCP, lite review, Engram
registration, offline skill-triggering evals, and npm/marketplace
distribution. The MCP
server exposes `health`, `project_init`, `setup_status`, the
evidence-gated task tools (`task_create`, `task_list`, `task_get`,
`task_transition`, `task_attach_evidence`), the lite review tools
(`review_start`, `review_assess`, `review_coverage`, `review_mode`, `review_status`, `review_capture`, `review_refute`, `review_seal`,
`review_correction_start`, `review_finding_addressed`,
`review_correction_validate`, `review_ack`, `review_get`, `review_list`), and the skill/context tools (`skills_list`,
`skills_get`, `context_get`) plus the SEP-2640 skills protocol surface
(`skills/list`, `skills/get`, `skill://` resources); injects a short
"always available" notice through each host's native channel; and keeps
per-project state — including workflow tasks and reviews — in
`.gentle-mcp/state.json` (see `docs/decisions/0002-json-state-store.md`,
`docs/decisions/0003-workflow-tasks.md`,
`docs/decisions/0004-skills-over-mcp.md`,
`docs/decisions/0005-lite-review.md`, and
`docs/decisions/0006-engram-and-distribution.md`). A CLI (`dist/cli.js`) registers
or removes gentle-mcp in a host's user config idempotently, prints project
context (`context`), and `setup opencode` also installs every canonical
skill (workflow, review, testing, commits, slices). The server also
registers three MCP prompts (`workflow-start`, `review-session`,
`context-brief`). `setup --register-engram` additionally
registers the separately installed Engram MCP server — the memory provider
(`mem_save`/`mem_search`) — in the same single-backup transaction.

## Prerequisites

- Node.js >= 22.18.0 (developed and verified on Node 24; the `.ts` test files rely on Node's default type stripping, stable from 22.18)
- npm
- Engram (only for `--register-engram`): the `engram` binary on PATH (its MCP entry is `engram mcp`), or pass `--engram-bin` with a full command template. Tests never use the real binary — they pass a fake through `--engram-bin`.

## Build and test

```sh
npm install
npm run build   # tsc: src/** -> dist/ (entrypoint: dist/index.js)
npm run build:plugin   # esbuild: src/index.ts -> plugins/claude-code/server-bundle.mjs (committed marketplace bundle)
npm test        # build + full suite (domain, purity guard, stdio subprocess, both host envelopes, engram setup, eval gate, pack/marketplace)
npm run eval:skills   # offline skill-triggering proxy over evals/skill-triggering.json (not a live-model eval)
npm pack --dry-run    # preview the published file list (dist, plugins, skills, README, LICENSE)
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
`done` requires at least one `file` evidence item first (ADR 0007);
`command`/`note` evidence alone never satisfies the gate. Evidence is
append-only (`file` refs are sha256-hashed from disk, confined to the
project and capped at 10 MiB; `command`/`note` refs are hashed from their
text, and `command` evidence may carry `output` whose sha256 is stored
as `outputSha256`). A transition `reason` (max 500 chars) is stored as `lastReason`.
Domain/service errors return `isError: true` with
`structuredContent: { ok: false, error }`.

Review tools (lite review, ADR 0005): `review_start {projectPath?,
taskId?, baseRef?}` captures the working-tree diff against `baseRef`
(default `HEAD`) via `git diff --binary` plus untracked file contents,
fingerprints it as `diffSha256`, and freezes a per-file manifest
(`frozenFiles`: sha256, size, line count per changed file; an unreadable
changed file is never frozen as deleted and the capture fails instead — git
may report the read failure first, before the manifest — and a file above the
8 MiB diff cap fails rather than blocking); it returns a
summary and auto-initializes state; an optional `taskId` must exist.
Before starting, `review_assess {projectPath?, baseRef?}` previews the
candidate without writing anything: it returns `tier`
(passive/medium/high), the `reasons` that drove it, the `requiredLenses`
plan, `filesChangedCount` and `diffSha256`. Passive candidates
(documents only) start freely; medium and high candidates require
`review_start` with `consent: { diffSha256 }` naming that exact assessed
fingerprint, otherwise the call fails naming the tier and reasons and
creates no review - and its `structuredContent.consent` carries the full
envelope (tier, reasons, required lenses, hash, off path) for the host to
relay. A bare `consent: true` is no longer accepted, and a hash that no
longer matches the current diff is refused as stale (ADR 0018). The tier
decides whether reviewers run; the focus or an agent selection decides
which lenses run (ADR 0021): passive requires no lens, medium requires
one focus lens (`reliability` by default, or the `focus` lens named at
start), high requires all four — and on medium or high an agent may
instead select 1-4 lenses with `lenses` + `lensesReason` (a bounded
reason of at most 500 characters, frozen with the selection in the
`started` evidence event). The consent envelope names the final frozen
plan, and capturing a lens outside it is refused naming the plan.
An agent may also escalate any candidate to high (ADR 0023) by passing
`escalateItem` + `escalateReason` (together, never one alone) to
`review_assess` or `review_start`: the item cites 1 data/irreversible
effects, 2 security, 3 contracts others consume, 4 concurrency,
5 delivery/environment, or 6 no test would catch a regression, and the
reason is at most 500 UTF-8 bytes. Escalation applies before lens
selection and consent — an escalated passive candidate now requires
consent and runs all four lenses — and the `{item, reason}` pair is frozen
trimmed into the `started` evidence event and the stored review, surfacing
as `agentEscalation` in summaries and `review_get`.
`review_capture {reviewId, lens, severity, path?, line?, message, attestedBy?}`
appends one finding (lens: risk/readability/reliability/resilience;
paths must be relative with no `..` and, when a manifest exists, must
cite a frozen file/line — the server rejects out-of-snapshot citations).
At admission the server binds each finding to the review's frozen subject
(`artifactSubjects` in summaries) and stores its recomputed artifact digest
on the finding and its evidence event, refusing a mismatched supplied digest
with nothing stored (ADR 0022).
While capturing, `review_refute {reviewId, findingIndex, by, reason, path?, line?}`
refutes one blocker finding with an attested reason (and a frozen
path/line citation when claimed): refuted blockers are excluded from the
verdict, so a review whose every blocker was refuted seals `approved`.
A finding cannot be refuted by the identity that captured it — the refuter
must differ from the capturer, and self-refutation is refused at admission.
`review_seal {reviewId}`
requires at least one finding per lens in the frozen plan (none for
passive, one focus lens for medium defaulting to `reliability`, all four
for high, or the agent-selected subset) and re-checks the fingerprint:
incomplete fails naming the missing lenses, a moved diff fails with
`review is stale: diff changed since capture` — start a new review then,
never edit findings. Any unrefuted blocker yields verdict `changes_requested`,
otherwise `approved`. `review_ack {reviewId, by?}` burns the review's
authority terminally — only an `approved` verdict can be acknowledged,
and acknowledging a `changes_requested` review is rejected (it records
the outcome only; it does not fix code or transition the linked task).
`review_invalidate {reviewId, reason, by?}` releases a pristine review
(still capturing, no findings captured) started by mistake, and
`review_abandon {reviewId, reason, by?}` releases a stuck capturing,
verdict_ready or correcting review terminally with a required reason.
Neither touches an approved acknowledged receipt (ADR 0017).
A `changes_requested` review has one bounded correction round instead
of a new review (ADR 0011): `review_correction_start {reviewId}` moves
it to `correcting`, `review_finding_addressed {reviewId, findingIndex,
by}` stamps each blocker as addressed, and
`review_correction_validate {reviewId}` recaptures the diff and checks
it against the frozen manifest — every blocker addressed, only
blocker-cited frozen paths changed, and every cited path actually
changed (targeted validation). Success recomputes the verdict over the
recaptured manifest (approved once all blockers are addressed), so the
corrected review can then be acknowledged and burned; summaries surface
`inCorrection` and `correctionValidated`. The correction budget is derived
at start from the original changed lines (`floor_two`: half rounded up,
capped at 200, at least 2 for a positive candidate; ADR 0024), frozen into
the `started` evidence event, and the actual fix size — measured against
git-blob snapshots of the cited files taken at correction start — must fit
it or the correction is refused naming `review_abandon`. Separately, a
correction whose changed blocker-cited files exceed 20_000 lines is refused
rather than truncated (the validator context budget, ADR 0020). Every new
review also freezes the canonical review policy content and its sha256
(`policyHash`, ADR 0028) into the review and its `started` evidence event,
so a receipt proves the rules it was judged under; summaries surface the
hash only. `review_get` returns the full
review and `review_list {status?,
taskId?}` summaries. Every transition also appends to a hash-linked
evidence chain (`evidence`: `started` → `finding_captured` per finding
(interleaved with `finding_refuted` per refuted blocker)
→ `sealed` → optional correction round (`correction_started` →
`finding_addressed` per addressed blocker → `correction_validated`) →
`acknowledged`, each event sha256-chained to its
predecessor from a genesis hash), and verification also contrasts each
event payload with the stored findings, verdict, diff and
acknowledgement fields (including their timestamps), so tampering with
stored findings, verdict or acknowledgement breaks verification at the
next transition;
summaries surface `evidenceCount`, `evidenceTipHash`, `evidenceVerified`,
`burned`, `riskTier`, `riskReasons`, `requiredLenses` (the frozen plan)
and, when frozen at start, `selectedLenses` and `lensSelectionReason`.
Reviews persisted before the chain existed rebuild it deterministically
from stored fields on their next transition, and the rebuilt chain is
verified before it is used — a reconstruction anchor, not original
proof (ADR 0010).
gentle-mcp's own `.gentle-mcp` state is excluded from the fingerprint, so
capturing findings never invalidates the review; ignored files are likewise
excluded via git's own rules (`ls-files --exclude-standard`), so they never
move the fingerprint. `review_start {supersedes?}` links a replacement to
the review it replaces: the new review stores `supersedes` and inherits the
chain's `lineageId` (the superseded review's lineage, or its own id for a
root), while an unknown id or an already acknowledged review is rejected.
Every supersession also declares a recovery disposition (ADR 0027):
`disposition` (`scope_changed`, `invalidated` or `escalated`),
`dispositionReason` and `actor` are required together with `supersedes` and
refused without it, `invalidated` requires an invalidated predecessor, and
the declaration — predecessor, the revision observed at supersede time, and
the correction accounting preserved only by `scope_changed` — is frozen
into the successor's started evidence event; a successor that inherits a
consumed correction attempt cannot start another correction round.
Acknowledging an approved review attaches a `receipt {id, verdict,
acknowledgedAt, diffSha256, lineageId}` whose id is a deterministic sha256
of the review id, diff fingerprint, verdict and acknowledgement instant.
`review_status {projectPath?, reviewId?, baseRef?}` derives the sole next
transition and the current revision read-only (ADR 0025): `execute` names
the next operation bound to `{reviewId, lineageId, diffSha256, revision}`,
`collect` names the lens inputs still missing, and `stop` names why no
command is derived (broken evidence, terminal states, correction budgets,
a disabled review mode on a fresh candidate, or an empty candidate). The
revision is the evidence length — every mutation appends exactly one
hash-linked event — and mutating tools require it as `expectedRevision`
(ADR 0026, taken from the `review_status` binding or the last summary
revision and re-derived after each step), refusing a missing or stale
caller before anything is stored.
`review_coverage {projectPath?, baseRef?}` answers the delivery-gate
question read-only: it captures the current diff and reports whether an
acknowledged approved review covers the same fingerprint and an equivalent
frozen manifest, as `{covered, reviewId?, receiptId?, lineageId?,
diffSha256}` — exact-diff coverage, so any edit requires a new review.
This is a
server-enforced state machine plus the frozen-candidate manifest, the
evidence chain and lineage receipts (ADR 0005, ADR 0009, ADR 0010, ADR 0011,
ADR 0014) — and lens independence is attested by the capturing session rather than
proven by the server: the chain proves the internal consistency of the
stored review, not who really ran each lens.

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
capture findings in one pass per required lens (the risk plan: none for
passive, `risk` for medium, all four for high, in canonical order risk,
readability, reliability, resilience), seal only when every required lens is
captured, restart as a new review when the seal reports the diff moved — never
edit findings — and acknowledge last, since ack records the outcome and fixes
nothing. Like the workflow skill, it is byte-identical under
`plugins/claude-code/skills/review/` (the copy test now covers every
canonical skill generically), served live over MCP, and installed by
`setup opencode` together with the other canonical skills.

## How each host loads it

### Claude Code

The plugin envelope lives in `plugins/claude-code/`:

- `.claude-plugin/plugin.json` — plugin manifest (`gentle-mcp`).
- `.mcp.json` — registers the server as `node ${CLAUDE_PLUGIN_ROOT}/server-bundle.mjs`,
  a committed, self-contained esbuild bundle of `src/index.ts` (regenerate with
  `npm run build:plugin`; a freshness test pins it byte-for-byte against a rebuild).
  A marketplace clone has no `dist/` build step, so the bundle — not the gitignored
  `dist/index.js` — is what the plugin launches.
- `hooks/hooks.json` + `hooks/session-start.mjs` — a Node SessionStart hook
  (no bash/jq) emitting `additionalContext` that names gentle-mcp and `health`,
  plus the project's `context` text (open tasks, served skills) obtained from
  `node <repo>/dist/cli.js context --project <cwd>` (5 s timeout). On any
  failure — missing build, bad project, timeout — it emits only the static
  notice and still exits 0, so the hook never fails the session.
- `skills/workflow/` and `skills/review/` — byte-identical copies of the
  canonical skills.

The committed bundle means a marketplace clone works without a build step for
the MCP server itself. The dynamic SessionStart context is the exception: it
needs a repo checkout build (`npm run build`, so `dist/cli.js` exists) and
otherwise falls back to the static notice. From a checkout, build first
(`npm run build`), then install `plugins/claude-code/` as a
Claude Code plugin (e.g. via `--plugin-dir` for a local smoke test).
**Limitation:** loading the Claude plugin package itself is manual - install
this repository as a Claude Code plugin/marketplace plugin; there is no
automatic plugin installer. `gentle-mcp setup claude` does something else: it
registers the MCP server directly in your Claude user config
(`~/.claude.json`, or `$CLAUDE_CONFIG_PATH`, or `$CLAUDE_CONFIG_DIR`), independent of the plugin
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

### Pi

There is no Pi plugin envelope: `gentle-mcp setup pi` registers the MCP
server directly in Pi's user config (`~/.pi/agent/mcp.json`, or
`mcp.json` inside the `$PI_CODING_AGENT_DIR` agent directory when that
directory env var is set) under `mcpServers`, and copies every canonical
skill wholesale into the agent directory's `skills/` root, where Pi
discovers them natively.

## Setup CLI

After `npm run build`, `node dist/cli.js` manages the registration:

```sh
node dist/cli.js setup claude      # merge our MCP entry into the Claude user config
node dist/cli.js setup claude --register-engram   # same, plus register Engram for memory
node dist/cli.js setup opencode    # merge into the OpenCode config + copy the plugin
node dist/cli.js setup pi          # merge into the Pi config + copy the skills
node dist/cli.js uninstall claude  # remove only our entry
node dist/cli.js uninstall opencode
node dist/cli.js uninstall pi
node dist/cli.js backup list --host pi   # list the managed backups for a host
node dist/cli.js status            # report project initialization + host records
node dist/cli.js context           # print project context text (open tasks, skills)
node dist/cli.js context --json    # same, as structured JSON; --max-tasks N caps open tasks
node dist/cli.js gate             # delivery gate: exit 0 covered, 1 not covered, 2 error
node dist/cli.js gate --gate pre-push --base origin/main --json   # a named gate against a base ref, as JSON
```

Flags: `--project DIR` (default: current directory), `--config FILE`,
`--plugins-dir DIR`, `--entrypoint FILE` (default: this build's
`dist/index.js`), `--dry-run`, `--register-engram`, `--skip-engram-plugin`,
`--register-codegraph`, `--codegraph-bin "<template>"`, `--register-context7`,
`--context7-url <url>`, and
`--engram-bin "<command template>"` (e.g. `node "/abs/fake.mjs" mcp`;
implies `--register-engram`). With `--register-engram` and no template,
`engram` is resolved on PATH and recorded as `[resolvedPath, "mcp"]`; if it
cannot be resolved, setup fails before any write with `gentle-mcp: engram
binary not found on PATH; install Engram or pass --engram-bin`. The defaults are `~/.claude.json` (or
`$CLAUDE_CONFIG_PATH`/`$CLAUDE_CONFIG_DIR`) for Claude and `~/.config/opencode/opencode.json` (or
`$OPENCODE_CONFIG`) plus `~/.config/opencode/plugins` for OpenCode, and
`~/.pi/agent/mcp.json` (or `mcp.json` inside `$PI_CODING_AGENT_DIR`) plus
`<agent-dir>/skills` for Pi.

Behavior, all covered by `tests/setup/cli.test.ts` with explicit temp paths:

- **Idempotent.** Setup merges only our key (`mcpServers.gentle-mcp` for
  Claude and Pi, `mcp.gentle-mcp` for OpenCode); unrelated keys and other servers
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
  `workflow`, `review`, `testing`, `commits`, `slices`) byte-for-byte into `<configDir>/skills/<name>/`
  (or under the `skillsDir` setup option, which denotes the skills root). `uninstall opencode` removes each skill copy only as a
  whole when every file of that skill is still byte-identical to canonical;
  if any file of a skill differs, that skill's files are all left in place
  (other untouched skills are still removed). Results report
  `skillsRemoved`/`skillsKept` name lists plus the backward-compatible
  `workflowSkillRemoved`/`workflowSkillKept` booleans.
- **Uninstall** removes only our config entry and our host record from state
  (never creates state); uninstalling an absent registration is a no-op
  success.
- **Engram registration (`--register-engram`).** Both entries merge into one
  plan — one backup, one atomic write. After gentle-mcp verifies, Engram is
  spawned over stdio and must answer `initialize` and list `mem_save`; any
  failure restores the original config bytes. Then Engram's own host setup
  (`engram setup claude-code|opencode|pi`) installs its plugin, so the
  always-on memory protocol lands in the host too; its failure rolls the
  whole transaction back. `--skip-engram-plugin` registers only the MCP
  entry. Only then is `setups.<host>.engram` recorded in state (including
  `pluginSetupAt`/`pluginSetupCommand` when the plugin setup ran). An
  unresolvable binary fails before any backup/write/state. `uninstall`
  removes the `engram` entry only when state recorded it for that host; a
  hand-added entry survives (the Engram host plugin itself is left in
  place; remove it with Engram's own flow).
- **External servers (`--register-codegraph`, `--register-context7`).**
  CodeGraph registers as a stdio entry (`codegraph serve --mcp`, resolved
  on PATH or via `--codegraph-bin`) and must answer `initialize` +
  `tools/list` with a `codegraph_*` tool. Context7 registers as a remote
  entry (`https://mcp.context7.com/mcp` by default, `--context7-url`
  overrides) and is verified over Streamable HTTP (`resolve-library-id`
  must be listed). Both ride the same one-backup transaction, are
  recorded in state only after verification, survive plain re-setups,
  and are removed by `uninstall` only when recorded. Indexing a project
  for CodeGraph (`codegraph init`) stays the user's decision.
- **`--dry-run`** reports what would change and writes nothing: no config
  change, no backup, no plugin copy, no skill copy, no state (with
  `--register-engram` it plans both entries).

### Delivery gate

`gentle-mcp gate [--project DIR] [--base REF] [--gate NAME] [--json]`
answers one question as an exit code: is the current diff covered by an
approved review receipt? It runs the same coverage check as the
`review_coverage` MCP tool (ADR 0015), so a hook and an agent always agree.

`--gate` names the delivery moment (ADR 0019): `post-apply`, `pre-commit`
(the default), `pre-push`, `pre-pr` or `release` - the same five names
gentle-ai uses. The name is part of the answer (`gate <name>: ...`) and of
`--json` (`gate`), so a hook log says which delivery step was judged.
`pre-push`, `pre-pr` and `release` require `--base`: they run after the
change is committed and compare against a long-lived ref, so a bare gate
would capture an empty diff and block approved work. `post-apply` and
`pre-commit` keep `--base` optional and judge the working tree against
`HEAD`.

| Exit | Meaning |
| --- | --- |
| `0` | covered: prints `gate <name>: covered by <reviewId> (receipt <receiptId>, lineage <lineageId>)`, or `gate <name>: disabled/unmanaged` when review mode is off |
| `1` | not covered: no approved receipt for this exact diff |
| `2` | usage/environment error (not a git repo, bad flag, a base-requiring gate without `--base`) on stderr |

Wire it into git hooks yourself - nothing is installed automatically.
`.git/hooks/pre-commit`, executable:

```sh
#!/bin/sh
exec gentle-mcp gate --gate pre-commit
```

`.git/hooks/pre-push` runs after the change is committed, so the diff
against `HEAD` is empty and a bare `gate` would block approved work. Name
the gate and give it an explicit base - the branch you are delivering onto:

```sh
#!/bin/sh
exec gentle-mcp gate --gate pre-push --base origin/main
```

The same shape serves `pre-pr` and `release` in CI:
`gentle-mcp gate --gate pre-pr --base origin/main`,
`gentle-mcp gate --gate release --base origin/main`.

From a checkout without a global install, call the build instead:
`exec node dist/cli.js gate --gate pre-commit` (and
`exec node dist/cli.js gate --gate pre-push --base origin/main` for
pre-push). The gate is exact-diff: any edit needs a new review. A missing
project state is not an error, it is not covered.

The whole review flow has a user-owned mode switch (ADR 0016):
`gentle-mcp review-mode status|enable|disable [--scope global|clone]`
(default scope clone; `--json` prints the status object). Any `off` wins,
failures fail closed, and the mode is on by default. When it is off,
`review_start` refuses as disabled, `review_coverage` answers
`disabled: true`, and `gate` prints `gate <name>: disabled/unmanaged` and
exits 0. Writes are CLI-only: the MCP `review_mode` tool reports status and
never changes it. The global preference lives in
`$GENTLE_MCP_HOME/.gentle-mcp/review-mode.json` (your home directory when
the variable is unset); the clone preference lives in project state.

## Interactive TUI

`node dist/cli.js tui` opens an interactive terminal UI built with
[Ink](https://github.com/vadimdemedes/ink) (React for CLIs): a navigable main
menu with Setup, Status, Context, Tasks, Reviews, Backups, Uninstall and Exit, moved with the arrow keys or
`k`/`j`, selected with Enter, and left with `q` or Escape. Setup runs a
six-screen flow: pick the host (Claude Code, OpenCode or Pi), tick the components
to register (Engram, CodeGraph, Context7) and optionally a dry run, pick skills
from the shipped catalog (space or Enter toggles an entry; selecting none keeps
the default, every shipped skill), review the
complete request, confirm, and read the result. The review screen is the only
place that executes: nothing is written before its explicit confirm, and the
running screen ignores every key (a setup cannot be cancelled halfway). The
done screen lists what was registered (host config, plugin, external servers,
backup) or the error with what to do next; Enter returns to the menu.

Status is read-only: it prints whether the project is initialized, its path,
name and creation date, and one line per recorded host setup (`claude ·
gentle-mcp, engram`); `r` reloads it and Esc goes back. Context is read-only
too: it shows the text `gentle-mcp context` prints, one screen of 20 lines at a
time with `j`/`k` (or the arrows) scrolling, a `lines x-y of n` header when the
text overflows, `r` to reload and Esc to go back. Uninstall is a
four-screen flow: pick the host, confirm on a warning that names the host and
says the config backup is restored, wait (keys ignored, like setup), and read
the result (config path, backup, plugin and external servers removed, skills
removed or kept) or the error with what to do next; Enter returns to the menu.

The TUI needs a real terminal on both stdin and stdout. Piped or
non-interactive stdio exits non-zero with
`gentle-mcp: the TUI needs an interactive terminal; use the setup flags instead`,
so scripts and CI keep using the plain subcommands above. It is loaded lazily
from the `tui` verb only: the MCP server path never imports Ink or React, and
the Claude Code bundle does not grow because of it.

## Distribution

**Build from this repo (today).** Clone, `npm install && npm run build`,
then either `node dist/cli.js setup claude|opencode|pi` (optionally
`--register-engram`) or load the host plugin from the checkout (Claude Code
plugin at `plugins/claude-code/`, OpenCode plugin at
`plugins/opencode/gentle-mcp.ts`).

**Claude Code marketplace.** The repo root carries
`.claude-plugin/marketplace.json` publishing `./plugins/claude-code` as
`gentle-mcp@1.3.0`:

```sh
claude plugin marketplace add /path/to/gentle-mcp   # or this repo's git origin
claude plugin install gentle-mcp@gentle-mcp
```

The plugin bundle (`plugins/claude-code/server-bundle.mjs`) is committed, so
the marketplace install starts the MCP server with no build step. Only the
dynamic SessionStart context needs a repo checkout build (`npm run build`);
without one the hook still exits 0 with the static notice. Regenerate the
bundle after touching `src/` with `npm run build:plugin` — a freshness test
in `tests/mcp/server.test.ts` fails if the committed bundle is stale.

**npm.** Only v1.0.0 is published as [`gentle-mcp-server`](https://www.npmjs.com/package/gentle-mcp-server)
so far (`bin`: `gentle-mcp`/`gentle-mcp-server`, `files`: `dist`, `plugins`,
`skills`, `contracts`, `README.md`, `LICENSE`).
`npx -p gentle-mcp-server gentle-mcp setup claude --register-engram` (or `setup opencode` / `setup pi`)
registers both servers without a checkout. Later releases publish when
their tag is pushed: v1.3.0's npm publication happens when the `v1.3.0`
tag is pushed; releases publish through GitHub Actions trusted
publishing — see [`docs/trusted-publishing.md`](docs/trusted-publishing.md).

## Done-when completeness matrix

Brief criteria (`brief.md` → "Done when": v1 usable on both hosts) mapped to
where each is satisfied and how it is proven:

| Criterion | Satisfied by | Proven by |
| --- | --- | --- |
| Setup works on Claude Code, OpenCode and Pi | `setup`/`uninstall` CLI, host plugin envelopes | `tests/setup/cli.test.ts`, `tests/mcp/server.test.ts` |
| Memory via registered Engram | `setup --register-engram` (single transaction, `mem_save` verified, recorded in state) | Fake-Engram CLI tests in `tests/setup/cli.test.ts`; state tests in `tests/domain/project-state.test.ts` |
| Workflow tasks with verifiable evidence | `task_*` tools, evidence gate, `workflow` skill | `tests/domain/task.test.ts`, stdio flow in `tests/mcp/server.test.ts` |
| Server-side lite review | `review_*` tools, four lenses, deterministic verdict, `review` skill | `tests/domain/review.test.ts`, stdio flow in `tests/mcp/server.test.ts` |
| MCP-served skills | `skills_list`/`skills_get`/`context_get`, SEP-2640 protocol surface, `skill://` resources | `tests/domain/skill-registry.test.ts`, `tests/mcp/server.test.ts` |
| Green skill-triggering evals | `evals/skill-triggering.json` + pure matcher + `npm run eval:skills` (offline proxy, not a live-model eval) | `tests/domain/skill-triggering.test.ts` (inside `npm test`), `npm run eval:skills` exit 0 |
| Real-host smoke (plugins loaded in a genuine Claude Code / OpenCode session, `health` called there) | **Partially proven live; the plugin-envelope gate remains manual** | Live: Pi connected (`pi mcp list`), an OpenCode session called `health`, `claude mcp list` connected from a project `.mcp.json`, and the OpenCode reviewer agent lockdown verified (deny-all then read/glob/grep refused shell and write, no file created; ADR 0049). Remaining: plugin-envelope loading in a genuine Claude Code / OpenCode session, live provider captures |

## Honest limitations

- **Real-host smoke is partially proven live, not done.** Live evidence now
  exists: Pi connected (`pi mcp list`), an OpenCode session called `health`,
  `claude mcp list` connected from a project `.mcp.json`, and the OpenCode
  reviewer agent lockdown verified (ADR 0049). Still manual: loading the
  plugin envelopes in a genuine Claude Code / OpenCode session and live
  provider captures. That is the named human gate (`docs/birth-decisions.md`,
  decision 8).
- gentle-mcp stores no memory of its own and does not stub or fake any:
  memory is the separately registered Engram MCP (`mem_save`/`mem_search`),
  present only when `setup --register-engram` registered it (see ADR 0006).
  Without that flag there are no memory tools, by design.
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
- `docs/decisions/0006-engram-and-distribution.md` - ADR: Engram registered
  by setup in one verified transaction, offline skill-triggering evals
  (an honestly labeled proxy, not a live-model eval), and npm/marketplace
  distribution v1.
