import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Short always-on instructions appended to the OpenCode system prompt. */
export const GENTLE_MCP_INSTRUCTIONS =
  'gentle-mcp is always available in this host: its MCP tools are registered for every session. ' +
  'Call the `health` tool (no arguments) whenever you need to confirm gentle-mcp is reachable; ' +
  'it returns {"status":"ok","service":"gentle-mcp"}.';

// Built entrypoint resolved from this file's location (repo_root/dist/index.js),
// so the plugin works from any checkout without configuration.
const ENTRYPOINT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'dist', 'index.js');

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
