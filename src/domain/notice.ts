/** Canonical always-on notice: the exact text hosts surface for gentle-mcp. */
export const GENTLE_MCP_NOTICE =
  'gentle-mcp is always available in this host: its tools are registered for every session. ' +
  'Call the `health` tool (no arguments) whenever you need to confirm gentle-mcp is reachable; ' +
  'it returns {"status":"ok","service":"gentle-mcp"}. ' +
  'For multi-step work, create a task first with `task_create`, attach evidence with `task_attach_evidence`, and only then transition it to `done`. ' +
  'Call `skills_list` to browse the served skills and `context_get` for open tasks and project context. ' +
  'Before marking work done, review the diff with `review_start`, capture findings for each required lens (the risk plan), then `review_seal` and `review_ack`.';
