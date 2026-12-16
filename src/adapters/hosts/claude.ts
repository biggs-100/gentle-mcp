import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { matchesDetection, type HostManifest } from '../../domain/host-manifest.js';
import {
  mergeNamedServerEntry,
  removeNamedServerEntry,
  type ConfigObject,
  type PlanResult,
} from '../../domain/setup-plan.js';
import type {
  HostAdapter,
  HostLayout,
  HostLayoutOptions,
  HostOwnedRoots,
  HostProbe,
  OwnedFilePlan,
} from '../../ports/host-adapter.js';

/**
 * Claude Code adapter. Its manifest states the audited facts setup has
 * always implemented for this host: MCP entries live under `mcpServers`,
 * stdio servers use a split command/args shape, remote servers use `http`,
 * and setup owns no wholesale files — it only merges entries into the
 * shared config, so the ownership ledger stays empty for this host.
 * Entry construction executes from the manifest tags (see
 * `createClaudeAdapter`): flipping a style tag changes every entry this
 * adapter shapes, including its own merged gentle-mcp entry.
 */
export const claudeManifest: HostManifest = {
  id: 'claude',
  displayName: 'Claude Code',
  capabilities: {
    mcpConfigSection: 'mcpServers',
    stdioEntryStyle: 'split-command',
    remoteEntryStyle: 'http',
    pluginDelivery: 'none',
    skillDelivery: 'none',
    engramPluginSetupAgent: 'claude-code',
  },
  detection: [
    { kind: 'config-file', relativePath: '.claude.json' },
    { kind: 'directory', relativePath: '.claude' },
  ],
};

const CONFIG_ENV = 'CLAUDE_CONFIG_PATH';

/**
 * Build the claude adapter execution from `manifest` (the shipped
 * `claudeManifest` by default). The manifest override is the seam tests
 * use to prove entry shapes and owned-file enumeration are driven by the
 * manifest tags, not hard-coded per host.
 */
export function createClaudeAdapter(manifest: HostManifest = claudeManifest): HostAdapter {
  const section = manifest.capabilities.mcpConfigSection;

  const resolveLayout = (options: HostLayoutOptions = {}): HostLayout => {
    const homeDir = resolve(options.homeDir ?? homedir());
    const env = options.env ?? process.env;
    const configPath = resolve(options.configPath ?? env[CONFIG_ENV] ?? join(homeDir, '.claude.json'));
    const configDir = dirname(configPath);
    return {
      configPath,
      configDir,
      backupsRoot:
        options.backupsDir !== undefined
          ? join(resolve(options.backupsDir), manifest.id)
          : join(configDir, '.gentle-mcp-backups', manifest.id),
      homeDir,
    };
  };

  const stdioEntry = (commandTokens: readonly string[]): ConfigObject => {
    switch (manifest.capabilities.stdioEntryStyle) {
      case 'split-command':
        return { type: 'stdio', command: commandTokens[0], args: [...commandTokens.slice(1)] };
      case 'local-array':
        return { type: 'local', command: [...commandTokens], enabled: true };
      default:
        throw new Error(
          `unsupported stdioEntryStyle ${String(manifest.capabilities.stdioEntryStyle)} for host ${manifest.id}`,
        );
    }
  };

  const remoteEntry = (url: string): ConfigObject => {
    switch (manifest.capabilities.remoteEntryStyle) {
      case 'http':
        return { type: 'http', url };
      case 'remote':
        return { type: 'remote', url, enabled: true };
      default:
        throw new Error(
          `unsupported remoteEntryStyle ${String(manifest.capabilities.remoteEntryStyle)} for host ${manifest.id}`,
        );
    }
  };

  return {
    manifest,
    id: manifest.id,

    resolveLayout,

    ownedRoots(layout: HostLayout): HostOwnedRoots {
      return { exactFiles: [layout.configPath], subtrees: [] };
    },

    mergeOwnEntry(config: ConfigObject, entrypoint: string): PlanResult {
      return mergeNamedServerEntry(config, section, 'gentle-mcp', stdioEntry(['node', entrypoint]));
    },

    removeOwnEntry(config: ConfigObject): PlanResult {
      return removeNamedServerEntry(config, section, 'gentle-mcp');
    },

    mergeNamedEntry(config: ConfigObject, name: string, entry: ConfigObject): PlanResult {
      return mergeNamedServerEntry(config, section, name, entry);
    },

    removeNamedEntry(config: ConfigObject, name: string): PlanResult {
      return removeNamedServerEntry(config, section, name);
    },

    stdioEntry,
    remoteEntry,

    engramPluginSetupTokens(commandTokens: readonly string[]): string[] {
      const base = commandTokens[commandTokens.length - 1] === 'mcp' ? commandTokens.slice(0, -1) : [...commandTokens];
      return [...base, 'setup', manifest.capabilities.engramPluginSetupAgent];
    },

    ownedFilePaths(): string[] {
      // Claude delivers no wholesale files: both shipped delivery tags are
      // 'none', and this adapter has no wholesale file source to enumerate.
      return [];
    },

    planOwnedFiles(): OwnedFilePlan[] {
      return [];
    },

    detect(probe: HostProbe): boolean {
      try {
        if (matchesDetection(manifest, probe)) return true;
        const layout = resolveLayout({ homeDir: probe.homeDir(), env: probe.env });
        return probe.exists(layout.configPath);
      } catch {
        return false;
      }
    },
  };
}

export const claudeAdapter: HostAdapter = createClaudeAdapter();
