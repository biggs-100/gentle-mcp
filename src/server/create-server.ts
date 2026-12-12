import { McpServer } from '@modelcontextprotocol/server';
import { resolve } from 'node:path';
import * as z from 'zod/v4';

import { JsonStateStore } from '../adapters/json-state-store.js';
import { getHealth } from '../domain/health.js';
import { GENTLE_MCP_NOTICE } from '../domain/notice.js';
import { initialState, type ProjectState } from '../domain/project-state.js';
import type { StateStore } from '../ports/state-store.js';

/** Short instructions advertised at initialize time; hosts keep them in context. */
export const SERVER_INSTRUCTIONS = GENTLE_MCP_NOTICE;

const setupRecordSchema = z.object({
  configPath: z.string(),
  entrypoint: z.string(),
  registeredAt: z.string(),
});
const setupsSchema = z.object({
  claude: setupRecordSchema.optional(),
  opencode: setupRecordSchema.optional(),
});
const initializedSummarySchema = z.object({
  initialized: z.literal(true),
  projectPath: z.string(),
  name: z.string(),
  createdAt: z.string(),
  setups: setupsSchema,
});

function summarize(state: ProjectState) {
  return {
    initialized: true as const,
    projectPath: state.project.rootPath,
    name: state.project.name,
    createdAt: state.createdAt,
    setups: state.setups,
  };
}

const projectPathInput = z.object({
  projectPath: z.string().optional().describe('Project root; defaults to the server process working directory'),
});

export function createServer(store: StateStore = new JsonStateStore()): McpServer {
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

  server.registerTool(
    'project_init',
    {
      description: 'Initialize gentle-mcp state for a project (.gentle-mcp/state.json). Idempotent: returns the existing state when already initialized.',
      annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false },
      inputSchema: projectPathInput,
      outputSchema: initializedSummarySchema,
    },
    async ({ projectPath }) => {
      const root = resolve(projectPath ?? process.cwd());
      const existing = store.load(root);
      const state = existing ?? initialState(root, new Date().toISOString());
      if (!existing) store.save(root, state);
      const summary = summarize(state);
      return { content: [{ type: 'text', text: JSON.stringify(summary) }], structuredContent: summary };
    },
  );

  server.registerTool(
    'setup_status',
    {
      description: 'Report gentle-mcp initialization and host registrations for a project. Read-only; creates nothing.',
      annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
      inputSchema: projectPathInput,
      outputSchema: z.object({
        initialized: z.boolean(),
        projectPath: z.string(),
        name: z.string().optional(),
        createdAt: z.string().optional(),
        setups: setupsSchema.optional(),
      }),
    },
    async ({ projectPath }) => {
      const root = resolve(projectPath ?? process.cwd());
      const state = store.load(root);
      const summary = state === null ? { initialized: false as const, projectPath: root } : summarize(state);
      return { content: [{ type: 'text', text: JSON.stringify(summary) }], structuredContent: summary };
    },
  );

  return server;
}
