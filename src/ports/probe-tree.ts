import type { FrozenFile } from '../domain/review.js';

/**
 * Everything the probe-tree materializer needs to reproduce one frozen
 * candidate: the project root the live worktree files are read from, the
 * base the tracked patch was captured against, that patch, and the frozen
 * manifest that pins the exact bytes each entry must have.
 */
export interface ProbeMaterializationRequest {
  readonly projectRoot: string;
  readonly baseRef: string;
  readonly patch: string;
  readonly frozenFiles: readonly FrozenFile[];
}

/**
 * What one successful materialization produced: the absolute probe tree the
 * refuter runs commands inside, and how many non-deleted manifest entries
 * were hash-verified against it. Extra base files present for context are
 * deliberately not counted.
 *
 * `dispose` removes the whole probe root. The caller owns the tree's
 * lifetime: a successful request hands the tree to the host refuter and
 * never disposes it (OS temp governs the rest), but a caller that refuses
 * after materialization - the final prompt-budget check in
 * `relayRefuteRequest` - must dispose before propagating, or the tree
 * strands in `os.tmpdir()`.
 */
export interface ProbeMaterializationResult {
  readonly probeDir: string;
  readonly verifiedFiles: number;
  readonly dispose: () => Promise<void>;
}

/**
 * The probe-tree port. The adapter materializes the frozen candidate into a
 * fresh temp tree outside the project and refuses - typed, storing nothing
 * and leaving no tree behind - whenever the bytes cannot be made to match
 * the manifest exactly.
 */
export type MaterializeProbe = (request: ProbeMaterializationRequest) => Promise<ProbeMaterializationResult>;

/**
 * Everything one replayed probe command needs (ADR 0035): the working
 * directory (forced to the fresh probe tree by the service), the argv to
 * run without a shell, and the optional timeout / stdout caps. Defaults
 * live in the domain constants and the adapter.
 */
export interface ProbeCommandRequest {
  readonly cwd: string;
  readonly argv: readonly string[];
  readonly timeoutMs?: number;
  readonly maxStdoutBytes?: number;
}

/**
 * What one replayed command produced: the exit code from the close event
 * (null when the process was killed by a signal), the full stdout, and a
 * bounded stderr tail kept for refusal messages only.
 */
export interface ProbeCommandResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * The probe-runner port. The adapter spawns `argv[0]` with `argv.slice(1)`,
 * `shell: false`, stdin closed, cwd forced to the request cwd, and refuses
 * typed (`replay_timeout`, `replay_unavailable`, `replay_output_too_large`)
 * without ever truncating stdout silently.
 */
export type RunProbeCommand = (request: ProbeCommandRequest) => Promise<ProbeCommandResult>;
