import { McpServer } from '@modelcontextprotocol/server';
import { resolve } from 'node:path';
import * as z from 'zod/v4';

import { JsonStateStore } from '../adapters/json-state-store.js';
import { getHealth } from '../domain/health.js';
import { GENTLE_MCP_NOTICE } from '../domain/notice.js';
import { initialState, type ProjectState } from '../domain/project-state.js';
import type { StateStore } from '../ports/state-store.js';
import { createTaskService } from './tasks.js';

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

const projectPathField = z
  .string()
  .optional()
  .describe('Project root; defaults to the server process working directory');
const taskStatusSchema = z.enum(['pending', 'in_progress', 'blocked', 'done', 'cancelled']);
const evidenceSchema = z.object({
  id: z.string(),
  kind: z.enum(['file', 'command', 'note']),
  ref: z.string(),
  summary: z.string().optional(),
  sha256: z.string(),
  recordedAt: z.string(),
});
const taskSchema = z.object({
  id: z.string(),
  title: z.string(),
  requirement: z.string().optional(),
  status: taskStatusSchema,
  evidence: z.array(evidenceSchema),
  createdAt: z.string(),
  updatedAt: z.string(),
  lastReason: z.string().optional(),
});
const taskSummaryOutputSchema = z.object({
  id: z.string(),
  title: z.string(),
  status: taskStatusSchema,
  evidenceCount: z.number(),
  updatedAt: z.string(),
});
const toolErrorSchema = z.object({ ok: z.literal(false), error: z.string() });
const taskOutputSchema = z.union([z.object({ ok: z.literal(true), task: taskSchema }), toolErrorSchema]);
const taskListOutputSchema = z.union([
  z.object({ ok: z.literal(true), tasks: z.array(taskSummaryOutputSchema) }),
  toolErrorSchema,
]);

function success(payload: Record<string, unknown>) {
  const structuredContent = { ok: true as const, ...payload };
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(structuredContent) }],
    structuredContent,
  };
}

function failure(error: unknown) {
  const structuredContent = {
    ok: false as const,
    error: error instanceof Error ? error.message : String(error),
  };
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(structuredContent) }],
    structuredContent,
    isError: true,
  };
}

export function createServer(store: StateStore = new JsonStateStore()): McpServer {
  const tasks = createTaskService(store);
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

  server.registerTool(
    'task_create',
    {
      description: 'Create a workflow task (auto-initializes project state on first use). Title is trimmed and must be 1..200 characters.',
      annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false },
      inputSchema: z.object({
        projectPath: projectPathField,
        title: z.string(),
        requirement: z.string().optional(),
      }),
      outputSchema: taskOutputSchema,
    },
    async ({ projectPath, title, requirement }) => {
      try {
        return success({ task: tasks.create(resolve(projectPath ?? process.cwd()), { title, requirement }) });
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    'task_list',
    {
      description: 'List workflow task summaries (id, title, status, evidenceCount, updatedAt), optionally filtered by status. Read-only.',
      annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
      inputSchema: z.object({
        projectPath: projectPathField,
        status: taskStatusSchema.optional(),
      }),
      outputSchema: taskListOutputSchema,
    },
    async ({ projectPath, status }) => {
      try {
        return success({ tasks: tasks.list(resolve(projectPath ?? process.cwd()), status) });
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    'task_get',
    {
      description: 'Fetch one workflow task in full, including its evidence. Read-only.',
      annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
      inputSchema: z.object({
        projectPath: projectPathField,
        taskId: z.string(),
      }),
      outputSchema: taskOutputSchema,
    },
    async ({ projectPath, taskId }) => {
      try {
        return success({ task: tasks.get(resolve(projectPath ?? process.cwd()), taskId) });
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    'task_transition',
    {
      description: 'Move a task along the workflow state machine. done requires at least one evidence item. An optional reason (max 500 chars) is stored as lastReason.',
      annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false },
      inputSchema: z.object({
        projectPath: projectPathField,
        taskId: z.string(),
        to: taskStatusSchema,
        reason: z.string().optional(),
      }),
      outputSchema: taskOutputSchema,
    },
    async ({ projectPath, taskId, to, reason }) => {
      try {
        return success({ task: tasks.transition(resolve(projectPath ?? process.cwd()), taskId, to, reason) });
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    'task_attach_evidence',
    {
      description: 'Attach append-only evidence to a non-terminal task. file refs are hashed from disk (confined to the project); command/note refs are hashed from their text.',
      annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false },
      inputSchema: z.object({
        projectPath: projectPathField,
        taskId: z.string(),
        kind: z.enum(['file', 'command', 'note']),
        ref: z.string(),
        summary: z.string().optional(),
      }),
      outputSchema: taskOutputSchema,
    },
    async ({ projectPath, taskId, kind, ref, summary }) => {
      try {
        return success({
          task: tasks.attachEvidence(resolve(projectPath ?? process.cwd()), taskId, { kind, ref, summary }),
        });
      } catch (error) {
        return failure(error);
      }
    },
  );

  return server;
}
