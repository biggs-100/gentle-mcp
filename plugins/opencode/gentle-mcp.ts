import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Short always-on instructions appended to the OpenCode system prompt. */
export const GENTLE_MCP_INSTRUCTIONS =
  'gentle-mcp is always available in this host: its MCP tools are registered for every session. ' +
  'Call the `health` tool (no arguments) whenever you need to confirm gentle-mcp is reachable; ' +
  'it returns {"status":"ok","service":"gentle-mcp"}. ' +
  'For multi-step work, follow the workflow skill and its task tools: `task_create` first, attach evidence, then transition to done. ' +
  'Call `skills_list` to browse the served skills and `context_get` for open tasks and project context. ' +
  'Before marking work done, review the diff with `review_start`/`review_capture`/`review_seal`/`review_ack`. ' +
  'Memory is provided by the separately registered Engram MCP (`mem_save`/`mem_search`) when setup registered it.';

/**
 * Placeholder rewritten by `gentle-mcp setup opencode` when it copies this
 * plugin: the token becomes the absolute built-entrypoint path. While the
 * placeholder is intact (plugin loaded straight from the repo), the
 * entrypoint is resolved relative to this file instead.
 */
export const PATCHED_ENTRYPOINT = '__GENTLE_MCP_ENTRYPOINT__';

const ENTRYPOINT = PATCHED_ENTRYPOINT.startsWith('__')
  ? join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'dist', 'index.js')
  : PATCHED_ENTRYPOINT;

interface McpLocalEntry {
  type: 'local';
  command: string[];
  enabled: boolean;
}

interface PluginConfig {
  mcp?: Record<string, McpLocalEntry | { type: string; [key: string]: unknown }>;
}

interface SystemTransformOutput {
  system: string[];
}

type GentleMcpPlugin = (input: unknown) => Promise<{
  config: (config: PluginConfig) => Promise<void>;
  'experimental.chat.system.transform': (input: unknown, output: SystemTransformOutput) => Promise<void>;
}>;

const plugin: GentleMcpPlugin = async () => ({
  // OpenCode plugin `config` hook (Hooks['config'] receives the mutable Config):
  // registering here is what makes the `health` tool the system prompt mentions
  // actually exist in a genuine session.
  config: async (config) => {
    config.mcp ??= {};
    config.mcp['gentle-mcp'] = {
      type: 'local',
      command: ['node', ENTRYPOINT],
      enabled: true,
    };
  },
  'experimental.chat.system.transform': async (_input, output) => {
    output.system.push(GENTLE_MCP_INSTRUCTIONS);
  },
});

export default plugin;
