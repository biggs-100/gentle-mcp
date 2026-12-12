# gentle-mcp

An engineering environment — memory, workflow, and evidence — built MCP-first
for Claude Code and OpenCode from day one.

This repository currently holds **Slice 0**: a spike proving that a minimal
MCP server registers in both hosts and stays visible in every session. It
exposes exactly one tool, `health`, and injects a short "always available"
notice through each host's native channel. The product itself (memory,
workflow, evidence) is built on top of this registration surface in later
slices.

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
stdio using MCP SDK v2 (`@modelcontextprotocol/server`). The only business
rule lives in the pure domain core (`src/domain/health.ts`): `getHealth()`
returns `{ "status": "ok", "service": "gentle-mcp" }`. The boundary is
enforced by `tests/architecture/domain-purity.test.ts`, which fails if
`src/domain/**` imports anything beyond `node:` builtins or sibling domain
files.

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

### OpenCode

`plugins/opencode/gentle-mcp.ts` is a standard OpenCode plugin, loaded from
this repo checkout. Prerequisite: build first (`npm run build`), so
`dist/index.js` exists. Then reference the plugin file from your OpenCode
config's `plugin` array (or copy/link it into your plugins directory —
keeping it resolvable to this checkout, since registration derives the
entrypoint path from the plugin file's own location).

The plugin registers the MCP server itself: its `config` hook writes a
`gentle-mcp` entry into `config.mcp` (`type: "local"`, enabled,
`node <absolute path to this repo's dist/index.js>`), so no separate OpenCode
MCP configuration is needed. Its
`experimental.chat.system.transform` hook additionally appends
`GENTLE_MCP_INSTRUCTIONS` to the system prompt of every session, so the
model always knows the `health` tool is available — and, once the `config`
hook has run, that tool genuinely exists.

## Honest limitations

- **Real-host smoke is still pending.** The automated suite proves the wire
  protocol and both plugin envelopes (including executing the Claude hook
  and driving the OpenCode transform), but nobody has yet loaded the plugins
  in a genuine Claude Code / OpenCode session and called `health` there.
  That is a named human gate (`docs/birth-decisions.md`, decision 8).
- One tool only. No memory, workflow or evidence features exist yet — they
  are deliberately not stubbed, faked, or silently degraded.
- stdio transport only; no HTTP endpoint, no auth (local child process,
  owned by the host).
- The platform refuses arbitrary shell, network egress and telemetry
  (decision 11).

## Decisions

- `docs/birth-decisions.md` — the twelve birth decisions for this project.
- `docs/decisions/0001-typescript-mcp-first.md` — ADR: TypeScript, MCP SDK
  v2, pure domain core, and how each is enforced.
