import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { componentId, type ComponentId } from '../../domain/component-catalog.js';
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
    instructionBlock: true,
    subagentDir: true,
    commandDir: true,
    engramPluginSetupAgent: 'claude-code',
  },
  detection: [
    { kind: 'config-file', relativePath: '.claude.json' },
    { kind: 'directory', relativePath: '.claude' },
  ],
};

const CONFIG_PATH_ENV = 'CLAUDE_CONFIG_PATH';
const CONFIG_DIR_ENV = 'CLAUDE_CONFIG_DIR';

/** Trimmed non-blank env value; blank means unset, as in the Pi adapter. */
function envValue(value: string | undefined): string | undefined {
  const trimmed = (value ?? '').trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

interface EnumeratedMarkdownFile {
  readonly kind: 'subagent' | 'command';
  readonly component: ComponentId;
  readonly sourcePath: string;
  readonly destPath: string;
}

/**
 * Every shipped `*.md` under one Markdown component tree, with its wholesale
 * destination. Flat by design (the trees hold one file per component), dotfiles
 * and empty stems skipped. The one enumeration both `ownedFilePaths` and
 * `planOwnedFiles` run on, so the ledger set and the planned set cannot drift.
 */
function enumerateMarkdownFiles(
  sourceRoot: string,
  destDir: string,
  kind: 'subagent' | 'command',
): EnumeratedMarkdownFile[] {
  if (!existsSync(sourceRoot)) return [];
  const files: EnumeratedMarkdownFile[] = [];
  for (const entry of readdirSync(sourceRoot, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  )) {
    if (!entry.isFile() || entry.name.startsWith('.') || !entry.name.endsWith('.md')) continue;
    const name = entry.name.slice(0, -'.md'.length);
    if (name.length === 0) continue;
    files.push({
      kind,
      component: componentId(kind, name),
      sourcePath: join(sourceRoot, entry.name),
      destPath: join(destDir, entry.name),
    });
  }
  return files;
}

/** Every Markdown component this host delivers, according to the resolved layout. */
function enumerateOwnedMarkdownFiles(layout: HostLayout, repoRoot: string): EnumeratedMarkdownFile[] {
  return [
    ...(layout.subagentsDir !== undefined
      ? enumerateMarkdownFiles(join(repoRoot, 'subagents'), layout.subagentsDir, 'subagent')
      : []),
    ...(layout.commandsDir !== undefined
      ? enumerateMarkdownFiles(join(repoRoot, 'commands'), layout.commandsDir, 'command')
      : []),
  ];
}

/**
 * Claude Code's config file. Precedence, most specific first:
 * explicit `configPath` option > `CLAUDE_CONFIG_PATH` (the exact file;
 * a legacy alias kept for compatibility) > `CLAUDE_CONFIG_DIR` (the
 * host's real semantics: a directory whose config file is
 * `<dir>/.claude.json`) > `~/.claude.json`. A live smoke on Claude Code
 * 2.1.87 proved the host ignores `CLAUDE_CONFIG_PATH` and reads
 * `<dir>/.claude.json` when `CLAUDE_CONFIG_DIR` is set; the adapter still
 * prefers the explicit file alias when both are given, because an exact
 * file is the most specific form.
 */
function resolveConfigPath(homeDir: string, env: Record<string, string | undefined>, explicit?: string): string {
  const configFile = envValue(env[CONFIG_PATH_ENV]);
  const configDir = envValue(env[CONFIG_DIR_ENV]);
  const fromDir = configDir !== undefined ? join(configDir, '.claude.json') : undefined;
  return resolve(explicit ?? configFile ?? fromDir ?? join(homeDir, '.claude.json'));
}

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
    const configPath = resolveConfigPath(homeDir, env, options.configPath);
    const configDir = dirname(configPath);
    // The instruction file is CLAUDE.md, a directory-sibling of Claude Code's
    // state: `<CLAUDE_CONFIG_DIR>/CLAUDE.md` when that env names the config
    // directory, else `~/.claude/CLAUDE.md`. It is deliberately NOT derived
    // from configPath: Claude reads CLAUDE.md from its config directory even
    // when the MCP config file was pointed elsewhere with --config.
    const configDirEnv = envValue(env[CONFIG_DIR_ENV]);
    const instructionsDir = configDirEnv !== undefined ? resolve(configDirEnv) : join(homeDir, '.claude');
    return {
      configPath,
      configDir,
      ...(manifest.capabilities.instructionBlock === true
        ? { instructionsPath: join(instructionsDir, 'CLAUDE.md') }
        : {}),
      ...(manifest.capabilities.subagentDir === true
        ? { subagentsDir: resolve(options.subagentsDir ?? join(instructionsDir, 'agents')) }
        : {}),
      ...(manifest.capabilities.commandDir === true
        ? { commandsDir: resolve(options.commandsDir ?? join(instructionsDir, 'commands')) }
        : {}),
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
      // The instruction file is an exact owned destination when the host has
      // one: setup writes a managed block there, so its backup/restore and
      // removal paths must be confined to it like the config.
      return {
        exactFiles: [...(layout.instructionsPath !== undefined ? [layout.instructionsPath] : []), layout.configPath],
        subtrees: [
          ...(layout.subagentsDir !== undefined ? [layout.subagentsDir] : []),
          ...(layout.commandsDir !== undefined ? [layout.commandsDir] : []),
        ],
      };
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

    ownedFilePaths(layout: HostLayout, repoRoot: string): string[] {
      return enumerateOwnedMarkdownFiles(layout, repoRoot).map((file) => file.destPath);
    },

    planOwnedFiles(layout: HostLayout, _entrypoint: string, repoRoot: string): OwnedFilePlan[] {
      return enumerateOwnedMarkdownFiles(layout, repoRoot).map((file) => {
        const desired = readFileSync(file.sourcePath, 'utf8');
        const previous = existsSync(file.destPath) ? readFileSync(file.destPath, 'utf8') : undefined;
        return {
          path: file.destPath,
          desired,
          ...(previous !== undefined ? { previous } : {}),
          changed: previous !== desired,
          kind: file.kind,
          component: file.component,
        };
      });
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
