# 0001 — TypeScript, MCP-first, SDK v2

## Context

gentle-mcp must be present from day one inside two different hosts — Claude
Code and OpenCode — as memory, workflow and evidence tooling ("built MCP-first
for Claude Code and OpenCode", brief R1). Both hosts load local MCP servers;
Claude Code additionally loads a plugin envelope (`.mcp.json` + hooks), and
OpenCode loads TypeScript plugins that can transform the system prompt.

The MCP TypeScript SDK has moved: v1 shipped as the `@modelcontextprotocol/sdk`
monolith; the current stable line is v2, split into
`@modelcontextprotocol/server` (2.5.0 at decision time, verified against the
npm registry) with `serveStdio` under `@modelcontextprotocol/server/stdio`,
`registerTool` replacing v1's `tool()`, and zod v4 schemas (`zod/v4`).

## Decision

- **Language: TypeScript** on Node >= 22, ESM, `tsc` build to `dist/`.
- **Server: MCP SDK v2** — `@modelcontextprotocol/server` + `zod` v4,
  `new McpServer(info, { instructions, capabilities })`, `registerTool(...)`,
  served over stdio via `serveStdio(factory)`. The factory lives in
  `src/server/create-server.ts`; `src/index.ts` is only the entrypoint.
- **Pure domain core**: business rules live in `src/domain/**` with no imports
  beyond `node:` builtins and sibling domain files. Adapters (MCP server,
  host plugins) call the domain; the domain never hears about MCP or zod.
- **Transport: stdio only** in v1 — both hosts launch the server as a local
  child process, so no HTTP surface, sessions or auth are needed yet.

## Alternatives considered

- **Stay on SDK v1 (`@modelcontextprotocol/sdk`)**: rejected — superseded by
  v2, and the v1 API (`tool()`, `StdioServerTransport` wiring) is the thing
  the v2 migration guide moves away from. Building new work on v1 buys a
  migration later.
- **HTTP transport from day one**: rejected for v1 — neither host needs a
  listening port to load a local server; stdio keeps the envelope smaller and
  the process lifecycle owned by the host. The same factory serves HTTP
  later (`createMcpHandler`) if a multi-client endpoint is ever required.
- **Go or Rust server**: rejected — both hosts' plugin surfaces (Claude hook
  script, OpenCode TypeScript plugin) are Node/TypeScript-shaped, and a
  compiled binary adds a second toolchain before the product exists.

## Consequences

- Node >= 22 becomes a runtime prerequisite for every host machine.
- The SDK v2 API is young; pin by `^2.5.0` range and let the subprocess test
  (`tests/mcp/server.test.ts`) catch wire-level drift on upgrade.
- stdout is the JSON-RPC channel: all logging goes to stderr and the boundary
  tests exercise the real built binary, not an in-process mock.

## Enforcement

- `tests/architecture/domain-purity.test.ts` — fails the suite if anything in
  `src/domain/**` imports beyond `node:` builtins or sibling domain files
  (this is the boundary guard for the pure-core rule).
- `tests/mcp/server.test.ts` — spawns the built `dist/index.js` over stdio
  and proves `tools/list` contains `health`, calling it returns `ok`, and
  `initialize` carries non-empty `instructions` under 2048 characters.
- `npm run build` typechecks `src/**` against the installed SDK v2 types, so
  API drift fails compilation before it fails at runtime.
