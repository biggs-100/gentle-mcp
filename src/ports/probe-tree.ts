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
