/**
 * The closed set of refusals one probe-tree materialization can produce.
 * Every one of them stores nothing and leaves no probe tree behind: a
 * refusal is decided before any refutation prompt returns, and the adapter
 * removes the whole probe root before throwing.
 *
 * The `replay_*` codes (ADR 0035) extend the set for server-side replay of
 * one refuter-recommended command: a malformed claim, a replay whose exit
 * or stdout did not match the claim, output over the cap, a command that
 * could not be spawned, and a command that exceeded its timeout. A replay
 * refusal likewise stores nothing.
 */
export const PROBE_REFUSALS = [
  'probe_materialization_failed',
  'probe_symlink_refused',
  'replay_malformed',
  'replay_mismatch',
  'replay_output_too_large',
  'replay_unavailable',
  'replay_timeout',
] as const;

export type ProbeRefusal = (typeof PROBE_REFUSALS)[number];

/**
 * A typed refusal from probe-tree materialization. The message carries the
 * code as its prefix (`probe_materialization_failed: ...`) so a caller that
 * only forwards `message` - the MCP failure envelope - still names the
 * refusal, mirroring `LensExecutionRefusedError`.
 */
export class ProbeTreeRefusedError extends Error {
  readonly code: ProbeRefusal;

  constructor(code: ProbeRefusal, message: string) {
    super(`${code}: ${message}`);
    this.name = 'ProbeTreeRefusedError';
    this.code = code;
  }
}

/** Wall clock one replayed command may run before it is refused as `replay_timeout`. */
export const REPLAY_TIMEOUT_MS = 60_000;
/** Byte cap on replay stdout; output over the cap refuses, never truncates silently. */
export const REPLAY_MAX_STDOUT_BYTES = 256 * 1024;
/** Character cap on the stdout a claim may carry. */
export const REPLAY_MAX_CLAIM_STDOUT_CHARS = 65_536;

/** One refuter claim: the command to replay and the exit/stdout it claims to produce. */
export interface ReplayClaim {
  readonly argv: readonly string[];
  readonly exitCode: number;
  readonly stdout: string;
}

export interface ReplayClaimAccepted {
  readonly ok: true;
  readonly claim: ReplayClaim;
}

export interface ReplayClaimRefused {
  readonly ok: false;
  readonly reason: string;
}

export type ReplayClaimValidation = ReplayClaimAccepted | ReplayClaimRefused;

const REPLAY_ARGV_MAX_ITEMS = 16;
const REPLAY_ARGV_ITEM_MAX_CHARS = 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Validate one claimed reproduction purely, mirroring
 * `validateExecutedResult`'s shape: argv is an array of 1..16 strings of
 * 1..1024 characters each, exitCode is an integer, and stdout is a string
 * of at most `REPLAY_MAX_CLAIM_STDOUT_CHARS` characters. The first
 * violation is returned as a reason the service raises as
 * `replay_malformed`; nothing is validated against the probe tree here.
 */
export function validateReplayClaim(claim: unknown): ReplayClaimValidation {
  if (!isRecord(claim)) return { ok: false, reason: 'replay claim must be an object with argv, exitCode and stdout' };
  if (!Array.isArray(claim.argv) || claim.argv.length < 1 || claim.argv.length > REPLAY_ARGV_MAX_ITEMS) {
    return { ok: false, reason: `replay claim argv must be an array of 1..${REPLAY_ARGV_MAX_ITEMS} items` };
  }
  for (let index = 0; index < claim.argv.length; index += 1) {
    const item: unknown = claim.argv[index];
    if (typeof item !== 'string' || item.length < 1 || item.length > REPLAY_ARGV_ITEM_MAX_CHARS) {
      return {
        ok: false,
        reason: `replay claim argv[${index}] must be a string of 1..${REPLAY_ARGV_ITEM_MAX_CHARS} characters`,
      };
    }
  }
  if (typeof claim.exitCode !== 'number' || !Number.isInteger(claim.exitCode)) {
    return { ok: false, reason: 'replay claim exitCode must be an integer' };
  }
  if (typeof claim.stdout !== 'string' || claim.stdout.length > REPLAY_MAX_CLAIM_STDOUT_CHARS) {
    return {
      ok: false,
      reason: `replay claim stdout must be a string of at most ${REPLAY_MAX_CLAIM_STDOUT_CHARS} characters`,
    };
  }
  return {
    ok: true,
    claim: { argv: [...(claim.argv as string[])], exitCode: claim.exitCode, stdout: claim.stdout },
  };
}

/**
 * Normalize probe-tree path segments in command output: every
 * `gentle-mcp-probe-<token>` segment becomes `gentle-mcp-probe-<probe>`, so
 * output embedding the request-time probe path and the replay-time probe
 * path compare equal. Nothing else is normalized.
 */
export function normalizeProbePaths(text: string): string {
  return text.replace(/gentle-mcp-probe-[A-Za-z0-9_-]+/g, 'gentle-mcp-probe-<probe>');
}

/**
 * Pure replay verdict: the exit codes must be equal (a null actual exit -
 * killed by a signal - never matches) and the stdouts must be byte-equal
 * after probe-path normalization.
 */
export function replayClaimsMatch(claim: ReplayClaim, actual: { exitCode: number | null; stdout: string }): boolean {
  if (actual.exitCode === null) return false;
  if (claim.exitCode !== actual.exitCode) return false;
  return normalizeProbePaths(claim.stdout) === normalizeProbePaths(actual.stdout);
}
