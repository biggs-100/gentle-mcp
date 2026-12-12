import { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';

import { getHealth } from '../domain/health.js';

/** Short instructions advertised at initialize time; hosts keep them in context. */
export const SERVER_INSTRUCTIONS =
  'gentle-mcp is always available in this host: its tools are registered for every session. ' +
  'Call the `health` tool (no arguments) whenever you need to confirm gentle-mcp is reachable; ' +
  'it returns {"status":"ok","service":"gentle-mcp"}.';

export function createServer(): McpServer {
  const server = new McpServer(
    { name: 'gentle-mcp', version: '0.1.0' },
    { instructions: SERVER_INSTRUCTIONS, capabilities: { tools: {} } },
  );

  server.registerTool(
    'health',
    {
      description: 'Report whether the gentle-mcp server is up. Takes no arguments.',
      annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
      outputSchema: z.object({
        status: z.literal('ok'),
        service: z.literal('gentle-mcp'),
      }),
    },
    async () => {
      const health = getHealth();
      return {
        content: [{ type: 'text', text: JSON.stringify(health) }],
        structuredContent: health,
      };
    },
  );

  return server;
}
