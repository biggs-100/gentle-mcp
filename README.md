# gentle-mcp

An engineering environment — memory, workflow, and evidence — built MCP-first
for Claude Code and OpenCode from day one.

This repository currently holds **Slice 1**: the registration surface plus
the core setup machinery. The MCP server exposes `health`, `project_init`
and `setup_status`, injects a short "always available" notice through each
host's native channel, and keeps per-project state in
`.gentle-mcp/state.json` (see `docs/decisions/0002-json-state-store.md`). A
CLI (`dist/cli.js`) registers or removes gentle-mcp in a host's user config
idempotently. The product itself (memory, workflow, evidence) is built on
top of this setup core in later slices.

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

At `initialize`, the server advertises short `instructions` (< 2048 chars)
naming gentle-mcp and its always-available `health` tool.

## How each host loads it

### Claude Code

The plugin envelope lives in `plugins/claude-code/`:

- `.claude-plugin/plugin.json` — plugin manifest (`gentle-mcp`).
- `.mcp.json` — registers the server as `node ${CLAUDE_PLUGIN_ROOT}/../../dist/index.js`
  (the plugin sits inside this repo, so the built entrypoint is two levels up).
- `hooks/hooks.json` + `hooks/session-start.mjs` — a Node SessionStart hook
  (no bash/jq) emitting `additionalContext` that names gentle-mcp and `health`.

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
hook has run, that tool genuinely exists.

## Setup CLI

After `npm run build`, `node dist/cli.js` manages the registration:

```sh
node dist/cli.js setup claude      # merge our MCP entry into the Claude user config
node dist/cli.js setup opencode    # merge into the OpenCode config + copy the plugin
node dist/cli.js uninstall claude  # remove only our entry
node dist/cli.js uninstall opencode
node dist/cli.js status            # report project initialization + host records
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
- **Uninstall** removes only our config entry and our host record from state
  (never creates state); uninstalling an absent registration is a no-op
  success.
- **`--dry-run`** reports what would change and writes nothing: no config
  change, no backup, no plugin copy, no state.

## Honest limitations

- **Real-host smoke is still pending.** The automated suite proves the wire
  protocol and both plugin envelopes (including executing the Claude hook
  and driving the OpenCode transform), but nobody has yet loaded the plugins
  in a genuine Claude Code / OpenCode session and called `health` there.
  That is a named human gate (`docs/birth-decisions.md`, decision 8).
- Memory, workflow and evidence features do not exist yet - they are
  deliberately not stubbed, faked, or silently degraded. This slice is the
  setup core they will build on.
- The Claude plugin package load is manual/marketplace from this repo (see
  the Claude Code section); `setup claude` registers only the MCP server in
  the user config and does not install the plugin or its SessionStart hook.
- stdio transport only; no HTTP endpoint, no auth (local child process,
  owned by the host).
- The platform refuses arbitrary shell, network egress and telemetry
  (decision 11).

## Decisions

- `docs/birth-decisions.md` — the twelve birth decisions for this project.
- `docs/decisions/0001-typescript-mcp-first.md` - ADR: TypeScript, MCP SDK
  v2, pure domain core, and how each is enforced.
- `docs/decisions/0002-json-state-store.md` - ADR: per-project state as a
  JSON file behind a port, not SQLite yet, and how each is enforced.
