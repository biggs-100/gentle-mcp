// Claude Code SessionStart hook (Node only, no shell tools).
// Emits hook JSON whose additionalContext tells the session that the
// gentle-mcp MCP server and its health tool are always available.
const additionalContext =
  'gentle-mcp is available in this session: its MCP server is registered and always on. ' +
  'Call the `health` tool (no arguments) whenever you need to confirm gentle-mcp is reachable; ' +
  'it returns {"status":"ok","service":"gentle-mcp"}.';

process.stdout.write(
  `${JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'SessionStart',
      additionalContext,
    },
  })}\n`,
);
