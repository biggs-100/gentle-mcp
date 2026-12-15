import { spawn, type ChildProcessWithoutNullStreams, type SpawnOptions } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { JsonStateStore } from '../adapters/json-state-store.js';
import {
  initialState,
  withSetup,
  withoutSetup,
  type HostKind,
} from '../domain/project-state.js';
import {
  planUninstall,
  type InstalledFileRecord,
  type KeptModifiedFile,
} from '../domain/install-ledger.js';
import {
  BACKUP_RETENTION_DEFAULT,
  planRetention,
  sortBackupsNewestFirst,
  type BackupFileRecord,
  type BackupManifest,
  type BackupRecord,
} from '../domain/backup-policy.js';
import {
  mergeClaudeConfig,
  mergeOpenCodeConfig,
  mergeServerEntry,
  removeClaudeEntry,
  removeOpenCodeEntry,
  removeServerEntry,
  type ConfigObject,
} from '../domain/setup-plan.js';
import type { StateStore } from '../ports/state-store.js';

export type SetupHost = HostKind;

export interface SetupOptions {
  projectPath: string;
  configPath?: string;
  pluginsDir?: string;
  skillsDir?: string;
  entrypoint: string;
  dryRun: boolean;
  now?: Date;
  store?: StateStore;
  /** Register the separately installed Engram MCP server alongside gentle-mcp. */
  registerEngram?: boolean;
  /** Full engram command template tokens (`[binary, "mcp"]`); resolved by the CLI. */
  engramCommand?: string[];
  /**
   * Also run `engram setup <agent>` so the host gets Engram's own plugin
   * (always-on memory protocol), not just its MCP entry. Defaults to true
   * whenever Engram registration is on; set false to register the MCP
   * server only.
   */
  engramPluginSetup?: boolean;
  /** Register the separately installed CodeGraph MCP server (`codegraph serve --mcp`). */
  registerCodegraph?: boolean;
  /** Full codegraph command template tokens; resolved by the CLI. */
  codegraphCommand?: string[];
  /** Register the hosted Context7 MCP server (remote HTTP, no local binary). */
  registerContext7?: boolean;
  /** Context7 endpoint URL; defaults to https://mcp.context7.com/mcp. */
  context7Url?: string;
  /** Root holding the per-host managed-backup directories; defaults beside the host config. */
  backupsDir?: string;
  /** Unpinned managed backups retained per host after this setup; defaults to BACKUP_RETENTION_DEFAULT. */
  backupRetentionKeep?: number;
}

export interface SetupResult {
  host: SetupHost;
  configPath: string;
  entrypoint: string;
  changed: boolean;
  dryRun: boolean;
  backupPath?: string;
  /** Managed backup this run created (ADR 0040); absent when nothing changed. */
  backupId?: string;
  /** Managed backups pruned by retention after this run, oldest first. */
  backupsPruned?: string[];
  /** Non-fatal problems after a successful setup (e.g. retention pruning failed). */
  warnings?: string[];
  pluginPath?: string;
  pluginRemoved?: boolean;
  pluginKept?: boolean;
  workflowSkillPaths?: string[];
  workflowSkillRemoved?: boolean;
  workflowSkillKept?: boolean;
  skillPaths?: string[];
  skillsRemoved?: string[];
  skillsKept?: string[];
  engramCommand?: string[];
  engramRemoved?: boolean;
  /** True when this run installed (or, on dry-run, would install) Engram's host plugin via `engram setup`. */
  engramPluginSetup?: boolean;
  codegraphCommand?: string[];
  context7Url?: string;
  codegraphRemoved?: boolean;
  context7Removed?: boolean;
  /**
   * Uninstall only, when a SHA-256 ownership ledger was recorded: ledgered
   * files actually removed in this run, in ledger order. Dry-run removes
   * nothing, so it reports [] here exactly like skillsRemoved.
   */
  ledgerRemoved?: string[];
  /** Ledgered files whose current bytes differ from the installed bytes: preserved, with both hashes. */
  ledgerKeptModified?: KeptModifiedFile[];
  /** Ledgered files that no longer exist on disk. */
  ledgerAlreadyAbsent?: string[];
}

const PLUGIN_TOKEN = '__GENTLE_MCP_ENTRYPOINT__';
const DEFAULT_CONTEXT7_URL = 'https://mcp.context7.com/mcp';

export function defaultConfigPath(host: SetupHost): string {
  if (host === 'claude') return process.env.CLAUDE_CONFIG_PATH ?? join(homedir(), '.claude.json');
  return process.env.OPENCODE_CONFIG ?? join(homedir(), '.config', 'opencode', 'opencode.json');
}

export function defaultPluginsDir(): string {
  return join(homedir(), '.config', 'opencode', 'plugins');
}

/** Default engram template: the `engram` binary resolved on PATH, plus `mcp`. Throws before any write when absent. */
export function defaultEngramCommand(): string[] {
  const resolved = resolveOnPath('engram');
  if (resolved === null) {
    throw new Error('engram binary not found on PATH; install Engram or pass --engram-bin');
  }
  return [resolved, 'mcp'];
}

/** Default codegraph template: the `codegraph` binary resolved on PATH, plus `serve --mcp`. Throws before any write when absent. */
export function defaultCodegraphCommand(): string[] {
  const resolved = resolveOnPath('codegraph');
  if (resolved === null) {
    throw new Error('codegraph binary not found on PATH; install CodeGraph or pass --codegraph-bin');
  }
  return [resolved, 'serve', '--mcp'];
}

/**
 * Resolve a bare command name on PATH (PATHEXT-aware on win32), or a path
 * containing separators when it exists as a file. Returns null when nothing
 * resolvable is found — callers fail BEFORE any write in that case.
 */
export function resolveOnPath(name: string): string | null {
  const isFile = (candidate: string): boolean => {
    try {
      return existsSync(candidate) && statSync(candidate).isFile();
    } catch {
      return false;
    }
  };
  if (name.includes('/') || name.includes('\\')) {
    const candidate = isAbsolute(name) ? name : resolve(name);
    return isFile(candidate) ? candidate : null;
  }
  const extensions = process.platform === 'win32'
    ? (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
    : [''];
  const lower = name.toLowerCase();
  const suffixes = extensions.some((ext) => lower.endsWith(ext.toLowerCase())) ? [''] : extensions;
  for (const dir of (process.env.PATH ?? '').split(delimiter).filter(Boolean)) {
    for (const suffix of suffixes) {
      const candidate = join(dir, name + suffix);
      if (isFile(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * Validate an engram command template and prove its binary resolves, before
 * setup takes a backup or writes anything. Returns the tokens unchanged
 * (the recorded command is exactly what the user asked to register).
 */
function assertEngramCommandResolvable(tokens: string[] | undefined): string[] {
  if (!tokens || tokens.length === 0 || tokens.some((t) => typeof t !== 'string' || t.length === 0)) {
    throw new Error('engram command must be a non-empty command template; pass --register-engram with a resolvable engram binary');
  }
  if (resolveOnPath(tokens[0]) === null) {
    throw new Error(`engram binary not found: ${tokens[0]}`);
  }
  return [...tokens];
}

function engramEntryFor(host: SetupHost, tokens: readonly string[]): ConfigObject {
  return host === 'claude'
    ? { type: 'stdio', command: tokens[0], args: [...tokens.slice(1)] }
    : { type: 'local', command: [...tokens], enabled: true };
}

function assertCodegraphCommandResolvable(tokens: string[] | undefined): string[] {
  if (!tokens || tokens.length === 0 || tokens.some((t) => typeof t !== 'string' || t.length === 0)) {
    throw new Error('codegraph command must be a non-empty command template; pass --register-codegraph with a resolvable codegraph binary');
  }
  if (resolveOnPath(tokens[0]) === null) {
    throw new Error(`codegraph binary not found: ${tokens[0]}`);
  }
  return [...tokens];
}

function context7EntryFor(host: SetupHost, url: string): ConfigObject {
  return host === 'claude' ? { type: 'http', url } : { type: 'remote', url, enabled: true };
}

function assertContext7Url(value: string | undefined): string {
  const url = value ?? DEFAULT_CONTEXT7_URL;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`invalid context7 url: ${url}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`invalid context7 url: ${url} (must be http or https)`);
  }
  return url;
}

/** SHA-256 over the exact bytes at `path`. Home-dir files sit outside the
 * project, so the project-confined evidence hasher cannot be reused here. */
function sha256FileHex(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function backupPathFor(configPath: string, nowIso: string): string {
  return `${configPath}.bak-${nowIso.replace(/[^0-9A-Za-z-]/g, '-')}`;
}

/* ------------------------------------------------------------------ *
 * Managed setup backups (ADR 0040).
 *
 * From this feature on, a setup that is about to write snapshots every
 * destination it will touch (the merged config when it changes, plus the
 * wholesale plugin/skill copies when they change) into a per-host managed
 * backups root: `<backupsRoot>/<backupId>/files/<n>` plus that backup's own
 * `manifest.json`, and one host `manifest.json` listing every retained
 * backup with the SHA-256 of its backed-up bytes. The manifest lives WITH
 * the backups, never in project state, so it survives state loss. The
 * legacy `<config>.bak-<ts>` snapshot setup has always taken beside the
 * config is kept untouched for compatibility and is invisible here: no
 * provable bytes, no list entry, no prune, no restore.
 * ------------------------------------------------------------------ */

export interface BackupServiceOptions {
  projectPath?: string;
  configPath?: string;
  /** Plugins directory holding the copied plugin file; defaults beside the host config layout, as in setup. */
  pluginsDir?: string;
  /** Skills root setup copies into; defaults to `<configDir>/skills`, as in setup. */
  skillsDir?: string;
  /** Root holding the per-host backup directories; defaults beside the host config. */
  backupsDir?: string;
  store?: StateStore;
  now?: Date;
  /** Unpinned backups retained per host; defaults to BACKUP_RETENTION_DEFAULT. */
  backupRetentionKeep?: number;
}

export interface BackupSummary {
  host: SetupHost;
  id: string;
  createdAt: string;
  pinned: boolean;
  fileCount: number;
  files: BackupFileRecord[];
}

export interface RestoreBackupOptions extends BackupServiceOptions {
  backupId?: string;
  dryRun?: boolean;
}

export interface RestoreResult {
  host: SetupHost;
  backupId: string;
  dryRun: boolean;
  /** Destinations written (or, on dry-run, that would be written) from backup bytes. */
  restored: string[];
  /** Destinations removed because they did not exist before the snapshot. */
  removed: string[];
  /** Ledgered destinations the user modified since setup: preserved byte-identical. */
  keptModified: KeptModifiedFile[];
  /** Destinations that did not exist before the snapshot and are already gone. */
  alreadyAbsent: string[];
  /**
   * Whether ledger protection was actually available for this restore:
   * `'active'` only when a setup record for this host was loaded from the
   * named project state; otherwise `'unavailable'` and user-modified
   * wholesale files are overwritten/removed without the preservation guard.
   */
  ledgerProtection: 'active' | 'unavailable';
}

const BACKUP_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function assertBackupHost(host: string): SetupHost {
  if (host === 'claude' || host === 'opencode') return host;
  throw new Error(`unknown host ${host} (expected claude|opencode)`);
}

/** The per-host managed-backups root: beside the host config, like the legacy `.bak` snapshots. */
function backupsRootFor(host: SetupHost, opts: BackupServiceOptions): string {
  if (opts.backupsDir !== undefined) return join(resolve(opts.backupsDir), host);
  const configPath = resolve(opts.configPath ?? defaultConfigPath(host));
  return join(dirname(configPath), '.gentle-mcp-backups', host);
}

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseBackupManifest(raw: unknown, manifestPath: string): BackupManifest {
  const invalid = (reason: string): Error => new Error(`invalid backup manifest at ${manifestPath}: ${reason}`);
  if (!isRecordValue(raw) || !Array.isArray(raw.backups)) throw invalid('expected an object with a backups array');
  const seen = new Set<string>();
  const backups: BackupRecord[] = (raw.backups as unknown[]).map((entry, index) => {
    const at = `backups[${index}]`;
    if (!isRecordValue(entry)) throw invalid(`${at} must be an object`);
    if (typeof entry.id !== 'string' || !BACKUP_ID_RE.test(entry.id)) throw invalid(`${at}.id must be a safe backup id`);
    if (seen.has(entry.id)) throw invalid(`duplicate backup id ${entry.id}`);
    seen.add(entry.id);
    if (typeof entry.createdAt !== 'string' || entry.createdAt.length === 0) throw invalid(`${at}.createdAt must be a string`);
    if (typeof entry.pinned !== 'boolean') throw invalid(`${at}.pinned must be a boolean`);
    if (typeof entry.host !== 'string' || entry.host.length === 0) throw invalid(`${at}.host must be a string`);
    if (!Array.isArray(entry.files)) throw invalid(`${at}.files must be an array`);
    const files: BackupFileRecord[] = (entry.files as unknown[]).map((file, fileIndex) => {
      const fileAt = `${at}.files[${fileIndex}]`;
      if (!isRecordValue(file)) throw invalid(`${fileAt} must be an object`);
      if (typeof file.path !== 'string' || file.path.length === 0) throw invalid(`${fileAt}.path must be a non-empty string`);
      if (typeof file.backupPath !== 'string') throw invalid(`${fileAt}.backupPath must be a string`);
      if (typeof file.sha256 !== 'string' || !(file.sha256 === '' || /^[0-9a-f]{64}$/.test(file.sha256))) {
        throw invalid(`${fileAt}.sha256 must be '' or a lowercase 64-hex digest`);
      }
      if (typeof file.existedBefore !== 'boolean') throw invalid(`${fileAt}.existedBefore must be a boolean`);
      return { path: file.path, backupPath: file.backupPath, sha256: file.sha256, existedBefore: file.existedBefore };
    });
    return { id: entry.id, createdAt: entry.createdAt, pinned: entry.pinned, host: entry.host, files };
  });
  return { backups };
}

function loadManifest(root: string): BackupManifest {
  const manifestPath = join(root, 'manifest.json');
  if (!existsSync(manifestPath)) return { backups: [] };
  return parseBackupManifest(JSON.parse(readFileSync(manifestPath, 'utf8')) as unknown, manifestPath);
}

function saveManifest(root: string, manifest: BackupManifest): void {
  atomicWrite(join(root, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
}

/**
 * The one platform-aware normalization every destination comparison in
 * restore goes through (ADR 0040): the resolved absolute path, case-folded
 * on win32 where a case variant names the same physical file. Elsewhere
 * case is significant — a case variant is a different file and must not
 * fold. An exact-string comparison against a stored path would let a
 * case-variant manifest destination slip past the ledger guard on win32
 * even though confinement (correctly) folds.
 */
function normalizePathForComparison(path: string): string {
  const resolved = resolve(path);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isPathInside(root: string, candidate: string): boolean {
  const r = normalizePathForComparison(root);
  const c = normalizePathForComparison(candidate);
  return c === r || c.startsWith(r + sep);
}

/**
 * Restore confinement (ADR 0040): a recorded destination is legal only when
 * it is one of the roots setup itself writes to for this host — the merged
 * config file itself, plus (opencode only) the copied plugin path and
 * everything under the host skills directory. A hand-edited manifest with
 * self-consistent bytes and hash must not be able to steer restore writes
 * or deletions to arbitrary absolute paths outside those roots.
 */
function isAllowedBackupDestination(host: SetupHost, opts: BackupServiceOptions, destination: string): boolean {
  const configPath = resolve(opts.configPath ?? defaultConfigPath(host));
  const resolved = resolve(destination);
  const samePath = (a: string, b: string): boolean =>
    normalizePathForComparison(a) === normalizePathForComparison(b);
  if (samePath(resolved, configPath)) return true;
  if (host === 'opencode') {
    const pluginPath = join(resolve(opts.pluginsDir ?? defaultPluginsDir()), 'gentle-mcp.ts');
    if (samePath(resolved, pluginPath)) return true;
    const skillsRoot = resolve(opts.skillsDir ?? join(dirname(configPath), 'skills'));
    if (isPathInside(skillsRoot, resolved) && !samePath(resolved, skillsRoot)) return true;
  }
  return false;
}

/**
 * The physical location of a path: `realpath` of the file itself when it
 * exists (resolving a symlinked final component too), else `realpath` of
 * its nearest existing ancestor joined with the remaining segments. This
 * is the authority lexical confinement cannot be: a directory junction
 * planted inside an owned root resolves here to where writes and removals
 * would actually land.
 */
function physicalLocation(path: string): string {
  const resolved = resolve(path);
  let current = resolved;
  const remainder: string[] = [];
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) break;
    remainder.unshift(basename(current));
    current = parent;
  }
  const real = realpathSync(current);
  return remainder.length === 0 ? real : join(real, ...remainder);
}

/**
 * Physical confinement at restore VERIFY (ADR 0040), on top of the lexical
 * checks: the destination's real location must stay inside the realpath of
 * its owning root — the skills root realpath for subtree destinations, or,
 * for the exact config/plugin files, the expected location (realpath of
 * the containing directory plus the file name, so a symlinked final
 * component resolving elsewhere refuses). Comparing realpath-to-realpath
 * keeps legitimate layouts whose roots sit under symlinked directories
 * (macOS `/var` -> `/private/var` style) passing.
 */
function assertBackupDestinationPhysicallyConfined(
  host: SetupHost,
  opts: BackupServiceOptions,
  backupId: string,
  destination: string,
): void {
  const outside = (): Error =>
    new Error(
      `backup verification failed: destination for backup ${backupId} is outside the owned roots for host ${host}: ${destination}`,
    );
  try {
    const configPath = resolve(opts.configPath ?? defaultConfigPath(host));
    const physicalDestination = physicalLocation(destination);
    const samePath = (a: string, b: string): boolean =>
      normalizePathForComparison(a) === normalizePathForComparison(b);
    const expectedFileLocation = (filePath: string): string =>
      join(physicalLocation(dirname(filePath)), basename(filePath));
    if (samePath(destination, configPath)) {
      if (!samePath(physicalDestination, expectedFileLocation(configPath))) throw outside();
      return;
    }
    if (host === 'opencode') {
      const pluginPath = join(resolve(opts.pluginsDir ?? defaultPluginsDir()), 'gentle-mcp.ts');
      if (samePath(destination, pluginPath)) {
        if (!samePath(physicalDestination, expectedFileLocation(pluginPath))) throw outside();
        return;
      }
      const skillsRoot = resolve(opts.skillsDir ?? join(dirname(configPath), 'skills'));
      const realSkillsRoot = physicalLocation(skillsRoot);
      if (isPathInside(realSkillsRoot, physicalDestination) && !samePath(physicalDestination, realSkillsRoot)) return;
    }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('backup verification failed:')) throw error;
    throw outside();
  }
  throw outside();
}

function backupDirFor(root: string, backupId: string): string {
  if (!BACKUP_ID_RE.test(backupId)) throw new Error(`invalid backup id ${backupId}`);
  const dir = join(resolve(root), backupId);
  if (dirname(dir) !== resolve(root)) throw new Error(`backup id ${backupId} escapes the backups root`);
  return dir;
}

function storedPathFor(root: string, record: BackupRecord, file: BackupFileRecord): string {
  const backupDir = backupDirFor(root, record.id);
  const stored = resolve(backupDir, file.backupPath);
  if (!isPathInside(backupDir, stored)) {
    throw new Error(`backup verification failed: backed-up path for ${file.path} escapes its backup directory`);
  }
  return stored;
}

function nextBackupId(root: string, manifest: BackupManifest, nowIso: string): string {
  const prefix = nowIso.replace(/[^0-9A-Za-z-]/g, '-');
  let seq = 0;
  for (const record of manifest.backups) {
    if (!record.id.startsWith(`${prefix}-`)) continue;
    const tail = Number.parseInt(record.id.slice(prefix.length + 1), 10);
    if (Number.isInteger(tail) && tail >= seq) seq = tail + 1;
  }
  let candidate = `${prefix}-${String(seq).padStart(6, '0')}`;
  while (existsSync(join(root, candidate)) || manifest.backups.some((b) => b.id === candidate)) {
    seq += 1;
    candidate = `${prefix}-${String(seq).padStart(6, '0')}`;
  }
  return candidate;
}

interface SnapshotDestination {
  path: string;
  existed: boolean;
}

/** Snapshot the given destinations (taken BEFORE any write) and record them in the host manifest. */
function createManagedBackup(host: SetupHost, root: string, destinations: readonly SnapshotDestination[], nowIso: string): BackupRecord {
  const manifest = loadManifest(root);
  const id = nextBackupId(root, manifest, nowIso);
  const dir = join(root, id);
  mkdirSync(join(dir, 'files'), { recursive: true });
  const files: BackupFileRecord[] = destinations.map((dest, index) => {
    if (!dest.existed) return { path: dest.path, backupPath: '', sha256: '', existedBefore: false };
    const backupPath = `files/${index}`;
    copyFileSync(dest.path, join(dir, backupPath));
    return { path: dest.path, backupPath, sha256: sha256FileHex(dest.path), existedBefore: true };
  });
  const record: BackupRecord = { id, createdAt: nowIso, pinned: false, host, files };
  atomicWrite(join(dir, 'manifest.json'), `${JSON.stringify(record, null, 2)}\n`);
  saveManifest(root, { backups: [...manifest.backups, record] });
  return record;
}

/**
 * Remove one backup, manifest-first (the order pruning uses): the filtered
 * manifest is persisted BEFORE the directory is deleted, so a manifest-save
 * failure leaves directory and entry consistent together — never a ghost
 * entry listing a backup whose directory is gone. If the directory removal
 * then fails, only an invisible orphan directory remains.
 */
function removeBackupRecord(root: string, backupId: string): void {
  const dir = backupDirFor(root, backupId);
  const manifest = loadManifest(root);
  saveManifest(root, { backups: manifest.backups.filter((b) => b.id !== backupId) });
  rmSync(dir, { recursive: true, force: true });
}

/** Best-effort removal of a backup a failed setup just created: dir plus manifest entry. */
function discardManagedBackup(root: string, backupId: string): void {
  try {
    removeBackupRecord(root, backupId);
  } catch {
    // Never mask the setup failure that triggered the rollback. A failed
    // manifest save leaves dir and entry consistent (removeBackupRecord
    // deletes the directory only after that save succeeds).
  }
}

/**
 * Apply the retention policy to one host manifest; returns the pruned ids,
 * oldest first. The filtered manifest is persisted BEFORE any directory is
 * deleted: a failure in between can leave orphan directories (invisible to
 * list/restore, which read the manifest), never ghost entries listing
 * backups whose directories are gone.
 */
function pruneManagedBackups(root: string, keep: number, protectedBackupId?: string): string[] {
  const manifest = loadManifest(root);
  const { pruneIds } = planRetention(manifest.backups, keep, protectedBackupId);
  if (pruneIds.length === 0) return pruneIds;
  saveManifest(root, { backups: manifest.backups.filter((b) => !pruneIds.includes(b.id)) });
  for (const id of pruneIds) rmSync(backupDirFor(root, id), { recursive: true, force: true });
  return pruneIds;
}

function summaryOf(host: SetupHost, record: BackupRecord): BackupSummary {
  return {
    host,
    id: record.id,
    createdAt: record.createdAt,
    pinned: record.pinned,
    fileCount: record.files.length,
    files: record.files.map((file) => ({ ...file })),
  };
}

function findBackup(manifest: BackupManifest, host: SetupHost, backupId: string | undefined): BackupRecord {
  if (backupId === undefined) {
    const newest = sortBackupsNewestFirst(manifest.backups)[0];
    if (newest === undefined) throw new Error(`no managed backups for host ${host}`);
    return newest;
  }
  const found = manifest.backups.find((b) => b.id === backupId);
  if (found === undefined) throw new Error(`unknown backup ${backupId} for host ${host}`);
  return found;
}

/** Managed backups retained for a host, newest first. Legacy `.bak` files are never listed. */
export async function listBackups(host: SetupHost, opts: BackupServiceOptions = {}): Promise<BackupSummary[]> {
  const kind = assertBackupHost(host);
  const manifest = loadManifest(backupsRootFor(kind, opts));
  return sortBackupsNewestFirst(manifest.backups).map((record) => summaryOf(kind, record));
}

function writeBytesAtomic(path: string, bytes: Buffer) {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.tmp-${process.pid}`;
  try {
    writeFileSync(temp, bytes);
    renameSync(temp, path);
  } catch (error) {
    try {
      unlinkSync(temp);
    } catch {
      // Temp already gone; surface the original error.
    }
    throw error;
  }
}

/**
 * Restore a managed backup (the newest by default). Phase one verifies every
 * backed-up file against its manifest hash and refuses before writing a
 * single byte on any mismatch; phase two writes the snapshot back, except
 * for ledgered destinations the user has modified since setup — those are
 * preserved byte-identical and reported kept-modified, never overwritten.
 */
export async function restoreBackup(host: SetupHost, opts: RestoreBackupOptions = {}): Promise<RestoreResult> {
  const kind = assertBackupHost(host);
  const root = backupsRootFor(kind, opts);
  const manifest = loadManifest(root);
  const record = findBackup(manifest, kind, opts.backupId);
  backupDirFor(root, record.id);

  // VERIFY: every backed-up byte must hash to the manifest before anything moves.
  const storedByDestination = new Map<string, string>();
  for (const file of record.files) {
    if (!isAbsolute(file.path)) {
      throw new Error(`backup verification failed: destination for backup ${record.id} is not an absolute path: ${file.path}`);
    }
    if (!isAllowedBackupDestination(kind, opts, file.path)) {
      throw new Error(
        `backup verification failed: destination for backup ${record.id} is outside the owned roots for host ${kind}: ${file.path}`,
      );
    }
    // Physical confinement is the authority (ADR 0040): lexical checks pass
    // a destination routed through a junction planted inside an owned
    // root, so every record — writes and existedBefore:false removals
    // alike — must also stay inside its root's realpath, before any write.
    assertBackupDestinationPhysicallyConfined(kind, opts, record.id, file.path);
    if (!file.existedBefore) {
      // A genuine removal record carries no backed-up bytes (creation writes
      // sha256:'' and backupPath:''). Enforce it here, before any write: an
      // entry claiming a hash would defeat the kept-modified guard below,
      // which compares the destination's current hash against this manifest
      // hash — a hand-edited entry could match a user-modified file's bytes
      // and get them unlinked.
      if (file.sha256 !== '' || file.backupPath !== '') {
        throw new Error(
          `backup verification failed: ${file.path} did not exist before the snapshot but records backed-up bytes (sha256 and backupPath must be empty)`,
        );
      }
      continue;
    }
    if (file.backupPath.length === 0) {
      throw new Error(`backup verification failed: ${file.path} existed before the snapshot but has no backed-up bytes`);
    }
    const stored = storedPathFor(root, record, file);
    storedByDestination.set(file.path, stored);
    if (!existsSync(stored)) {
      throw new Error(`backup verification failed: missing backed-up file for ${file.path} (${stored})`);
    }
    const actual = sha256FileHex(stored);
    if (actual !== file.sha256) {
      throw new Error(`backup verification failed: hash mismatch for ${file.path} (${stored}): manifest ${file.sha256}, on disk ${actual}`);
    }
  }

  // PLAN: classify every destination before writing any of them. The 0056
  // ledger, when state recorded one, proves which current bytes are still
  // setup's; a ledgered destination whose bytes differ from BOTH the ledger
  // hash and the backup hash is the user's now and is kept untouched.
  const store = opts.store ?? new JsonStateStore();
  const ledger = new Map<string, string>();
  // Ledger protection is reported honestly: it is active only when a setup
  // record for this host was actually loaded from the named project state.
  // With no projectPath, or a project holding no such record, the ledger is
  // empty and wholesale files lose the preservation guard (documented
  // pre-ledger semantics) — the result must say so instead of staying silent.
  let ledgerProtection: RestoreResult['ledgerProtection'] = 'unavailable';
  if (opts.projectPath !== undefined) {
    const state = store.load(resolve(opts.projectPath));
    const setupRecord = state?.setups[kind];
    if (setupRecord !== undefined) ledgerProtection = 'active';
    for (const entry of setupRecord?.installedFiles ?? []) {
      ledger.set(normalizePathForComparison(entry.path), entry.sha256);
    }
  }
  const restored: string[] = [];
  const removed: string[] = [];
  const keptModified: KeptModifiedFile[] = [];
  const alreadyAbsent: string[] = [];
  interface PlannedWrite { file: BackupFileRecord; action: 'restore' | 'remove' | 'keep' | 'absent' }
  const planned: PlannedWrite[] = [];
  for (const file of record.files) {
    const destExists = existsSync(file.path);
    if (destExists && !statSync(file.path).isFile()) {
      throw new Error(`backup restore refused: destination is not a file: ${file.path}`);
    }
    const currentHash = destExists ? sha256FileHex(file.path) : null;
    const ledgerHash = ledger.get(normalizePathForComparison(file.path));
    if (
      destExists &&
      currentHash !== null &&
      ledgerHash !== undefined &&
      currentHash !== ledgerHash &&
      currentHash !== file.sha256
    ) {
      keptModified.push({ path: file.path, expectedSha256: ledgerHash, actualSha256: currentHash });
      planned.push({ file, action: 'keep' });
    } else if (file.existedBefore) {
      restored.push(file.path);
      planned.push({ file, action: 'restore' });
    } else if (destExists) {
      removed.push(file.path);
      planned.push({ file, action: 'remove' });
    } else {
      alreadyAbsent.push(file.path);
      planned.push({ file, action: 'absent' });
    }
  }

  const dryRun = opts.dryRun ?? false;
  if (!dryRun) {
    for (const { file, action } of planned) {
      if (action === 'restore') writeBytesAtomic(file.path, readFileSync(storedByDestination.get(file.path)!));
      else if (action === 'remove' && existsSync(file.path)) unlinkSync(file.path);
    }
  }
  return { host: kind, backupId: record.id, dryRun, restored, removed, keptModified, alreadyAbsent, ledgerProtection };
}

/** Delete one managed backup: directory plus manifest entry. Pinned backups refuse. */
export async function deleteBackup(
  host: SetupHost,
  opts: BackupServiceOptions & { backupId: string },
): Promise<{ host: SetupHost; backupId: string; deleted: true }> {
  const kind = assertBackupHost(host);
  if (!opts.backupId) throw new Error('deleteBackup requires a backupId');
  const root = backupsRootFor(kind, opts);
  const manifest = loadManifest(root);
  const record = findBackup(manifest, kind, opts.backupId);
  if (record.pinned) throw new Error(`backup ${record.id} is pinned; unpin it before deleting`);
  removeBackupRecord(root, record.id);
  return { host: kind, backupId: record.id, deleted: true };
}

/** Pin or unpin one managed backup; pinned backups are exempt from retention pruning. */
export async function setBackupPinned(
  host: SetupHost,
  opts: BackupServiceOptions & { backupId: string; pinned: boolean },
): Promise<BackupSummary> {
  const kind = assertBackupHost(host);
  if (!opts.backupId) throw new Error('setBackupPinned requires a backupId');
  const root = backupsRootFor(kind, opts);
  const manifest = loadManifest(root);
  const record = findBackup(manifest, kind, opts.backupId);
  const updated: BackupRecord = { ...record, pinned: opts.pinned };
  saveManifest(root, { backups: manifest.backups.map((b) => (b.id === record.id ? updated : b)) });
  const dir = backupDirFor(root, record.id);
  if (existsSync(dir)) atomicWrite(join(dir, 'manifest.json'), `${JSON.stringify(updated, null, 2)}\n`);
  return summaryOf(kind, updated);
}

function serialize(config: ConfigObject): string {
  return `${JSON.stringify(config, null, 2)}\n`;
}

function atomicWrite(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.tmp-${process.pid}`;
  try {
    writeFileSync(temp, content);
    renameSync(temp, path);
  } catch (error) {
    try {
      unlinkSync(temp);
    } catch {
      // Temp already gone; surface the original error.
    }
    throw error;
  }
}

interface ExistingConfig {
  exists: boolean;
  raw?: string;
  config: ConfigObject;
}

function readConfig(path: string): ExistingConfig {
  if (!existsSync(path)) return { exists: false, config: {} };
  const raw = readFileSync(path, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    // Abort untouched: no backup, no write, no state (callers read before writing).
    throw new Error(`invalid JSON in config ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`invalid config ${path}: expected a JSON object`);
  }
  return { exists: true, raw, config: parsed as ConfigObject };
}

interface PluginPlan {
  pluginPath: string;
  desired: string;
  previous?: string;
  changed: boolean;
}

interface SkillFilePlan {
  skill: string;
  destPath: string;
  desired: string;
  previous?: string;
  changed: boolean;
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
 * Every canonical skill under the package `skills/` directory, copied
 * byte-for-byte by `setup opencode` into `<skillsRoot>/<name>/`, where the
 * skills root is `<configDir>/skills` by default or the explicit `skillsDir`
 * override (which keeps meaning the skills root, with one subdir per skill).
 * Each skill contributes its `SKILL.md` plus every file under `references/`.
 * Repo root is two levels up from dist/server/setup.js (or src/server/setup.ts).
 */
function planSkills(opts: SetupOptions, configPath: string): SkillFilePlan[] {
  const skillsRoot = resolve(opts.skillsDir ?? join(dirname(configPath), 'skills'));
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const canonicalRoot = join(repoRoot, 'skills');
  const names = existsSync(canonicalRoot)
    ? readdirSync(canonicalRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
        .map((entry) => entry.name)
        .sort()
    : [];
  const plans: SkillFilePlan[] = [];
  for (const skill of names) {
    const skillDir = join(canonicalRoot, skill);
    for (const rel of ['SKILL.md', ...referenceRelPaths(skillDir)]) {
      const desired = readFileSync(join(skillDir, rel), 'utf8');
      const destPath = join(skillsRoot, skill, rel);
      const previous = existsSync(destPath) ? readFileSync(destPath, 'utf8') : undefined;
      plans.push({ skill, destPath, desired, previous, changed: previous !== desired });
    }
  }
  return plans;
}

function planPlugin(opts: SetupOptions, entrypoint: string): PluginPlan {
  const pluginsDir = resolve(opts.pluginsDir ?? defaultPluginsDir());
  const pluginPath = join(pluginsDir, 'gentle-mcp.ts');
  // From dist/server/setup.js or src/server/setup.ts, two levels up is the repo root.
  const sourcePath = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'plugins', 'opencode', 'gentle-mcp.ts');
  // The token sits inside a single-quoted JS string in the plugin source, so the
  // replacement must be JS-escaped: on Windows a raw path would be mangled by
  // backslash escapes (\U, \d, \t...) when the copied plugin is parsed. A replacer
  // function keeps `$` sequences in the path literal.
  const escaped = entrypoint.replaceAll('\\', '\\\\').replaceAll("'", "\\'");
  const desired = readFileSync(sourcePath, 'utf8').replaceAll(PLUGIN_TOKEN, () => escaped);
  const previous = existsSync(pluginPath) ? readFileSync(pluginPath, 'utf8') : undefined;
  return { pluginPath, desired, previous, changed: previous !== desired };
}

/** Tokens for `engram setup <agent>` derived from the MCP command template. */
function engramSetupTokens(engramCommand: readonly string[], host: SetupHost): string[] {
  const base = engramCommand[engramCommand.length - 1] === 'mcp' ? engramCommand.slice(0, -1) : [...engramCommand];
  return [...base, 'setup', host === 'claude' ? 'claude-code' : 'opencode'];
}

/**
 * Run Engram's own host setup so its plugin (always-on memory protocol)
 * lands in the host, using the same spawn path as verification (so .cmd
 * shims work on Windows). Non-interactive: the agent argument is always
 * passed, and stdin is closed immediately. Any failure throws and the
 * caller's rollback restores every byte this setup touched.
 */
async function runEngramPluginSetup(tokens: readonly string[], projectRoot: string): Promise<void> {
  const child = spawnVerifyCommand(tokens, {
    cwd: resolve(projectRoot),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    stderr = (stderr + chunk).slice(-2048);
  });
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', () => {});
  child.stdin.end();
  const timer = setTimeout(() => child.kill('SIGKILL'), 120_000);
  try {
    const code = await new Promise<number | null>((resolvePromise, reject) => {
      child.on('error', reject);
      child.on('exit', (exitCode) => resolvePromise(exitCode));
    });
    if (code !== 0) {
      throw new Error(
        `engram plugin setup failed (exit ${code})${stderr.trim() ? `: ${stderr.trim()}` : ''}`,
      );
    }
  } finally {
    clearTimeout(timer);
    try {
      child.kill('SIGKILL');
    } catch {
      // Already exited.
    }
  }
}

export async function setupHost(host: SetupHost, opts: SetupOptions): Promise<SetupResult> {
  const store = opts.store ?? new JsonStateStore();
  const nowIso = (opts.now ?? new Date()).toISOString();
  const projectRoot = resolve(opts.projectPath);
  const entrypoint = resolve(opts.entrypoint);
  const configPath = resolve(opts.configPath ?? defaultConfigPath(host));

  // Engram preflight happens before any backup/write/state: an unresolvable
  // binary must leave the machine exactly as it was.
  const engramCommand = opts.registerEngram ? assertEngramCommandResolvable(opts.engramCommand) : undefined;
  const codegraphCommand = opts.registerCodegraph ? assertCodegraphCommandResolvable(opts.codegraphCommand) : undefined;
  const context7Url = opts.registerContext7 ? assertContext7Url(opts.context7Url) : undefined;
  const runPluginSetup = engramCommand !== undefined && opts.engramPluginSetup !== false;
  const pluginSetupTokens = runPluginSetup ? engramSetupTokens(engramCommand, host) : undefined;

  const existing = readConfig(configPath);
  const currentState = store.load(projectRoot); // validates the project root before any write
  const gentlePlan = host === 'claude' ? mergeClaudeConfig(existing.config, entrypoint) : mergeOpenCodeConfig(existing.config, entrypoint);
  // Both entries merge into ONE plan, so setup takes one backup and one
  // atomic write for the whole transaction.
  let plan = gentlePlan;
  let configChanged = gentlePlan.changed;
  if (engramCommand !== undefined) {
    plan = mergeServerEntry(plan.config, host, 'engram', engramEntryFor(host, engramCommand));
    configChanged ||= plan.changed;
  }
  if (codegraphCommand !== undefined) {
    plan = mergeServerEntry(plan.config, host, 'codegraph', engramEntryFor(host, codegraphCommand));
    configChanged ||= plan.changed;
  }
  if (context7Url !== undefined) {
    plan = mergeServerEntry(plan.config, host, 'context7', context7EntryFor(host, context7Url));
    configChanged ||= plan.changed;
  }
  const plugin = host === 'opencode' ? planPlugin(opts, entrypoint) : undefined;
  const skillPlan = host === 'opencode' ? planSkills(opts, configPath) : [];
  // Files setup owns wholesale — copied whole, never merged into shared
  // state: the OpenCode plugin copy and every copied skill file. For the
  // claude host this list is empty: claude setup writes only a merged entry
  // into the shared config, and merged bytes are never ledgered.
  const ledgerPaths: string[] = [
    ...(plugin ? [plugin.pluginPath] : []),
    ...skillPlan.map((file) => file.destPath),
  ];
  const changed = configChanged || (plugin?.changed ?? false) || skillPlan.some((file) => file.changed);

  if (opts.dryRun) {
    return {
      host,
      configPath,
      entrypoint,
      changed,
      dryRun: true,
      pluginPath: plugin?.pluginPath,
      ...(engramCommand !== undefined ? { engramCommand, engramPluginSetup: runPluginSetup } : {}),
    ...(codegraphCommand !== undefined ? { codegraphCommand } : {}),
    ...(context7Url !== undefined ? { context7Url } : {}),
      ...(host === 'opencode'
        ? {
            workflowSkillPaths: skillPlan.filter((file) => file.skill === 'workflow').map((file) => file.destPath),
            skillPaths: skillPlan.map((file) => file.destPath),
          }
        : {}),
    };
  }

  let backupPath: string | undefined;
  let managedBackup: BackupRecord | undefined;
  const managedBackupsRoot = backupsRootFor(host, { configPath, backupsDir: opts.backupsDir });
  // Writes, verification and the state save share one try: a failure in any
  // phase (including the writes themselves) rolls every byte back, so a
  // failed setup never leaves live entries without an ownership record.
  let installedFiles: InstalledFileRecord[] = [];
  const saveRecord = () => {
    // Reload inside the lock: another process may have written tasks or
    // reviews while our verification ran; merge onto that freshest state.
    const fresh = store.load(projectRoot) ?? currentState ?? initialState(projectRoot, nowIso);
    const existingEngram = fresh.setups[host]?.engram;
    const next = withSetup(fresh, host, {
      configPath,
      entrypoint,
      registeredAt: nowIso,
      // Re-setup replaces the ledger with the hashes of the bytes this run
      // left on disk, so bytes setup just (re)wrote are owned as installed.
      installedFiles,
      ...(engramCommand !== undefined
        ? {
            engram: {
              command: [...engramCommand],
              registeredAt: nowIso,
              // Plugin setup ran this run -> record it fresh; skipped this
              // run -> preserve the previous plugin record untouched.
              ...(runPluginSetup
                ? { pluginSetupAt: nowIso, pluginSetupCommand: [...pluginSetupTokens!] }
                : {
                    ...(existingEngram?.pluginSetupAt !== undefined ? { pluginSetupAt: existingEngram.pluginSetupAt } : {}),
                    ...(existingEngram?.pluginSetupCommand !== undefined
                      ? { pluginSetupCommand: [...existingEngram.pluginSetupCommand] }
                      : {}),
                  }),
            },
          }
        : {}),
      ...(codegraphCommand !== undefined ? { codegraph: { command: [...codegraphCommand], registeredAt: nowIso } } : {}),
      ...(context7Url !== undefined ? { context7: { url: context7Url, registeredAt: nowIso } } : {}),
    });
    store.save(projectRoot, next);
  };
  try {
    // Managed snapshot (ADR 0040) BEFORE any write: the exact prior state of
    // every destination this run is about to change — the merged config when
    // it changes, the copied plugin and skill files when they change. The
    // legacy `<config>.bak-<ts>` copy below is kept untouched alongside it.
    const snapshotDestinations: SnapshotDestination[] = [
      ...(configChanged ? [{ path: configPath, existed: existing.exists }] : []),
      ...(plugin?.changed ? [{ path: plugin.pluginPath, existed: plugin.previous !== undefined }] : []),
      ...skillPlan.filter((file) => file.changed).map((file) => ({ path: file.destPath, existed: file.previous !== undefined })),
    ];
    if (snapshotDestinations.length > 0) {
      managedBackup = createManagedBackup(host, managedBackupsRoot, snapshotDestinations, nowIso);
    }
    if (configChanged) {
      if (existing.exists) {
        backupPath = backupPathFor(configPath, nowIso);
        copyFileSync(configPath, backupPath);
      }
      atomicWrite(configPath, serialize(plan.config));
    }
    if (plugin?.changed) atomicWrite(plugin.pluginPath, plugin.desired);
    for (const file of skillPlan) {
      if (file.changed) atomicWrite(file.destPath, file.desired);
    }
    await verifyEntrypoint(entrypoint, projectRoot);
    if (engramCommand !== undefined) await verifyEngramCommand(engramCommand, projectRoot);
    if (codegraphCommand !== undefined) await verifyCodegraphCommand(codegraphCommand, projectRoot);
    if (context7Url !== undefined) await verifyContext7Command(context7Url);
    if (runPluginSetup) await runEngramPluginSetup(pluginSetupTokens!, projectRoot);
    // Record the ledger only once every write and verification above has
    // succeeded, hashing the exact bytes now on disk. A hashing failure
    // lands in the same catch as any other failure and rolls every byte back.
    installedFiles = ledgerPaths.map((path) => ({ path, sha256: sha256FileHex(path) }));
    if (store.withLock) store.withLock(projectRoot, saveRecord);
    else saveRecord();
  } catch (error) {
    // A failed setup rolls its managed snapshot back too: no manifest entry
    // may point at bytes this run never finished installing.
    if (managedBackup !== undefined) discardManagedBackup(managedBackupsRoot, managedBackup.id);
    // Roll back every byte this call touched, then fail loud.
    if (configChanged) {
      if (existing.exists && existing.raw !== undefined) atomicWrite(configPath, existing.raw);
      else if (existsSync(configPath)) unlinkSync(configPath);
    }
    if (plugin?.changed) {
      if (plugin.previous !== undefined) atomicWrite(plugin.pluginPath, plugin.previous);
      else if (existsSync(plugin.pluginPath)) unlinkSync(plugin.pluginPath);
    }
    for (const file of skillPlan) {
      if (!file.changed) continue;
      if (file.previous !== undefined) atomicWrite(file.destPath, file.previous);
      else if (existsSync(file.destPath)) unlinkSync(file.destPath);
    }
    throw error;
  }

  // Retention runs only after the setup itself succeeded; a pruning failure
  // is reported as a warning and never fails an already-successful setup.
  let backupsPruned: string[] | undefined;
  const warnings: string[] = [];
  if (managedBackup !== undefined) {
    try {
      backupsPruned = pruneManagedBackups(
        managedBackupsRoot,
        opts.backupRetentionKeep ?? BACKUP_RETENTION_DEFAULT,
        managedBackup.id,
      );
    } catch (error) {
      warnings.push(`backup retention pruning failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  return {
    host,
    configPath,
    entrypoint,
    changed,
    dryRun: false,
    backupPath,
    ...(managedBackup !== undefined ? { backupId: managedBackup.id } : {}),
    ...(backupsPruned !== undefined && backupsPruned.length > 0 ? { backupsPruned } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
    pluginPath: plugin?.pluginPath,
    ...(engramCommand !== undefined ? { engramCommand, engramPluginSetup: runPluginSetup } : {}),
    ...(codegraphCommand !== undefined ? { codegraphCommand } : {}),
    ...(context7Url !== undefined ? { context7Url } : {}),
    ...(host === 'opencode'
      ? {
          workflowSkillPaths: skillPlan.filter((file) => file.skill === 'workflow').map((file) => file.destPath),
          skillPaths: skillPlan.map((file) => file.destPath),
        }
      : {}),
  };
}

export async function uninstallHost(host: SetupHost, opts: SetupOptions): Promise<SetupResult> {
  const store = opts.store ?? new JsonStateStore();
  const nowIso = (opts.now ?? new Date()).toISOString();
  const projectRoot = resolve(opts.projectPath);
  const entrypoint = resolve(opts.entrypoint);
  const configPath = resolve(opts.configPath ?? defaultConfigPath(host));

  const existing = readConfig(configPath);
  const currentState = store.load(projectRoot);
  const gentleRemoval = host === 'claude' ? removeClaudeEntry(existing.config) : removeOpenCodeEntry(existing.config);
  // External entries come out only when state recorded that WE registered
  // them for this host; a hand-added entry is someone else's config. Each
  // removal chains onto the previous plan so one write removes them all.
  let plan = gentleRemoval;
  let configChanged = gentleRemoval.changed;
  let engramRemoved = false;
  let codegraphRemoved = false;
  let context7Removed = false;
  for (const name of ['engram', 'codegraph', 'context7'] as const) {
    const recorded = currentState?.setups[host]?.[name] !== undefined;
    if (!recorded) continue;
    const removal = removeServerEntry(plan.config, host, name);
    plan = removal;
    configChanged ||= removal.changed;
    // Single meaning in every mode: true only when a recorded entry was
    // actually deleted in this run (dry-run reports false below).
    if (name === 'engram') engramRemoved = removal.changed;
    if (name === 'codegraph') codegraphRemoved = removal.changed;
    if (name === 'context7') context7Removed = removal.changed;
  }

  // The ownership ledger (ADR 0038), when state recorded one: a ledgered
  // file whose current SHA-256 differs from the installed bytes is the
  // user's now and must never be removed, even when a legacy check below
  // would still call it ours. The ledger only ever vetoes removals the
  // legacy checks already planned — it never expands the removal set — and
  // with no ledger (legacy install) nothing here changes today's behaviour.
  const ledger = currentState?.setups[host]?.installedFiles;
  const ledgerPlan =
    ledger !== undefined
      ? planUninstall(ledger, (path) => (existsSync(path) ? sha256FileHex(path) : null))
      : undefined;
  // Audit (feature 0058 correction): planUninstall itself hashes each
  // record's own path, so it never joins an external destination against
  // ledger keys; but these veto/report sets DO join stored record paths
  // against locally derived plugin/skill paths, which on win32 may be
  // case variants (e.g. an upper-cased --plugins-dir). Normalize both
  // sides with the same helper restore uses, or the veto misses.
  const ledgerKeepModified = new Set(
    ledgerPlan?.keepModified.map((file) => normalizePathForComparison(file.path)) ?? [],
  );

  let pluginPath: string | undefined;
  let pluginRemoved = false;
  let pluginKept = false;
  let pluginContent: string | undefined;
  let skillPlans: SkillFilePlan[] = [];
  if (host === 'opencode') {
    pluginPath = join(resolve(opts.pluginsDir ?? defaultPluginsDir()), 'gentle-mcp.ts');
    if (existsSync(pluginPath)) {
      // Only remove a copy that is verifiably ours (it embeds our entrypoint,
      // in raw form or JS-escaped as written into the copied plugin file) —
      // and, when the plugin copy is ledgered, only at the installed bytes.
      const content = readFileSync(pluginPath, 'utf8');
      pluginContent = content;
      const escaped = entrypoint.replaceAll('\\', '\\\\').replaceAll("'", "\\'");
      const embedded = content.includes(entrypoint) || content.includes(escaped);
      pluginRemoved = embedded && !ledgerKeepModified.has(normalizePathForComparison(pluginPath));
      pluginKept = !pluginRemoved;
    }
  }

  // Copied skills are removed per skill, all-or-nothing: a skill's existing
  // files are removed only when every one is byte-identical to canonical. If
  // any file of that skill differs, every file of that skill is kept and
  // reported, never a half-removed skill; other untouched skills still go.
  let workflowSkillPaths: string[] | undefined;
  let workflowSkillRemoved = false;
  let workflowSkillKept = false;
  let skillsRemoved: string[] = [];
  let skillsKept: string[] = [];
  const skillRemovals: string[] = [];
  if (host === 'opencode') {
    const skillPlan = planSkills(opts, configPath);
    skillPlans = skillPlan;
    workflowSkillPaths = skillPlan.filter((file) => file.skill === 'workflow').map((file) => file.destPath);
    const bySkill = new Map<string, SkillFilePlan[]>();
    for (const file of skillPlan) {
      const group = bySkill.get(file.skill) ?? [];
      group.push(file);
      bySkill.set(file.skill, group);
    }
    for (const [skill, files] of bySkill) {
      const existingFiles = files.filter((file) => existsSync(file.destPath));
      if (existingFiles.length === 0) continue;
      const allIdentical = existingFiles.every((file) => readFileSync(file.destPath, 'utf8') === file.desired);
      if (allIdentical) {
        // The ledger vetoes individual files inside an otherwise removable
        // skill; a skill with any surviving file is reported kept, never
        // half-removed-and-reported-removed.
        const removable = existingFiles.filter(
          (file) => !ledgerKeepModified.has(normalizePathForComparison(file.destPath)),
        );
        skillRemovals.push(...removable.map((file) => file.destPath));
        if (removable.length === existingFiles.length) skillsRemoved.push(skill);
        else skillsKept.push(skill);
      } else {
        skillsKept.push(skill);
      }
    }
    workflowSkillRemoved = skillsRemoved.includes('workflow');
    workflowSkillKept = skillsKept.includes('workflow');
  }

  // Ledgered files this run will actually remove: hash-matching per the
  // ledger AND still planned for removal by the legacy checks above, in
  // ledger order. A hash-matching file the legacy checks keep (an untouched
  // sibling inside a skill kept whole) is reported through skillsKept, not
  // as removed.
  const plannedRemovals = new Set(
    [...skillRemovals, ...(pluginRemoved && pluginPath ? [pluginPath] : [])].map((path) =>
      normalizePathForComparison(path),
    ),
  );
  const ledgerRemoveSet = new Set((ledgerPlan?.remove ?? []).map((path) => normalizePathForComparison(path)));
  const ledgerRemoved =
    ledgerPlan !== undefined && ledger !== undefined
      ? ledger
          .filter(
            (record) =>
              ledgerRemoveSet.has(normalizePathForComparison(record.path)) &&
              plannedRemovals.has(normalizePathForComparison(record.path)),
          )
          .map((record) => record.path)
      : undefined;
  const ledgerGroups = (removed: string[]) =>
    ledgerPlan !== undefined
      ? { ledgerRemoved: removed, ledgerKeptModified: ledgerPlan.keepModified, ledgerAlreadyAbsent: ledgerPlan.alreadyAbsent }
      : {};

  const changed = configChanged || pluginRemoved || skillRemovals.length > 0;
  if (opts.dryRun) {
    return {
      host,
      configPath,
      entrypoint,
      changed,
      dryRun: true,
      pluginPath,
      pluginRemoved: false,
      pluginKept,
      engramRemoved: false,
      codegraphRemoved: false,
      context7Removed: false,
      ...(host === 'opencode'
        ? { workflowSkillPaths, workflowSkillRemoved: false, workflowSkillKept, skillsRemoved: [], skillsKept }
        : {}),
      ...ledgerGroups([]),
    };
  }

  let backupPath: string | undefined;
  try {
    if (configChanged) {
      if (existing.exists) {
        backupPath = backupPathFor(configPath, nowIso);
        copyFileSync(configPath, backupPath);
      }
      atomicWrite(configPath, serialize(plan.config));
    }
    if (pluginRemoved && pluginPath) unlinkSync(pluginPath);
    for (const destPath of skillRemovals) unlinkSync(destPath);
    if (currentState) {
      // Reload inside the lock so concurrent writes from another process
      // (tasks/reviews saved while we planned) are not overwritten.
      const saveRemoval = () => {
        const fresh = store.load(projectRoot);
        if (fresh) store.save(projectRoot, withoutSetup(fresh, host));
      };
      if (store.withLock) store.withLock(projectRoot, saveRemoval);
      else saveRemoval();
    }
  } catch (error) {
    // Roll back every byte this call touched, then fail loud. A failed state
    // save leaves the previous state file intact (atomic temp+rename), so
    // restoring config/plugin/skills re-aligns everything with that state.
    if (configChanged) {
      if (existing.exists && existing.raw !== undefined) atomicWrite(configPath, existing.raw);
      else if (existsSync(configPath)) unlinkSync(configPath);
    }
    if (pluginRemoved && pluginPath && pluginContent !== undefined) atomicWrite(pluginPath, pluginContent);
    for (const file of skillPlans) {
      if (skillRemovals.includes(file.destPath)) atomicWrite(file.destPath, file.previous ?? file.desired);
    }
    throw error;
  }
  return {
    host,
    configPath,
    entrypoint,
    changed,
    dryRun: false,
    backupPath,
    pluginPath,
    pluginRemoved,
    pluginKept,
    engramRemoved,
    codegraphRemoved,
    context7Removed,
    ...(host === 'opencode' ? { workflowSkillPaths, workflowSkillRemoved, workflowSkillKept, skillsRemoved, skillsKept } : {}),
    ...ledgerGroups(ledgerRemoved ?? []),
  };
}

/**
 * Spawn a verify target. Windows .cmd/.bat shims cannot be spawned directly
 * (Node refuses since CVE-2024-27980 hardening), so route them through
 * cmd.exe with a quoted command line; everything else spawns directly.
 */
function spawnVerifyCommand(tokens: readonly string[], options: SpawnOptions): ChildProcessWithoutNullStreams {
  // A bare name (`engram`) must be resolved through PATH/PATHEXT first: the
  // resolved shim may be a .cmd file Node cannot spawn directly.
  const effective =
    process.platform === 'win32' && !tokens[0].includes('/') && !tokens[0].includes('\\')
      ? [resolveOnPath(tokens[0]) ?? tokens[0], ...tokens.slice(1)]
      : tokens;
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(effective[0])) {
    // Node refuses to spawn .cmd/.bat directly (CVE-2024-27980 hardening).
    // Route through cmd.exe with verbatim arguments: each token is quoted
    // here (paths with spaces and cmd metacharacters survive) and Node
    // must not re-quote them. Tokens here are the locally configured
    // Engram command (the user's own setup input), never remote data.
    const comSpec = process.env.ComSpec ?? 'cmd.exe';
    const quote = (arg: string): string =>
      arg.length > 0 && !/[\s"&|<>^%]/.test(arg) ? arg : `"${arg.replaceAll('"', '\\"').replace(/\\+$/, (m) => m + m)}"`;
    const commandLine = effective.map(quote).join(' ');
    return spawn(comSpec, ['/d', '/c', `call ${commandLine}`], {
      ...options,
      windowsVerbatimArguments: true,
    }) as ChildProcessWithoutNullStreams;
  }
  return spawn(effective[0], [...effective.slice(1)], options) as ChildProcessWithoutNullStreams;
}

/** Spawn a command and prove initialize + required tools over stdio JSON-RPC. Always kills the child. */
async function verifyStdioCommand(
  tokens: readonly string[],
  requiredTools: readonly string[],
  label: string,
  projectPath: string,
  anyToolPattern?: RegExp,
): Promise<void> {
  const child = spawnVerifyCommand(tokens, {
    cwd: resolve(projectPath),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    stderr = (stderr + chunk).slice(-2048);
  });

  type Msg = { id?: number; result?: any; error?: any };
  const pending = new Map<number, (msg: Msg) => void>();
  let buffer = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    buffer += chunk;
    let newline = buffer.indexOf('\n');
    while (newline >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line) {
        try {
          const msg = JSON.parse(line) as Msg;
          if (typeof msg.id === 'number') pending.get(msg.id)?.(msg);
        } catch {
          // Non-JSON on stdout is a broken entrypoint; the sequence below will fail on timeout/exit.
        }
      }
      newline = buffer.indexOf('\n');
    }
  });

  const fail = (message: string) => new Error(`${label} verification failed: ${message}${stderr.trim() ? ` (${stderr.trim()})` : ''}`);
  let settled = false;
  const timer = setTimeout(() => {
    if (!settled) {
      settled = true;
      child.kill('SIGKILL');
    }
  }, 15_000);
  const exited = new Promise<never>((_resolve, reject) => {
    child.on('exit', (code) => reject(fail(`server exited with code ${code} before answering`)));
    child.on('error', (error) => reject(fail(error.message)));
  });
  const send = (id: number, method: string, params: unknown): Promise<Msg> =>
    new Promise((resolvePromise) => {
      pending.set(id, resolvePromise);
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  try {
    const sequence = (async () => {
      const initialize = await send(1, 'initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'gentle-mcp-verify', version: '0.0.0' },
      });
      if (initialize.error || !initialize.result) throw fail(`initialize answered ${JSON.stringify(initialize)}`);
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
      const list = await send(2, 'tools/list', {});
      const names = ((list.result?.tools ?? []) as Array<{ name: string }>).map((t) => t.name);
      for (const required of requiredTools) {
        if (!names.includes(required)) throw fail(`tools/list missing ${required}: ${JSON.stringify(names)}`);
      }
      if (anyToolPattern && !names.some((name) => anyToolPattern.test(name))) {
        throw fail(`tools/list has no tool matching ${anyToolPattern}: ${JSON.stringify(names)}`);
      }
      // Verification stops at tools/list: calling project_init here would create
      // project state as a side effect, before setup has decided to record it.
    })();
    await Promise.race([sequence, exited]);
    settled = true;
  } finally {
    clearTimeout(timer);
    child.stdin.end();
    child.kill('SIGKILL');
  }
}

/** Spawn the built server and prove the full tool surface over stdio JSON-RPC. Always kills the child. */
export async function verifyEntrypoint(entrypoint: string, projectPath: string = process.cwd()): Promise<void> {
  await verifyStdioCommand(
    [process.execPath, resolve(entrypoint)],
    ['health', 'project_init', 'setup_status', 'task_create', 'task_list', 'task_get', 'task_transition', 'task_attach_evidence', 'review_start', 'review_assess', 'review_coverage', 'review_mode', 'review_status', 'review_capture', 'review_refute', 'review_seal', 'review_correction_start', 'review_finding_addressed', 'review_correction_validate', 'review_ack', 'review_abandon', 'review_invalidate', 'review_get', 'review_list', 'skills_list', 'skills_get', 'context_get'],
    'entrypoint',
    projectPath,
  );
}

/** Spawn the engram command template and prove it answers initialize and lists mem_save. Always kills the child. */
export async function verifyEngramCommand(tokens: readonly string[], projectPath: string = process.cwd()): Promise<void> {
  await verifyStdioCommand(tokens, ['mem_save'], 'engram', projectPath);
}

/** Spawn the codegraph command template and prove it answers initialize and exposes a codegraph_* tool. Always kills the child. */
export async function verifyCodegraphCommand(tokens: readonly string[], projectPath: string = process.cwd()): Promise<void> {
  await verifyStdioCommand(tokens, [], 'codegraph', projectPath, /^codegraph_/);
}

interface RpcEnvelope {
  id?: number;
  result?: any;
  error?: any;
}

function parseRpcMessages(text: string): RpcEnvelope[] {
  const messages: RpcEnvelope[] = [];
  const trimmed = text.trim();
  if (trimmed.startsWith('{')) {
    try {
      messages.push(JSON.parse(trimmed) as RpcEnvelope);
      return messages;
    } catch {
      // Fall through to SSE line parsing.
    }
  }
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    const payload = line.slice('data:'.length).trim();
    if (!payload || payload === '[DONE]') continue;
    try {
      messages.push(JSON.parse(payload) as RpcEnvelope);
    } catch {
      // Non-JSON SSE data is skipped; the reader stops at our frame or the
      // stream ends, and the caller fails with a named error either way.
    }
  }
  return messages;
}

/**
 * Prove a remote MCP endpoint (Context7) over Streamable HTTP: initialize,
 * notifications/initialized, then tools/list must contain
 * `resolve-library-id`. Handles both plain JSON and SSE-framed responses.
 */
export async function verifyContext7Command(url: string): Promise<void> {
  const fail = (message: string) => new Error(`context7 verification failed: ${message}`);
  let sessionId: string | undefined;
  const post = async (body: unknown): Promise<RpcEnvelope | undefined> => {
    let response: Response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(20_000),
      });
    } catch (error) {
      throw fail(error instanceof Error ? error.message : String(error));
    }
    const sid = response.headers.get('mcp-session-id');
    if (sid) sessionId = sid;
    const id = (body as RpcEnvelope).id;
    // Read incrementally until our frame lands: an SSE endpoint may keep
    // the stream open after answering, and response.text() would block
    // until the abort timeout even though the answer already arrived.
    let text = '';
    try {
      if (response.body) {
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            text += decoder.decode(value, { stream: true });
            if (id !== undefined && parseRpcMessages(text).some((candidate) => candidate.id === id)) break;
          }
        } finally {
          try {
            await reader.cancel();
          } catch {
            // Stream already closed.
          }
          try {
            reader.releaseLock();
          } catch {
            // Already released.
          }
        }
      } else {
        text = await response.text();
      }
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('context7 verification failed')) throw error;
      throw fail(error instanceof Error ? error.message : String(error));
    }
    if (!response.ok) throw fail(`HTTP ${response.status} from ${url}: ${text.slice(0, 300)}`);
    if (id === undefined) return undefined;
    const message = parseRpcMessages(text).find((candidate) => candidate.id === id);
    if (!message) throw fail(`no answer for ${JSON.stringify(body)}`);
    if (message.error) throw fail(`answered ${JSON.stringify(message.error)}`);
    return message;
  };
  const initialize = await post({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'gentle-mcp-verify', version: '0.0.0' },
    },
  });
  if (!initialize?.result) throw fail('initialize answered without a result');
  await post({ jsonrpc: '2.0', method: 'notifications/initialized' });
  const list = await post({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  const names = ((list?.result?.tools ?? []) as Array<{ name: string }>).map((tool) => tool.name);
  if (!names.includes('resolve-library-id')) {
    throw fail(`tools/list missing resolve-library-id: ${JSON.stringify(names)}`);
  }
}
