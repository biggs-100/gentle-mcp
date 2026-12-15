/**
 * Installed gentle-mcp version, shared by the TUI header and the MCP server
 * handshake. Kept as a constant instead of a runtime read of package.json: the
 * published build ships `dist` without the manifest next to it, and a stale
 * version fails loudly in `tests/mcp/server.test.ts`, which pins it to
 * package.json, instead of silently drifting.
 */
export const VERSION = '1.2.0';
