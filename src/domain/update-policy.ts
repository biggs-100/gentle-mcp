/**
 * Self-update policy, pure: which channel a check follows, when a cached
 * registry answer may stand (the cooldown), and how registry versions
 * compare. No clock, network or filesystem here — callers pass timestamps
 * in, so every boundary is testable without touching the world.
 *
 * Semantics (ADR 0041): checks are cooldown-cached (6 h, reference-product
 * parity), channel selection is `latest` by default with `beta` opt-in,
 * and nothing here ever decides to mutate anything — applying an update
 * is an explicit act owned by the service, never a background side effect
 * of a passive read.
 */

export type UpdateChannel = 'latest' | 'beta';

export const UPDATE_CHANNELS: readonly UpdateChannel[] = ['latest', 'beta'];

/** How long a successful registry answer stands before a recheck is due. */
export const UPDATE_CHECK_COOLDOWN_MS = 6 * 3_600_000;

export type ResolveUpdateChannelResult =
  | { ok: true; channel: UpdateChannel }
  | { ok: false; error: string };

/**
 * Resolve a raw channel value (CLI flag, env var) to a channel. Unset or
 * blank means `latest`; matching trims and lowercases. Anything else is an
 * error naming the offending value and the supported channels, so a typo
 * is reported instead of silently checking the wrong channel.
 */
export function resolveUpdateChannel(envValue: string | undefined): ResolveUpdateChannelResult {
  if (envValue === undefined) return { ok: true, channel: 'latest' };
  const normalized = envValue.trim().toLowerCase();
  if (normalized === '') return { ok: true, channel: 'latest' };
  if (normalized === 'latest' || normalized === 'beta') return { ok: true, channel: normalized };
  return {
    ok: false,
    error: `unknown update channel "${envValue.trim()}": expected one of ${UPDATE_CHANNELS.join(', ')}`,
  };
}

/** One successful registry answer, as persisted by the cache store. */
export interface UpdateCheckCacheRecord {
  checkedAt: string;
  channel: UpdateChannel;
  latestVersion: string;
}

/**
 * Decide whether a check must hit the registry ('check') or may stand on
 * the cache ('skip'). Force, a missing cache, a channel switch, malformed
 * timestamps, and a checkedAt in the future (clock skew can only make a
 * cache look fresher than it is, never staler) all recheck. The cache
 * store additionally treats malformed records as absent before this
 * policy ever sees them; the timestamp handling here is defence in depth
 * for direct callers. Failed fetches never reach this function with a
 * refreshed timestamp — the caller persists only on success.
 */
/**
 * The single freshness decision for a cache record: 'fresh' only when
 * both timestamps parse and the age sits inside the cooldown. A missing
 * cache, malformed timestamps, and a future `checkedAt` (clock skew can
 * only make a cache look fresher than it is, never staler) are 'stale'.
 * `decideUpdateCheck` and passive advisories both read this, so a
 * future-dated cache rechecks and reports stale consistently.
 */
export function updateCacheFreshness(cache: UpdateCheckCacheRecord | null, nowIso: string): 'fresh' | 'stale' {
  if (cache === null) return 'stale';
  const nowMs = Date.parse(nowIso);
  const checkedMs = Date.parse(cache.checkedAt);
  if (!Number.isFinite(nowMs) || !Number.isFinite(checkedMs)) return 'stale';
  const ageMs = nowMs - checkedMs;
  if (ageMs < 0 || ageMs >= UPDATE_CHECK_COOLDOWN_MS) return 'stale';
  return 'fresh';
}

export function decideUpdateCheck(input: {
  now: string;
  cache: UpdateCheckCacheRecord | null;
  channel: UpdateChannel;
  force?: boolean;
}): 'check' | 'skip' {
  if (input.force === true) return 'check';
  if (input.cache === null) return 'check';
  if (input.cache.channel !== input.channel) return 'check';
  return updateCacheFreshness(input.cache, input.now) === 'fresh' ? 'skip' : 'check';
}

// Official semver 2.0.0 grammar (semver.org): numeric identifiers carry no
// leading zeros; alphanumeric identifiers must contain a non-digit.
const VERSION_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

/**
 * Whether a string has the shape a registry version must have to be
 * trusted. The boundary rule: registry answers and persisted cache
 * records are validated before use; `compareVersions` assumes valid
 * input and is only called with strings that passed this gate (or with
 * the compiled-in current version).
 */
export function isValidVersion(value: string): boolean {
  return typeof value === 'string' && VERSION_PATTERN.test(value);
}

interface ParsedVersion {
  core: [number, number, number];
  prerelease: string[] | null;
}

function parseVersion(value: string): ParsedVersion {
  const match = VERSION_PATTERN.exec(value);
  if (match === null) throw new Error(`invalid version "${value}": expected <major>.<minor>.<patch>[-prerelease][+build]`);
  // Build metadata (match[5]) never affects precedence and is dropped.
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    prerelease: match[4] === undefined ? null : match[4].split('.'),
  };
}

function isNumericIdentifier(identifier: string): boolean {
  return /^\d+$/.test(identifier);
}

/**
 * Semver precedence: core numerically, then a prerelease sorts below its
 * release; prerelease identifiers compare numerically when both numeric,
 * numeric identifiers sort below alphanumeric ones, alphanumeric compare
 * lexically (ASCII), and a shorter identifier list sorts below a longer
 * one when it is a prefix. Build metadata is ignored. Assumes both
 * inputs satisfy `isValidVersion`.
 */
export function compareVersions(a: string, b: string): -1 | 0 | 1 {
  const left = parseVersion(a);
  const right = parseVersion(b);
  for (let i = 0; i < 3; i++) {
    if (left.core[i] !== right.core[i]) return left.core[i] < right.core[i] ? -1 : 1;
  }
  if (left.prerelease === null && right.prerelease === null) return 0;
  if (left.prerelease === null) return 1;
  if (right.prerelease === null) return -1;
  const length = Math.max(left.prerelease.length, right.prerelease.length);
  for (let i = 0; i < length; i++) {
    const x = left.prerelease[i];
    const y = right.prerelease[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    const xNumeric = isNumericIdentifier(x);
    const yNumeric = isNumericIdentifier(y);
    if (xNumeric && yNumeric) return Number(x) < Number(y) ? -1 : 1;
    if (xNumeric) return -1;
    if (yNumeric) return 1;
    return x < y ? -1 : 1;
  }
  return 0;
}
