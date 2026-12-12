# ADR 0006 - Engram registered by setup, offline skill-triggering evals, and npm/marketplace distribution v1

## Context

Slice 5 closes the brief: "memory, workflow, and evidence — built MCP-first
for Claude Code and OpenCode", with v1 "usable on both hosts: setup works on
Claude Code and OpenCode, memory via registered Engram, workflow tasks with
verifiable evidence, server-side lite review, and MCP-served skills, with
green skill-triggering evals". Three gaps remained:

- **Memory.** gentle-mcp deliberately stores no memory of its own. Memory is
  Engram (`mem_save`/`mem_search`), a separately installed MCP server. Setup
  must be able to register it alongside gentle-mcp — atomically, verified,
  and removable — without vendoring or reimplementing it.
- **Skill triggering.** Nothing proved that the canonical skill descriptions
  route plausible prompts to the intended skill. A live-model eval would
  need a model, network, and money on every run; an honest offline proxy
  can pin the descriptions deterministically in `npm test`.
- **Distribution.** v1.0.0 needs a publishable npm shape (`bin`, `files`,
  MIT license) and a Claude Code marketplace entry, with versions kept in
  sync by test rather than by memory.

## Decision

- **Generic setup-plan merges** (`src/domain/setup-plan.ts`):
  `mergeServerEntry(config, host, name, entry)` and
  `removeServerEntry(config, host, name)` are the pure primitives (clone,
  set/delete one named key under `mcpServers` for Claude or `mcp` for
  OpenCode, report `changed`, never mutate the input). The existing gentle-mcp
  wrappers are reimplemented on top, so their exports and behavior are
  unchanged.
- **Engram in state**: a host setup record gains an optional
  `engram?: {command: string[], registeredAt: string}`. The parser accepts
  it absent (older states) and rejects wrong shapes narrowly — `command`
  must be a non-empty array of non-empty strings, `registeredAt` a non-empty
  string. No schema version bump.
- **Setup service** (`src/server/setup.ts`): options gain
  `registerEngram?: boolean` and `engramCommand?: string[]` (the full
  command template tokens; the CLI resolves the default). When registering:
  the binary is proven resolvable (`resolveOnPath`, PATHEXT-aware on win32)
  **before** any backup, write, or state; both entries merge into a single
  plan, so setup takes one backup and one atomic write; gentle-mcp verifies
  as before, then Engram verifies over stdio JSON-RPC
  (`initialize` → `notifications/initialized` → `tools/list` must contain
  `mem_save`). Any failure restores the original config bytes (and copied
  plugin/skills) and throws. The `engram` record lands in state only after
  both verifications pass. Dry-run plans both entries and writes nothing.
  Uninstall removes the `engram` entry only when state recorded it for
  that host (clearing the record with the host record); a hand-added
  `engram` entry is left untouched. The result's `engramRemoved` is true
  only when a recorded entry was actually deleted in that run (false for a
  surviving hand-added entry and on dry-run). A plain re-setup without the
  flag neither registers nor unregisters Engram: `withSetup` preserves an
  existing host `engram` record when the new record does not specify one.
  Rollback semantics for gentle-mcp are unchanged.
- **CLI** (`src/cli.ts`): `setup <host> [--register-engram]
  [--engram-bin "<command template>"]`. `--engram-bin` implies registration;
  its value is the full template, tokenized respecting single/double quotes
  and backslash escapes (enough for paths with spaces; non-escape
  backslashes stay literal so Windows paths survive). With the flag on and
  no template, `engram` is resolved on PATH and the recorded command is
  `[resolvedPath, "mcp"]`; when it cannot be resolved the CLI fails before
  any write with `gentle-mcp: engram binary not found on PATH; install
  Engram or pass --engram-bin`. Tests never touch the real binary: they
  pass a fake through `--engram-bin`.
- **Notices**: the OpenCode plugin instructions gain one sentence naming the
  separately registered Engram MCP (`mem_save`/`mem_search`) as the memory
  provider when setup registered it. The server notice is unchanged.
- **Skill-triggering evals** (`src/domain/skill-triggering.ts`): a pure
  matcher — lowercase alphanumeric tokens of ≥3 chars, a small exported
  stopword set removed, score = distinct prompt tokens ×3 against name
  tokens + ×1 against description tokens. `matchSkill` returns the top
  `{name, score}`, or `null` below the exported threshold (2) or on a tie —
  ambiguity is a miss, not a guess. `evals/skill-triggering.json` holds 12
  cases (4 `workflow`, 4 `review`, 4 `null`); `scripts/eval-skills.mjs`
  (`npm run eval:skills`, after build) loads the built catalog and matcher
  from `dist/`, prints per-case PASS/FAIL and `N/M passed`, and exits 1 on
  any failure. The script header and this ADR state plainly: **offline
  description-routing proxy, not a live-model eval.**
- **Distribution v1**: `package.json` is version `1.0.0`, `private: false`,
  MIT, keywords `mcp, claude-code, opencode, agent-skills`, bins
  `gentle-mcp` → `dist/cli.js` and `gentle-mcp-server` → `dist/index.js`
  (both entrypoints start with `#!/usr/bin/env node`, which `tsc`
  preserves), and `files: ["dist", "plugins", "skills", "README.md",
  "LICENSE"]`. `LICENSE` is the standard MIT text (2026 gentle-mcp
  contributors). `.claude-plugin/marketplace.json` (per the Claude Code
  marketplace reference: `name`, `owner.name`, `plugins[]` with `name`,
  `source`, `version`) publishes `./plugins/claude-code` as `gentle-mcp`
  at `1.0.0`; the plugin manifest version is bumped to match.
  `CHANGELOG.md` records the 1.0.0 entry across slices 0–5, including the
  honest pending item.

## Alternatives considered

- **A separate `setup-engram` command.** Rejected: two transactions could
  leave one host half-registered (gentle-mcp in, engram out) with two
  backups and two verify/rollback paths. One plan, one backup, one atomic
  write keeps registration all-or-nothing.
- **Vendoring or embedding Engram.** Rejected: memory is Engram's job; v1
  registers the separately installed binary and verifies it, and never
  fakes its tools.
- **Recording the engram command from PATH lookup even when the user passed
  a template.** Rejected: the recorded command is exactly the template the
  user asked for; resolution is only a preflight (and the default source).
- **Live-model skill-triggering evals.** Rejected for v1: they need a
  model/network on every run, are nondeterministic, and would gate `npm
  test` on an external service. The offline proxy pins description routing
  honestly and cheaply; real-host/model behavior remains the named manual
  smoke gate.
- **Publishing the marketplace only / npm only.** Rejected: Claude Code
  installs plugins from a marketplace, OpenCode users install from npm or
  a repo checkout — v1 ships both shapes, version-synced by test.

## Consequences

- `setup --register-engram` needs Engram installed (or `--engram-bin`);
  without the flag, setup is exactly the Slice 1–4 behavior.
- A recorded engram entry is removed by `uninstall` even if the user edited
  the entry since — state recording is the ownership signal, same as the
  gentle-mcp entry itself. Unrecorded entries are never touched.
- The recorded engram command is what was verified at setup time; if the
  binary later moves, the host config (not gentle-mcp state) is what fails
  at session start, loudly, in the host — never silently in gentle-mcp.
- `npm pack` ships only `dist/`, `plugins/`, `skills/`, `README.md`,
  `LICENSE` (plus `package.json`): no `src/`, `tests/`, `odd/`, or
  `node_modules/`.
- The evals prove description routing offline; they cannot prove a given
  host/model will trigger skills the same way. That gap stays named as the
  real-host smoke gate, not papered over.
- The Claude plugin launches a committed esbuild bundle
  (`plugins/claude-code/server-bundle.mjs`, built by `npm run build:plugin`)
  instead of the gitignored `dist/index.js`, because a marketplace clone has
  no build step: the advertised install must yield a server that actually
  starts. The bundle is regenerated whenever `src/` changes, and a freshness
  test (byte-equality against a rebuild with the same esbuild invocation)
  fails the suite when the committed bundle goes stale. Dynamic SessionStart
  context still needs a checkout build and otherwise falls back to the static
  notice, as before.

## Enforcement

- `tests/setup/cli.test.ts` pins the generic merges (both hosts, preserve
  others, idempotent) and the full Engram flow against a fake stdio server
  passed via `--engram-bin`: both entries in one backup, idempotent rerun,
  conditional uninstall, initialize-failure rollback, unresolvable binary
  failing before any write (no backup, no state), and dry-run writing
  nothing.
- `tests/domain/project-state.test.ts` pins the engram record roundtrip and
  narrow rejection of malformed shapes (non-array/empty/non-string
  `command`, bad `registeredAt`).
- `tests/domain/skill-triggering.test.ts` pins the matcher (name weighting
  beats description-only overlap, distinct tokens only, tie → null,
  below-threshold → null, stopwords score nothing) and loads the real
  `evals/skill-triggering.json` against the real canonical catalog — the
  green-evals gate inside `npm test`. `npm run eval:skills` runs the same
  cases as a standalone script.
- `tests/mcp/server.test.ts` pins the OpenCode instructions naming Engram,
  the marketplace/plugin/package version sync (and that the marketplace
  source exists with a matching `plugin.json`), the committed plugin bundle
  (`.mcp.json` pointing at `server-bundle.mjs`, the bundle answering
  `initialize` + `tools/list` standalone over stdio, and byte-equality with a
  fresh esbuild rebuild), and the `npm pack` dry-run include/exclude list
  (including the bundle under `plugins/`).
- `tests/setup/cli.test.ts` also pins the engram ownership edges: plain
  re-setup without `--register-engram` preserves the recorded engram record
  (so a later uninstall still removes the entry), and `engramRemoved` is
  true only when a recorded entry was actually deleted in that run — false
  for a surviving hand-added entry and on dry-run uninstalls.
