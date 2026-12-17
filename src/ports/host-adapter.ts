import type { ComponentId } from '../domain/component-catalog.js';
import type { HostId, HostManifest } from '../domain/host-manifest.js';
import type { ConfigObject, PlanResult } from '../domain/setup-plan.js';

/**
 * The per-host adapter port (feature 0061, ADR 0043). An adapter owns
 * everything that is genuinely host-shaped in setup: where the host's files
 * live, how its MCP server entries are shaped and merged, which files setup
 * owns wholesale, and how host presence is detected. Setup orchestration
 * (backup -> write -> verify -> rollback, the ownership ledger) stays
 * host-agnostic above this port and drives adapters through it — no
 * per-host branching in the orchestrator.
 */

/** Everything needed to resolve one host's layout. All fields optional: defaults come from the host's own conventions. */
export interface HostLayoutOptions {
  /** Explicit config file path; wins over the env override and the default. */
  configPath?: string;
  /** Explicit plugins directory (opencode layout only). */
  pluginsDir?: string;
  /** Explicit skills root (opencode layout only): one subdirectory per skill. */
  skillsDir?: string;
  /** Explicit subagents directory, when the host layout has one. */
  subagentsDir?: string;
  /** Explicit commands directory, when the host layout has one. */
  commandsDir?: string;
  /** Root holding the per-host managed-backup directories; the host id is appended. */
  backupsDir?: string;
  /** Home directory the default layout is resolved against; defaults to the OS home. */
  homeDir?: string;
  /** Environment consulted for the host's config-path override (e.g. `CLAUDE_CONFIG_PATH`). */
  env?: Record<string, string | undefined>;
}

/** The resolved places a host's setup destinations live. */
export interface HostLayout {
  /** The host config file setup merges MCP entries into. */
  readonly configPath: string;
  /** Directory holding the config file. */
  readonly configDir: string;
  /** Plugins directory, when the host layout has one (opencode). */
  readonly pluginsDir?: string;
  /** Skills root setup copies canonical skills into, when the host takes skill delivery (opencode). */
  readonly skillsDir?: string;
  /** Directory setup copies subagent Markdown into, when the host takes subagent delivery. */
  readonly subagentsDir?: string;
  /** Directory setup copies command Markdown into, when the host takes command delivery. */
  readonly commandsDir?: string;
  /**
   * The host's instruction file (CLAUDE.md / AGENTS.md), where a persona is
   * delivered as a managed block. Present only when the manifest declares
   * `instructionBlock`; absent means the host has no instruction surface.
   */
  readonly instructionsPath?: string;
  /** The per-host managed-backups root (beside the config unless overridden). */
  readonly backupsRoot: string;
  /** Home directory this layout was resolved against. */
  readonly homeDir: string;
}

/**
 * One file setup owns wholesale (copied whole, never merged into shared
 * state): its destination, the desired bytes-as-text, the previous content
 * when present, and whether it changes. These plans are the single source
 * the 0056 ownership ledger hashes.
 */
export interface OwnedFilePlan {
  readonly path: string;
  readonly desired: string;
  readonly previous?: string;
  readonly changed: boolean;
  readonly kind: 'plugin' | 'skill' | 'subagent' | 'command';
  /**
   * The catalog component this file belongs to, when it belongs to one: a
   * skill's `skill/<dir name>`, a Markdown component's `<kind>/<file stem>`.
   * All-or-nothing removal and selection filter group by it; the host plugin
   * is not a component and carries none.
   */
  readonly component?: ComponentId;
}

/**
 * The probe a host adapter evaluates its detection descriptors against.
 * `exists`/`resolveBinary` perform the IO; the port only names the shape so
 * tests can inject an in-memory probe. Detection never throws from the
 * adapter's side: a hostile probe simply reports "not present".
 */
export interface HostProbe {
  homeDir(): string;
  exists(path: string): boolean;
  env: Record<string, string | undefined>;
  resolveBinary(name: string): string | null;
}

/** Roots a host owns for backup-restore confinement: exact files plus subtrees setup may write under. */
export interface HostOwnedRoots {
  readonly exactFiles: readonly string[];
  readonly subtrees: readonly string[];
}

export interface HostAdapter {
  /** The typed capability manifest this adapter executes on (ADR 0043: the manifest is the source, not documentation). */
  readonly manifest: HostManifest;
  /** The persisted host id; always `manifest.id`. */
  readonly id: HostId;
  /** Resolve config/plugins/skills/backups locations, honoring home, env, and explicit overrides. */
  resolveLayout(options?: HostLayoutOptions): HostLayout;
  /** The roots setup may write to for this host (config file, plus plugin/skills roots where owned). */
  ownedRoots(layout: HostLayout): HostOwnedRoots;
  /** Merge this host's own gentle-mcp entry into existing config content. */
  mergeOwnEntry(config: ConfigObject, entrypoint: string): PlanResult;
  /** Remove this host's own gentle-mcp entry from existing config content. */
  removeOwnEntry(config: ConfigObject): PlanResult;
  /** Merge a named external server entry (engram/codegraph/context7) in this host's shape. */
  mergeNamedEntry(config: ConfigObject, name: string, entry: ConfigObject): PlanResult;
  /** Remove a named external server entry from this host's shape. */
  removeNamedEntry(config: ConfigObject, name: string): PlanResult;
  /** A stdio server entry (engram/codegraph) in this host's shape. */
  stdioEntry(commandTokens: readonly string[]): ConfigObject;
  /** A remote server entry (context7) in this host's shape. */
  remoteEntry(url: string): ConfigObject;
  /** Tokens for `engram setup <agent>` in this host, derived from the MCP command template. */
  engramPluginSetupTokens(commandTokens: readonly string[]): string[];
  /**
   * Enumerate every wholesale-owned destination file for a layout — the
   * same set the ownership ledger hashes after a successful setup. Pure
   * path enumeration (canonical skill names/references only); reads no
   * destination contents.
   */
  ownedFilePaths(layout: HostLayout, repoRoot: string): string[];
  /**
   * Plan every wholesale-owned file: desired bytes from the canonical
   * sources under `repoRoot`, previous bytes from the destination when it
   * exists. Empty for hosts with no wholesale delivery (claude today).
   */
  planOwnedFiles(layout: HostLayout, entrypoint: string, repoRoot: string): OwnedFilePlan[];
  /** Whether this host is present, per its manifest descriptors (plus an env-overridden config path). Never throws. */
  detect(probe: HostProbe): boolean;
}
