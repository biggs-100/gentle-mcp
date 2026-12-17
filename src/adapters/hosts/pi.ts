import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';

import { componentId } from '../../domain/component-catalog.js';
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
 * Pi adapter (ADR 0048). Its manifest states the audited facts from the
 * 0068 spike: MCP entries live under `mcpServers` in
 * `~/.pi/agent/mcp.json`, stdio servers use a bare split command/args
 * shape (`{command, args}` — no `type` field), remote servers use a bare
 * `{url}` entry (streamable HTTP selected by the presence of `url`), and
 * setup copies every canonical skill wholesale into `<agent-dir>/skills`
 * — those copies are exactly the set the ownership ledger hashes after a
 * successful setup. There is no wholesale plugin file for this host.
 * Entry construction and owned-file enumeration execute from the
 * manifest tags (see `createPiAdapter`): flipping a style tag changes
 * every entry this adapter shapes, and a skill delivery tag of `'none'`
 * removes the skills from the enumeration.
 *
 * `PI_CODING_AGENT_DIR` names an agent *directory* (Pi's own semantics),
 * not a config file: the adapter resolves `<agent-dir>` from the trimmed
 * env value with `~/` expansion and a real-home guard (forms escaping
 * the resolved home directory fall back to `~/.pi/agent`), mirroring
 * gentle-ai's Pi adapter behaviour. An explicit `configPath` option
 * still wins above the env.
 */
export const piManifest: HostManifest = {
  id: 'pi',
  displayName: 'Pi',
  capabilities: {
    mcpConfigSection: 'mcpServers',
    stdioEntryStyle: 'split-command',
    remoteEntryStyle: 'url',
    pluginDelivery: 'none',
    skillDelivery: 'wholesale-copy',
    instructionBlock: true,
    engramPluginSetupAgent: 'pi',
  },
  detection: [
    { kind: 'config-file', relativePath: '.pi/agent/mcp.json' },
    { kind: 'directory', relativePath: '.pi/agent' },
  ],
};

const AGENT_DIR_ENV = 'PI_CODING_AGENT_DIR';

interface EnumeratedSkillFile {
  skill: string;
  /** Path relative to the skill directory (`SKILL.md` or under `references/`). */
  rel: string;
  sourcePath: string;
  destPath: string;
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

/**
 * Resolve Pi's agent directory from `PI_CODING_AGENT_DIR` with the same
 * semantics gentle-ai's Pi adapter applies (adapter.go
 * resolvePiAgentDirOverride, recorded in ADR 0048): the trimmed value;
 * a bare `~` is the resolved home and a `~/` form expands under it,
 * always honored; absolute and cwd-relative forms are honored only
 * when the resolved home IS the real user home (`homedir()`), so a
 * caller resolving paths for a different home (a sandbox, a test temp
 * dir) can never be redirected outside it by ambient environment —
 * and when honored, an absolute outside the home stays honored (the
 * relocatable-home use case). Anything else falls back to
 * `<home>/.pi/agent`.
 */
function resolveAgentDir(homeDir: string, env: Record<string, string | undefined>): string {
  const fallback = join(homeDir, '.pi', 'agent');
  const raw = (env[AGENT_DIR_ENV] ?? '').trim();
  if (raw.length === 0) return fallback;
  if (raw === '~') return homeDir;
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return resolve(homeDir, raw.slice(2));
  let isRealHome = false;
  try {
    isRealHome = resolve(homedir()) === resolve(homeDir);
  } catch {
    isRealHome = false;
  }
  if (!isRealHome) return fallback;
  if (isAbsolute(raw)) return resolve(raw);
  try {
    // A relative form resolves against the process working directory,
    // exactly like filepath.Abs in the Go implementation.
    return resolve(raw);
  } catch {
    return fallback;
  }
}

/**
 * Build the pi adapter execution from `manifest` (the shipped
 * `piManifest` by default). The manifest override is the seam tests use
 * to prove entry shapes and owned-file enumeration are driven by the
 * manifest tags, not hard-coded per host.
 */
export function createPiAdapter(manifest: HostManifest = piManifest): HostAdapter {
  const section = manifest.capabilities.mcpConfigSection;
  const deliversSkills = manifest.capabilities.skillDelivery !== 'none';
  // Pi has no wholesale plugin file source to copy (pluginDelivery 'none'
  // in the shipped manifest); enumeration therefore never adds a plugin
  // path for this host.

  const resolveLayout = (options: HostLayoutOptions = {}): HostLayout => {
    const homeDir = resolve(options.homeDir ?? homedir());
    const env = options.env ?? process.env;
    const agentDir = resolveAgentDir(homeDir, env);
    const configPath = resolve(options.configPath ?? join(agentDir, 'mcp.json'));
    const configDir = dirname(configPath);
    return {
      configPath,
      configDir,
      skillsDir: resolve(options.skillsDir ?? join(configDir, 'skills')),
      // Pi reads AGENTS.md from its agent directory - the same directory its
      // mcp.json lives in - so the instruction path follows configDir.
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
        // Pi's native stdio shape is bare {command, args}: `command`
        // selects stdio and there is no `type` field (ADR 0048).
        return { command: commandTokens[0], args: [...commandTokens.slice(1)] };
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
      case 'url':
        // Pi remote entries are bare {url}: the presence of `url` selects
        // streamable HTTP and `type` is optional (ADR 0048). Never emit a
        // typed entry for this tag.
        return { url };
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
        ],
        subtrees: deliversSkills ? [layout.skillsDir ?? join(layout.configDir, 'skills')] : [],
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
      if (!deliversSkills) return [];
      return enumerateSkillFiles(layout, repoRoot).map((file) => file.destPath);
    },

    planOwnedFiles(layout: HostLayout, _entrypoint: string, repoRoot: string): OwnedFilePlan[] {
      if (!deliversSkills) return [];
      const plans: OwnedFilePlan[] = [];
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

export const piAdapter: HostAdapter = createPiAdapter();
