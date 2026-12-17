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
 * OpenCode adapter. Its manifest states the audited facts setup has always
 * implemented for this host: MCP entries live under `mcp`, stdio servers
 * use a local command-array shape, remote servers use `remote`, setup
 * copies a wholesale plugin file (`gentle-mcp.ts`) and every canonical
 * skill file — those copies are exactly the set the ownership ledger
 * hashes after a successful setup. Entry construction and owned-file
 * enumeration execute from the manifest tags (see
 * `createOpencodeAdapter`): flipping a style tag changes every entry this
 * adapter shapes, and a delivery tag of `'none'` removes that class from
 * the enumeration.
 */
export const opencodeManifest: HostManifest = {
  id: 'opencode',
  displayName: 'OpenCode',
  capabilities: {
    mcpConfigSection: 'mcp',
    stdioEntryStyle: 'local-array',
    remoteEntryStyle: 'remote',
    pluginDelivery: 'wholesale-file',
    skillDelivery: 'wholesale-copy',
    instructionBlock: true,
    subagentDir: true,
    commandDir: true,
    engramPluginSetupAgent: 'opencode',
  },
  detection: [
    { kind: 'config-file', relativePath: '.config/opencode/opencode.json' },
    { kind: 'directory', relativePath: '.config/opencode' },
  ],
};

const CONFIG_ENV = 'OPENCODE_CONFIG';
const PLUGIN_FILE = 'gentle-mcp.ts';
const PLUGIN_TOKEN = '__GENTLE_MCP_ENTRYPOINT__';

interface EnumeratedSkillFile {
  skill: string;
  /** Path relative to the skill directory (`SKILL.md` or under `references/`). */
  rel: string;
  sourcePath: string;
  destPath: string;
}

interface EnumeratedMarkdownFile {
  readonly kind: 'subagent' | 'command';
  readonly component: ComponentId;
  readonly sourcePath: string;
  readonly destPath: string;
}

/**
 * Every shipped `*.md` under one Markdown component tree, with its wholesale
 * destination. Flat by design, dotfiles and empty stems skipped. Shares the
 * skill enumeration's role: the ledger set and the planned set come from it.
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

function referenceRelPaths(skillDir: string): string[] {
  const referencesDir = join(skillDir, 'references');
  if (!existsSync(referencesDir)) return [];
  const out: string[] = [];
  const walk = (dir: string): void => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    for (const entry of entries) {
      if (entry.isDirectory()) walk(join(dir, entry.name));
      else if (entry.isFile()) out.push(join('references', dir.slice(referencesDir.length + 1), entry.name));
    }
  };
  walk(referencesDir);
  return out.sort();
}

/**
 * Every canonical skill file under `<repoRoot>/skills/`, with its wholesale
 * destination under the layout's skills root. The one enumeration both
 * `ownedFilePaths` and `planOwnedFiles` run on, so the ledger set and the
 * planned set can never drift apart.
 */
function enumerateSkillFiles(layout: HostLayout, repoRoot: string): EnumeratedSkillFile[] {
  const skillsRoot = layout.skillsDir ?? join(layout.configDir, 'skills');
  const canonicalRoot = join(repoRoot, 'skills');
  const names = existsSync(canonicalRoot)
    ? readdirSync(canonicalRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
        .map((entry) => entry.name)
        .sort()
    : [];
  const files: EnumeratedSkillFile[] = [];
  for (const skill of names) {
    const skillDir = join(canonicalRoot, skill);
    for (const rel of ['SKILL.md', ...referenceRelPaths(skillDir)]) {
      files.push({ skill, rel, sourcePath: join(skillDir, rel), destPath: join(skillsRoot, skill, rel) });
    }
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

function pluginPathFor(layout: HostLayout): string {
  const pluginsDir = layout.pluginsDir ?? join(layout.homeDir, '.config', 'opencode', 'plugins');
  return join(pluginsDir, PLUGIN_FILE);
}

/**
 * Build the opencode adapter execution from `manifest` (the shipped
 * `opencodeManifest` by default). The manifest override is the seam tests
 * use to prove entry shapes and owned-file enumeration are driven by the
 * manifest tags, not hard-coded per host.
 */
export function createOpencodeAdapter(manifest: HostManifest = opencodeManifest): HostAdapter {
  const section = manifest.capabilities.mcpConfigSection;
  const deliversPlugin = manifest.capabilities.pluginDelivery !== 'none';
  const deliversSkills = manifest.capabilities.skillDelivery !== 'none';

  const resolveLayout = (options: HostLayoutOptions = {}): HostLayout => {
    const homeDir = resolve(options.homeDir ?? homedir());
    const env = options.env ?? process.env;
    const configPath = resolve(options.configPath ?? env[CONFIG_ENV] ?? join(homeDir, '.config', 'opencode', 'opencode.json'));
    const configDir = dirname(configPath);
    return {
      configPath,
      configDir,
      pluginsDir: resolve(options.pluginsDir ?? join(homeDir, '.config', 'opencode', 'plugins')),
      skillsDir: resolve(options.skillsDir ?? join(configDir, 'skills')),
      ...(manifest.capabilities.subagentDir === true
        ? { subagentsDir: resolve(options.subagentsDir ?? join(configDir, 'agents')) }
        : {}),
      ...(manifest.capabilities.commandDir === true
        ? { commandsDir: resolve(options.commandsDir ?? join(configDir, 'commands')) }
        : {}),
      // OpenCode reads AGENTS.md beside its config file, so the instruction
      // path is always the config directory's sibling - an explicit --config
      // moves it with the config, exactly as the host would.
      ...(manifest.capabilities.instructionBlock === true ? { instructionsPath: join(configDir, 'AGENTS.md') } : {}),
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
      return {
        exactFiles: [
          layout.configPath,
          ...(layout.instructionsPath !== undefined ? [layout.instructionsPath] : []),
          ...(deliversPlugin ? [pluginPathFor(layout)] : []),
        ],
        subtrees: [
          ...(deliversSkills ? [layout.skillsDir ?? join(layout.configDir, 'skills')] : []),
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
      const paths: string[] = [];
      if (deliversPlugin) paths.push(pluginPathFor(layout));
      if (deliversSkills) paths.push(...enumerateSkillFiles(layout, repoRoot).map((file) => file.destPath));
      for (const file of enumerateOwnedMarkdownFiles(layout, repoRoot)) paths.push(file.destPath);
      return paths;
    },

    planOwnedFiles(layout: HostLayout, entrypoint: string, repoRoot: string): OwnedFilePlan[] {
      const plans: OwnedFilePlan[] = [];
      if (deliversPlugin) {
        const pluginPath = pluginPathFor(layout);
        const sourcePath = join(repoRoot, 'plugins', 'opencode', PLUGIN_FILE);
        // The token sits inside a single-quoted JS string in the plugin source, so the
        // replacement must be JS-escaped: on Windows a raw path would be mangled by
        // backslash escapes (\U, \d, \t...) when the copied plugin is parsed. A replacer
        // function keeps `$` sequences in the path literal.
        const escaped = entrypoint.replaceAll('\\', '\\\\').replaceAll("'", "\\'");
        const pluginDesired = readFileSync(sourcePath, 'utf8').replaceAll(PLUGIN_TOKEN, () => escaped);
        const pluginPrevious = existsSync(pluginPath) ? readFileSync(pluginPath, 'utf8') : undefined;
        plans.push({
          path: pluginPath,
          desired: pluginDesired,
          ...(pluginPrevious !== undefined ? { previous: pluginPrevious } : {}),
          changed: pluginPrevious !== pluginDesired,
          kind: 'plugin',
        });
      }
      if (deliversSkills) {
        for (const file of enumerateSkillFiles(layout, repoRoot)) {
          const desired = readFileSync(file.sourcePath, 'utf8');
          const previous = existsSync(file.destPath) ? readFileSync(file.destPath, 'utf8') : undefined;
          plans.push({
            path: file.destPath,
            desired,
            ...(previous !== undefined ? { previous } : {}),
            changed: previous !== desired,
            kind: 'skill',
            component: componentId('skill', file.skill),
          });
        }
      }
      for (const file of enumerateOwnedMarkdownFiles(layout, repoRoot)) {
        const desired = readFileSync(file.sourcePath, 'utf8');
        const previous = existsSync(file.destPath) ? readFileSync(file.destPath, 'utf8') : undefined;
        plans.push({
          path: file.destPath,
          desired,
          ...(previous !== undefined ? { previous } : {}),
          changed: previous !== desired,
          kind: file.kind,
          component: file.component,
        });
      }
      return plans;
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

export const opencodeAdapter: HostAdapter = createOpencodeAdapter();
