import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

import { JsonUpdateCheckStore } from '../adapters/json-update-check-store.js';
import {
  DEFAULT_PACKAGE_NAME,
  DEFAULT_REGISTRY_BASE_URL,
  createRegistryVersionFetcher,
  validateRegistryBaseUrl,
} from '../adapters/update-check.js';
import {
  compareVersions,
  decideUpdateCheck,
  isValidVersion,
  resolveUpdateChannel,
  updateCacheFreshness,
  type UpdateChannel,
  type UpdateCheckCacheRecord,
} from '../domain/update-policy.js';
import type { FetchDistTagVersion, UpdateCheckStore } from '../ports/update-checker.js';
import { VERSION } from '../version.js';

export const UPDATE_CHANNEL_ENV = 'GENTLE_MCP_UPDATE_CHANNEL';
export const NPM_CLI_ENV = 'GENTLE_MCP_NPM_CLI';
export const REGISTRY_URL_ENV = 'GENTLE_MCP_NPM_REGISTRY_URL';
export const APPLY_TIMEOUT_MS = 5 * 60_000;
const OUTPUT_TAIL_CHARS = 8_000;

export interface UpdateServiceDeps {
  /** Registry port; defaults to the npm registry fetcher (env `GENTLE_MCP_NPM_REGISTRY_URL` overrides the base URL). */
  fetchDistTag?: FetchDistTagVersion;
  /** Cache store; defaults to the JSON store under the gentle-mcp home. */
  cacheStore?: UpdateCheckStore;
  /** Clock seam returning an ISO timestamp; defaults to `new Date().toISOString()`. */
  now?: () => string;
  /** Version the running binary reports; defaults to the compiled-in `VERSION`. */
  currentVersion?: string;
  /** Env source for channel/registry/npm-cli resolution; defaults to `process.env`. */
  env?: Record<string, string | undefined>;
  /** Executable npm-cli candidates are located beside; defaults to `process.execPath`. */
  execPath?: string;
  /** Package the apply path installs; defaults to 'gentle-mcp-server'. */
  packageName?: string;
  /** Apply spawn budget; defaults to 5 minutes. */
  applyTimeoutMs?: number;
}

export type UpdateCheckResult =
  | {
      status: 'update-available' | 'up-to-date';
      currentVersion: string;
      latestVersion: string;
      channel: UpdateChannel;
      checkedAt: string;
      fromCache: boolean;
      /** False only when a fresh fetch succeeded but its cache persist failed; the fresh result still stands. */
      cachePersisted: boolean;
    }
  | {
      status: 'unavailable';
      channel: UpdateChannel;
      error: string;
      /** The same-channel cache record, when one exists; a failed fetch never refreshes it. */
      lastKnown?: UpdateCheckCacheRecord;
    }
  | { status: 'misconfigured'; error: string };

export interface UpdateAdvisory {
  channel: UpdateChannel;
  latestVersion: string;
  checkedAt: string;
  stale: boolean;
}

export interface ApplyUpdateResult {
  appliedTag: UpdateChannel;
  targetVersion: string;
  message: string;
}

export interface UpdateService {
  checkForUpdate(input: { channel?: string; force?: boolean }): Promise<UpdateCheckResult>;
  cachedAdvisory(): UpdateAdvisory | null;
  applyUpdate(input: { channel?: string }): Promise<ApplyUpdateResult>;
}

/**
 * Self-update service (ADR 0041), following the review/task service DI
 * pattern. Three operations with three honest failure postures:
 *
 * - `checkForUpdate` is passive-safe: it never throws. A mistyped channel
 *   resolves to `misconfigured` without fetching, a failed fetch resolves
 *   to `unavailable` carrying the last known same-channel cache, and a
 *   cache that cannot persist still reports the fresh result
 *   (`cachePersisted: false`). Only a successful fetch refreshes the
 *   cache timestamp.
 * - `cachedAdvisory` is the read-only surface for setup_status/status:
 *   it never fetches and never throws; a missing or corrupt cache is
 *   simply no advisory.
 * - `applyUpdate` is the only mutating path and fails loud: an invalid
 *   channel throws before any fetch, the target is always freshly
 *   resolved (never cooldown-stale knowledge), and the install spawns
 *   `node <npm-cli.js> install -g <package>@<exact fetched version>
 *   --registry <resolved registry>` shell-free — Windows
 *   shims cannot be spawned shell-less, the same lesson as provider
 *   capture. There is no background apply anywhere: a running server's
 *   files are never mutated under it; the host owns process lifecycle
 *   and the result tells the user to restart their host session.
 */
export function createUpdateService(deps: UpdateServiceDeps = {}): UpdateService {
  const env = deps.env ?? process.env;
  // The resolved registry base is the single source both fetches and the
  // install read from, so what is shown/persisted and where npm installs
  // from can never diverge. An invalid base (non-https, non-loopback) is
  // deferred as a fetch/apply error rather than a construction throw, so
  // passive surfaces (cachedAdvisory, server startup) stay failure-free.
  const rawRegistryBaseUrl =
    env[REGISTRY_URL_ENV] !== undefined && env[REGISTRY_URL_ENV] !== '' ? env[REGISTRY_URL_ENV] : DEFAULT_REGISTRY_BASE_URL;
  let resolvedRegistryBaseUrl = DEFAULT_REGISTRY_BASE_URL;
  let registryError: string | undefined;
  try {
    resolvedRegistryBaseUrl = validateRegistryBaseUrl(rawRegistryBaseUrl);
  } catch (error) {
    registryError = error instanceof Error ? error.message : String(error);
    resolvedRegistryBaseUrl = rawRegistryBaseUrl.trim().replace(/\/+$/, '');
  }
  const registryRefusal = registryError;
  const fetchDistTag =
    deps.fetchDistTag ??
    (registryRefusal !== undefined
      ? async (): Promise<string> => {
          throw new Error(registryRefusal);
        }
      : createRegistryVersionFetcher({
          registryBaseUrl: resolvedRegistryBaseUrl,
          ...(deps.packageName !== undefined ? { packageName: deps.packageName } : {}),
        }));
  const cacheStore = deps.cacheStore ?? new JsonUpdateCheckStore();
  const now = deps.now ?? (() => new Date().toISOString());
  const currentVersion = deps.currentVersion ?? VERSION;
  const execPath = deps.execPath ?? process.execPath;
  const packageName = deps.packageName ?? DEFAULT_PACKAGE_NAME;
  const applyTimeoutMs = deps.applyTimeoutMs ?? APPLY_TIMEOUT_MS;

  const resolveChannel = (
    option: string | undefined,
  ): { ok: true; channel: UpdateChannel } | { ok: false; error: string } =>
    resolveUpdateChannel(option ?? env[UPDATE_CHANNEL_ENV]);

  const loadCache = (): UpdateCheckCacheRecord | null => {
    try {
      const record = cacheStore.load();
      if (record === null) return null;
      // Defence in depth for custom stores: the JSON store already
      // validates, but a record that does not pass the gates is absent.
      if (record.channel !== 'latest' && record.channel !== 'beta') return null;
      if (typeof record.checkedAt !== 'string' || !Number.isFinite(Date.parse(record.checkedAt))) return null;
      if (typeof record.latestVersion !== 'string' || !isValidVersion(record.latestVersion)) return null;
      return record;
    } catch {
      return null;
    }
  };

  const persist = (record: UpdateCheckCacheRecord): boolean => {
    try {
      cacheStore.save(record);
      return true;
    } catch {
      return false;
    }
  };

  const availableOrCurrent = (
    channel: UpdateChannel,
    latestVersion: string,
    checkedAt: string,
    fromCache: boolean,
    cachePersisted: boolean,
  ): UpdateCheckResult => ({
    status: compareVersions(latestVersion, currentVersion) > 0 ? 'update-available' : 'up-to-date',
    currentVersion,
    latestVersion,
    channel,
    checkedAt,
    fromCache,
    cachePersisted,
  });

  async function checkForUpdate(input: { channel?: string; force?: boolean }): Promise<UpdateCheckResult> {
    const resolved = resolveChannel(input.channel);
    if (!resolved.ok) return { status: 'misconfigured', error: resolved.error };
    const { channel } = resolved;
    const cache = loadCache();
    const nowIso = now();
    if (decideUpdateCheck({ now: nowIso, cache, channel, force: input.force }) === 'skip' && cache !== null) {
      // decideUpdateCheck already established cache/channel/freshness.
      return availableOrCurrent(channel, cache.latestVersion, cache.checkedAt, true, true);
    }
    let latestVersion: string;
    try {
      latestVersion = await fetchDistTag(channel);
    } catch (error) {
      return {
        status: 'unavailable',
        channel,
        error: error instanceof Error ? error.message : String(error),
        ...(cache !== null && cache.channel === channel ? { lastKnown: cache } : {}),
      };
    }
    if (!isValidVersion(latestVersion)) {
      return {
        status: 'unavailable',
        channel,
        error: `update check for ${packageName}@${channel} failed: registry returned "${latestVersion}", which is not a valid version`,
        ...(cache !== null && cache.channel === channel ? { lastKnown: cache } : {}),
      };
    }
    const record: UpdateCheckCacheRecord = { checkedAt: nowIso, channel, latestVersion };
    const cachePersisted = persist(record);
    return availableOrCurrent(channel, latestVersion, nowIso, false, cachePersisted);
  }

  function cachedAdvisory(): UpdateAdvisory | null {
    const cache = loadCache();
    if (cache === null) return null;
    const stale = updateCacheFreshness(cache, now()) === 'stale';
    return { channel: cache.channel, latestVersion: cache.latestVersion, checkedAt: cache.checkedAt, stale };
  }

  function npmCliCandidates(): string[] {
    const candidates: string[] = [];
    const override = env[NPM_CLI_ENV]?.trim();
    if (override !== undefined && override !== '') {
      const resolvedOverride = resolve(override);
      // Operator-trusted input, like PATH (feature 0057) — but the basename
      // rule stops accidentally executing an unrelated script: the override
      // must be named exactly npm-cli.js, like every derived candidate.
      if (basename(resolvedOverride) !== 'npm-cli.js') {
        throw new Error(
          `refusing ${NPM_CLI_ENV} override "${resolvedOverride}": its basename must be exactly "npm-cli.js"`,
        );
      }
      candidates.push(resolvedOverride);
    }
    const binDir = dirname(execPath);
    candidates.push(resolve(join(binDir, 'node_modules', 'npm', 'bin', 'npm-cli.js')));
    candidates.push(resolve(join(binDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js')));
    return candidates;
  }

  async function applyUpdate(input: { channel?: string }): Promise<ApplyUpdateResult> {
    const resolved = resolveChannel(input.channel);
    if (!resolved.ok) throw new Error(resolved.error);
    const { channel } = resolved;
    // Always resolve fresh: applying cooldown-stale knowledge could
    // install tomorrow's tag at yesterday's version. The resolved
    // version is what the result and the refreshed cache report.
    const targetVersion = await fetchDistTag(channel);
    if (!isValidVersion(targetVersion)) {
      throw new Error(`cannot apply update for ${packageName}@${channel}: registry returned "${targetVersion}", which is not a valid version`);
    }
    if (registryRefusal !== undefined) {
      throw new Error(registryRefusal);
    }
    if (compareVersions(targetVersion, currentVersion) <= 0) {
      throw new Error(
        `cannot apply update for ${packageName}@${channel}: fetched version ${targetVersion} is not newer than the running version ${currentVersion}; refusing to install a non-newer target`,
      );
    }
    const candidates = npmCliCandidates();
    const npmCli = candidates.find((candidate) => existsSync(candidate));
    if (npmCli === undefined) {
      throw new Error(
        `cannot apply update: no npm-cli.js found; searched: ${candidates.join(', ')}. ` +
          `Set ${NPM_CLI_ENV} to the npm-cli.js of your Node installation.`,
      );
    }
    // Pin the exact fetched version (never the dist-tag, which npm would
    // re-resolve at install time) and the same resolved registry the
    // fetcher used, so the persisted/reported version is what installs.
    const target = `${packageName}@${targetVersion}`;
    const output = await runInstaller(npmCli, target, resolvedRegistryBaseUrl, applyTimeoutMs);
    if (output.code !== 0) {
      const tail = tailText(output.stderr || output.stdout);
      throw new Error(
        `update install failed: node ${npmCli} install -g ${target} --registry ${resolvedRegistryBaseUrl} exited with code ${output.code ?? output.signal ?? 'unknown'}` +
          (tail !== '' ? `\n${tail}` : ''),
      );
    }
    persist({ checkedAt: now(), channel, latestVersion: targetVersion });
    return {
      appliedTag: channel,
      targetVersion,
      message: 'restart your host session to run the new version',
    };
  }

  return { checkForUpdate, cachedAdvisory, applyUpdate };
}

function tailText(text: string): string {
  const trimmed = text.trim();
  return trimmed.length <= OUTPUT_TAIL_CHARS ? trimmed : trimmed.slice(-OUTPUT_TAIL_CHARS);
}

interface InstallerOutput {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

/** Spawn `node <npm-cli> install -g <target> --registry <base>` shell-free, bounded output, bounded time. */
function runInstaller(npmCli: string, target: string, registryBaseUrl: string, timeoutMs: number): Promise<InstallerOutput> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [npmCli, 'install', '-g', target, '--registry', registryBaseUrl], {
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout = (stdout + chunk).slice(-OUTPUT_TAIL_CHARS * 2);
    });
    child.stderr.on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-OUTPUT_TAIL_CHARS * 2);
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      reject(new Error(`cannot run the npm installer (${npmCli}): ${error.message}`));
    });
    // Settle on 'close', not 'exit': stdio has fully drained by then, so
    // the output tails snapshot complete (probe-runner precedent, 0053).
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      if (timedOut || signal === 'SIGKILL') {
        reject(
          new Error(
            `update install timed out after ${timeoutMs}ms: node ${npmCli} install -g ${target} --registry ${registryBaseUrl}\n` +
              `warning: the global install tree may be partially replaced; re-running update --apply repairs it (the cache was not updated, so a retry is possible)\n` +
              `${tailText(stderr || stdout)}`,
          ),
        );
        return;
      }
      resolvePromise({ code, signal, stdout, stderr });
    });
  });
}
