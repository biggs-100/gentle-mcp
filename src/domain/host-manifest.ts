import { join } from 'node:path';

import type { HostKind } from './project-state.js';

/**
 * The persisted host id (feature 0061, ADR 0043). `HostKind` (project-state)
 * is the canonical persisted union — state keys (`setups.claude`,
 * `setups.opencode`, `setups.pi`) — and `HostId` is its single alias, defined here once
 * for manifest/port code: never forked (renaming ids would migrate user
 * state for zero benefit) and never re-aliased locally elsewhere.
 */
export type HostId = HostKind;

/**
 * Capability facts backed by what setup actually does per host today
 * (audited behaviour, not aspiration): how the MCP config sections and
 * server entries are shaped, and how (or whether) plugin files, skills and
 * instruction blocks are delivered to the host.
 */
export interface HostCapabilities {
  /** Top-level config key holding MCP server entries (`mcpServers` vs `mcp`). */
  readonly mcpConfigSection: 'mcpServers' | 'mcp';
  /** Shape of a stdio server entry: claude splits command/args, opencode uses a local command array. */
  readonly stdioEntryStyle: 'split-command' | 'local-array';
  /** Shape of a remote server entry: claude `http`, opencode `remote`, pi bare `url` (ADR 0048). */
  readonly remoteEntryStyle: 'http' | 'remote' | 'url';
  /** Whether setup copies a wholesale plugin file into the host. */
  readonly pluginDelivery: 'wholesale-file' | 'none';
  /** Whether setup copies the canonical skills wholesale into the host. */
  readonly skillDelivery: 'wholesale-copy' | 'none';
  /**
   * Whether setup can deliver an instruction block (a persona) into the host.
   * Optional tag: absent means false, so a manifest written before the
   * capability existed keeps validating and no host is offered personas.
   */
  readonly instructionBlock?: boolean;
  /**
   * Whether setup can deliver subagent definitions into a host directory.
   * Optional tag: absent means false, so a manifest written before the
   * capability existed keeps validating and no host is offered subagents.
   */
  readonly subagentDir?: boolean;
  /**
   * Whether setup can deliver command definitions into a host directory.
   * Optional tag: absent means false, exactly like `subagentDir`.
   */
  readonly commandDir?: boolean;
  /** Agent argument handed to `engram setup <agent>` for this host. */
  readonly engramPluginSetupAgent: string;
}

/**
 * A data-only recognizer for host presence. Paths are relative to the home
 * directory (never absolute, never escaping); a binary recognizer names a
 * command the probe may resolve on PATH. The domain evaluates these against
 * an injected probe and never touches disk itself.
 */
export type HostDetectionDescriptor =
  | { readonly kind: 'config-file'; readonly relativePath: string }
  | { readonly kind: 'directory'; readonly relativePath: string }
  | { readonly kind: 'binary'; readonly name: string };

export interface HostManifest {
  readonly id: HostId;
  readonly displayName: string;
  readonly capabilities: HostCapabilities;
  readonly detection: readonly HostDetectionDescriptor[];
}

/** The probe the domain evaluates detection descriptors against. IO lives in the caller. */
export interface HostDetectionProbe {
  homeDir(): string;
  exists(path: string): boolean;
  resolveBinary?(name: string): string | null;
}

const VALID_SECTIONS = new Set(['mcpServers', 'mcp']);
const VALID_STDIO_STYLES = new Set(['split-command', 'local-array']);
const VALID_REMOTE_STYLES = new Set(['http', 'remote', 'url']);
const VALID_PLUGIN_DELIVERY = new Set(['wholesale-file', 'none']);
const VALID_SKILL_DELIVERY = new Set(['wholesale-copy', 'none']);

function invalid(reason: string): Error {
  return new Error(`invalid host manifest: ${reason}`);
}

function assertRelativePath(path: string, at: string): void {
  if (path.trim().length === 0) throw invalid(`${at}.relativePath must be a non-empty string`);
  if (path.startsWith('/') || path.startsWith('\\') || /^[A-Za-z]:/.test(path)) {
    throw invalid(`${at}.relativePath must be relative to the home directory`);
  }
  if (path.split(/[\\/]/).includes('..')) {
    throw invalid(`${at}.relativePath must not escape the home directory`);
  }
}

/**
 * Validate a set of host manifests: unique ids, required identity fields,
 * known capability tags, and well-formed detection descriptors. Pure;
 * throws in the domain's usual style on the first defect found.
 */
export function validateHostManifests(manifests: readonly HostManifest[]): void {
  if (!Array.isArray(manifests) || manifests.length === 0) {
    throw invalid('expected a non-empty array of manifests');
  }
  const seen = new Set<string>();
  manifests.forEach((manifest, index) => {
    const at = `manifests[${index}]`;
    if (typeof manifest.id !== 'string' || manifest.id.trim().length === 0) {
      throw invalid(`${at}.id must be a non-empty string`);
    }
    if (seen.has(manifest.id)) throw invalid(`duplicate host id ${manifest.id}`);
    seen.add(manifest.id);
    if (typeof manifest.displayName !== 'string' || manifest.displayName.trim().length === 0) {
      throw invalid(`${at}.displayName must be a non-empty string`);
    }
    const caps = manifest.capabilities;
    if (!caps || typeof caps !== 'object') throw invalid(`${at}.capabilities must be an object`);
    if (!VALID_SECTIONS.has(caps.mcpConfigSection)) {
      throw invalid(`${at}.capabilities.mcpConfigSection is invalid`);
    }
    if (!VALID_STDIO_STYLES.has(caps.stdioEntryStyle)) {
      throw invalid(`${at}.capabilities.stdioEntryStyle is invalid`);
    }
    if (!VALID_REMOTE_STYLES.has(caps.remoteEntryStyle)) {
      throw invalid(`${at}.capabilities.remoteEntryStyle is invalid`);
    }
    if (!VALID_PLUGIN_DELIVERY.has(caps.pluginDelivery)) {
      throw invalid(`${at}.capabilities.pluginDelivery is invalid`);
    }
    if (!VALID_SKILL_DELIVERY.has(caps.skillDelivery)) {
      throw invalid(`${at}.capabilities.skillDelivery is invalid`);
    }
    if (caps.instructionBlock !== undefined && typeof caps.instructionBlock !== 'boolean') {
      throw invalid(`${at}.capabilities.instructionBlock must be a boolean when present`);
    }
    if (caps.subagentDir !== undefined && typeof caps.subagentDir !== 'boolean') {
      throw invalid(`${at}.capabilities.subagentDir must be a boolean when present`);
    }
    if (caps.commandDir !== undefined && typeof caps.commandDir !== 'boolean') {
      throw invalid(`${at}.capabilities.commandDir must be a boolean when present`);
    }
    if (typeof caps.engramPluginSetupAgent !== 'string' || caps.engramPluginSetupAgent.trim().length === 0) {
      throw invalid(`${at}.capabilities.engramPluginSetupAgent must be a non-empty string`);
    }
    if (!Array.isArray(manifest.detection) || manifest.detection.length === 0) {
      throw invalid(`${at}.detection must be a non-empty array`);
    }
    manifest.detection.forEach((descriptor: HostDetectionDescriptor, descriptorIndex: number) => {
      const dAt = `${at}.detection[${descriptorIndex}]`;
      if (descriptor.kind === 'binary') {
        if (typeof descriptor.name !== 'string' || descriptor.name.trim().length === 0) {
          throw invalid(`${dAt}.name must be a non-empty string`);
        }
        return;
      }
      if (descriptor.kind !== 'config-file' && descriptor.kind !== 'directory') {
        throw invalid(`${dAt}.kind is invalid`);
      }
      assertRelativePath(descriptor.relativePath, dAt);
    });
  });
}

/**
 * Evaluate one manifest's detection descriptors against an injected probe:
 * true when any descriptor matches. Presence-only — no version probing, no
 * fetching. Pure with respect to the probe: the caller owns all IO.
 */
export function matchesDetection(manifest: HostManifest, probe: HostDetectionProbe): boolean {
  return manifest.detection.some((descriptor) => {
    if (descriptor.kind === 'binary') return probe.resolveBinary?.(descriptor.name) != null;
    return probe.exists(join(probe.homeDir(), descriptor.relativePath));
  });
}
