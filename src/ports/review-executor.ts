import type { FindingSeverity, FrozenFile, ReviewLens } from '../domain/review.js';

/**
 * One lens execution over one frozen candidate: everything the executor needs
 * to review without touching the worktree. The patch is the text the manifest
 * was captured from, and the manifest pins the exact bytes a finding may
 * cite, so a result can only be admitted against the candidate it names.
 */
export interface LensExecutionRequest {
  readonly reviewId: string;
  readonly lens: ReviewLens;
  readonly baseRef: string;
  readonly diffSha256: string;
  readonly patch: string;
  readonly frozenFiles: readonly FrozenFile[];
}

/**
 * One finding exactly as an executor reports it: the lens it was asked for,
 * a known severity, an optional frozen path/line and the message. No clock
 * and no digest: admission stamps the timestamp and derives the artifact
 * digest, so an executor cannot forge either.
 */
export interface ExecutedFinding {
  readonly lens: ReviewLens;
  readonly severity: FindingSeverity;
  readonly path?: string;
  readonly line?: number;
  readonly message: string;
}

/**
 * What one lens execution produced: the identity that attested it (bound to
 * every admitted finding) and its findings. An empty list is refused, not a
 * clean pass: a review seals on one finding per planned lens, so a lens that
 * found nothing reports one `suggestion` that says so.
 */
export interface LensExecutionResult {
  readonly attestedBy: string;
  readonly findings: readonly ExecutedFinding[];
}

/**
 * The lens-execution port. One implementation is the command adapter (spawn
 * a tool, feed it the prompt on stdin); a relay adapter can implement the
 * same port later without the service changing.
 */
export type ExecuteLens = (request: LensExecutionRequest) => Promise<LensExecutionResult>;
