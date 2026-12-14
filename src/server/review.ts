import { randomUUID } from 'node:crypto';

import { captureDiff as captureDiffAdapter, type CaptureDiff } from '../adapters/git-diff.js';
import { initialState, withReviews, type ProjectState } from '../domain/project-state.js';
import { assessRisk, type RiskAssessment, type RiskTier } from '../domain/risk.js';
import {
  acknowledgeReview as acknowledgeReviewInDomain,
  captureFinding as captureFindingInDomain,
  capturedLenses,
  cloneReview,
  createReview as createReviewInDomain,
  frozenManifestMoved,
  markFindingAddressed as markFindingAddressedInDomain,
  refuteFinding as refuteFindingInDomain,
  sealReview as sealReviewInDomain,
  startCorrection as startCorrectionInDomain,
  validateCorrection as validateCorrectionInDomain,
  verdictFor,
  verifyReviewEvidence,
  REVIEW_LENSES,
  type Finding,
  type FindingSeverity,
  type Review,
  type ReviewLens,
  type ReviewStatus,
} from '../domain/review.js';
import type { StateStore } from '../ports/state-store.js';

export interface ReviewServiceDeps {
  newId?: () => string;
  now?: () => string;
  captureDiff?: CaptureDiff;
}

export interface ReviewSummary {
  id: string;
  taskId?: string;
  status: ReviewStatus;
  verdict?: Review['verdict'];
  baseRef: string;
  diffSha256: string;
  filesChanged: string[];
  filesChangedCount: number;
  frozenFileCount: number;
  findingsCount: number;
  evidenceCount: number;
  evidenceTipHash?: string;
  evidenceVerified: boolean;
  burned: boolean;
  inCorrection: boolean;
  correctionValidated: boolean;
  capturedLenses: ReviewLens[];
  riskTier?: RiskTier;
  riskReasons?: string[];
  requiredLenses: ReviewLens[];
  createdAt: string;
  updatedAt: string;
  acknowledgedAt?: string;
  ackBy?: string;
}

export function summarizeReview(review: Review): ReviewSummary {
  return {
    id: review.id,
    ...(review.taskId !== undefined ? { taskId: review.taskId } : {}),
    status: review.status,
    ...(review.verdict !== undefined ? { verdict: review.verdict } : {}),
    baseRef: review.baseRef,
    diffSha256: review.diffSha256,
    filesChanged: [...review.filesChanged],
    filesChangedCount: review.filesChanged.length,
    frozenFileCount: (review.frozenFiles ?? []).length,
    findingsCount: review.findings.length,
    evidenceCount: (review.evidence ?? []).length,
    ...((review.evidence ?? []).length > 0
      ? { evidenceTipHash: review.evidence[review.evidence.length - 1].hash }
      : {}),
    evidenceVerified: verifyReviewEvidence(review),
    burned: review.status === 'acknowledged',
    inCorrection: review.status === 'correcting',
    correctionValidated: (review.evidence ?? []).some((event) => event.kind === 'correction_validated'),
    capturedLenses: capturedLenses(review),
    ...(review.risk !== undefined ? { riskTier: review.risk.tier, riskReasons: [...review.risk.reasons] } : {}),
    requiredLenses: [...(review.risk?.requiredLenses ?? REVIEW_LENSES)],
    createdAt: review.createdAt,
    updatedAt: review.updatedAt,
    ...(review.acknowledgedAt !== undefined ? { acknowledgedAt: review.acknowledgedAt } : {}),
    ...(review.ackBy !== undefined ? { ackBy: review.ackBy } : {}),
  };
}

export interface CaptureFindingInput {
  lens: ReviewLens;
  severity: FindingSeverity;
  path?: string;
  line?: number;
  message: string;
  attestedBy?: string;
}

function locked<T>(store: StateStore, projectRoot: string, fn: () => T): T {
  return store.withLock ? store.withLock(projectRoot, fn) : fn();
}

/**
 * Lite review service: every mutation loads state through the store port,
 * applies the pure domain rules, and saves the whole validated document back.
 * `review_start` auto-initializes project state on first use, like tasks.
 * Acknowledging a review records the outcome only — it never transitions the
 * linked task (reviews and tasks stay decoupled on purpose).
 *
 * `start`/`seal` await git capture, so they capture FIRST and only then
 * load → apply → save inside the store lock with no await in between: a
 * task or finding recorded during the capture window — by this process or
 * another — is re-read inside the lock and survives.
 */
export function createReviewService(store: StateStore, deps: ReviewServiceDeps = {}) {
  const newId = deps.newId ?? (() => randomUUID());
  const now = deps.now ?? (() => new Date().toISOString());
  const captureDiff = deps.captureDiff ?? captureDiffAdapter;

  function findReview(state: ProjectState, reviewId: string): Review {
    const review = state.reviews.find((candidate) => candidate.id === reviewId);
    if (!review) throw new Error(`review not found: ${reviewId}`);
    return review;
  }

  function replaceReview(state: ProjectState, updated: Review): ProjectState {
    return withReviews(
      state,
      state.reviews.map((review) => (review.id === updated.id ? updated : review)),
    );
  }

  function loadExisting(projectRoot: string, reviewId: string): ProjectState {
    const state = store.load(projectRoot);
    if (state === null) throw new Error(`review not found: ${reviewId}`);
    return state;
  }

  return {
    async start(
      projectRoot: string,
      input: { taskId?: string; baseRef?: string; consent?: boolean },
    ): Promise<ReviewSummary> {
      // Capture before loading: no snapshot is held across the git await, so
      // a task created meanwhile is read fresh below and cannot be erased.
      const captured = await captureDiff(projectRoot, input.baseRef);
      const assessment = assessRisk(captured.frozenFiles ?? []);
      // Consent is the human's decision about THIS candidate: a medium or high
      // tier refuses to start until the caller passes consent, and a refused
      // start writes nothing (the lock below is never entered).
      if (assessment.tier !== 'passive' && input.consent !== true) {
        throw new Error(
          `review risk is ${assessment.tier} (${assessment.reasons.join(', ')}): call review_start with consent: true to proceed, or leave this candidate unreviewed`,
        );
      }
      return locked(store, projectRoot, () => {
        const existing = store.load(projectRoot);
        if (input.taskId !== undefined) {
          const task = existing?.tasks.find((candidate) => candidate.id === input.taskId);
          if (!task) throw new Error(`task not found: ${input.taskId}`);
        }
        const state = existing ?? initialState(projectRoot, now());
        const review = createReviewInDomain({
          id: newId(),
          taskId: input.taskId,
          baseRef: captured.baseRef,
          diffSha256: captured.diffSha256,
          filesChanged: captured.filesChanged,
          frozenFiles: captured.frozenFiles ?? [],
          risk: assessment,
          now: now(),
        });
        store.save(projectRoot, withReviews(state, [...state.reviews, review]));
        return summarizeReview(review);
      });
    },

    /** Assess the candidate without writing anything: the consent envelope's preview. */
    async assess(
      projectRoot: string,
      input: { baseRef?: string } = {},
    ): Promise<RiskAssessment & { filesChangedCount: number; diffSha256: string }> {
      const captured = await captureDiff(projectRoot, input.baseRef);
      const assessment = assessRisk(captured.frozenFiles ?? []);
      return {
        ...assessment,
        filesChangedCount: captured.filesChanged.length,
        diffSha256: captured.diffSha256,
      };
    },

    capture(projectRoot: string, reviewId: string, input: CaptureFindingInput): Review {
      return locked(store, projectRoot, () => {
        const state = loadExisting(projectRoot, reviewId);
        const review = findReview(state, reviewId);
        const timestamp = now();
        const finding: Finding = {
          lens: input.lens,
          severity: input.severity,
          ...(input.path !== undefined ? { path: input.path } : {}),
          ...(input.line !== undefined ? { line: input.line } : {}),
          ...(input.attestedBy !== undefined ? { attestedBy: input.attestedBy } : {}),
          message: input.message,
          recordedAt: timestamp,
        };
        const updated = captureFindingInDomain(review, finding, timestamp);
        store.save(projectRoot, replaceReview(state, updated));
        return cloneReview(updated);
      });
    },

    refute(
      projectRoot: string,
      reviewId: string,
      input: { findingIndex: number; by: string; reason: string; path?: string; line?: number },
    ): Review {
      return locked(store, projectRoot, () => {
        const state = loadExisting(projectRoot, reviewId);
        const review = findReview(state, reviewId);
        const updated = refuteFindingInDomain(review, input.findingIndex, {
          by: input.by,
          reason: input.reason,
          ...(input.path !== undefined ? { path: input.path } : {}),
          ...(input.line !== undefined ? { line: input.line } : {}),
          now: now(),
        });
        store.save(projectRoot, replaceReview(state, updated));
        return cloneReview(updated);
      });
    },

    async seal(projectRoot: string, reviewId: string): Promise<Review> {
      // Pre-validate with the domain (capturing + all-lenses completeness),
      // then recapture, then RELOAD and re-validate on the fresh copy: a
      // blocker captured during the recapture window must be the finding
      // that gets sealed, never silently overwritten by the pre-await one.
      const assertSealable = (candidate: Review): void => {
        if (candidate.status !== 'capturing') {
          throw new Error(`cannot seal a ${candidate.status} review`);
        }
        verdictFor(candidate);
      };
      const before = findReview(loadExisting(projectRoot, reviewId), reviewId);
      assertSealable(before);
      const recaptured = await captureDiff(projectRoot, before.baseRef);
      return locked(store, projectRoot, () => {
        const state = loadExisting(projectRoot, reviewId);
        const review = findReview(state, reviewId);
        assertSealable(review);
        // Legacy reviews persisted before frozen manifests existed have an
        // empty manifest; for those the diff hash alone governs (ADR 0009).
        // The comparison is canonical: a manifest stored by an older build
        // without the optional `binary` flag still matches the same bytes.
        const manifestChanged = frozenManifestMoved(review.frozenFiles, recaptured.frozenFiles ?? []);
        if (recaptured.diffSha256 !== review.diffSha256 || manifestChanged) {
          throw new Error('review is stale: diff changed since capture');
        }
        const updated = sealReviewInDomain(review, now());
        store.save(projectRoot, replaceReview(state, updated));
        return cloneReview(updated);
      });
    },

    startCorrection(projectRoot: string, reviewId: string): Review {
      return locked(store, projectRoot, () => {
        const state = loadExisting(projectRoot, reviewId);
        const review = findReview(state, reviewId);
        const updated = startCorrectionInDomain(review, now());
        store.save(projectRoot, replaceReview(state, updated));
        return cloneReview(updated);
      });
    },

    markAddressed(
      projectRoot: string,
      reviewId: string,
      input: { findingIndex: number; by: string },
    ): Review {
      return locked(store, projectRoot, () => {
        const state = loadExisting(projectRoot, reviewId);
        const review = findReview(state, reviewId);
        const updated = markFindingAddressedInDomain(review, input.findingIndex, {
          by: input.by,
          now: now(),
        });
        store.save(projectRoot, replaceReview(state, updated));
        return cloneReview(updated);
      });
    },

    async validateCorrection(projectRoot: string, reviewId: string): Promise<Review> {
      const assertCorrectable = (candidate: Review): void => {
        if (candidate.status !== 'correcting') {
          throw new Error(`cannot validate correction on a ${candidate.status} review`);
        }
        if (!verifyReviewEvidence(candidate)) {
          throw new Error('review evidence chain is broken');
        }
      };
      const before = findReview(loadExisting(projectRoot, reviewId), reviewId);
      assertCorrectable(before);
      const recaptured = await captureDiff(projectRoot, before.baseRef);
      return locked(store, projectRoot, () => {
        const state = loadExisting(projectRoot, reviewId);
        const review = findReview(state, reviewId);
        assertCorrectable(review);
        const updated = validateCorrectionInDomain(
          review,
          { diffSha256: recaptured.diffSha256, frozenFiles: recaptured.frozenFiles ?? [] },
          now(),
        );
        store.save(projectRoot, replaceReview(state, updated));
        return cloneReview(updated);
      });
    },

    ack(projectRoot: string, reviewId: string, by?: string): Review {
      return locked(store, projectRoot, () => {
        const state = loadExisting(projectRoot, reviewId);
        const review = findReview(state, reviewId);
        const updated = acknowledgeReviewInDomain(review, { now: now(), by });
        store.save(projectRoot, replaceReview(state, updated));
        return cloneReview(updated);
      });
    },

    get(projectRoot: string, reviewId: string): Review {
      const state = loadExisting(projectRoot, reviewId);
      return cloneReview(findReview(state, reviewId));
    },

    list(projectRoot: string, filter: { status?: ReviewStatus; taskId?: string } = {}): ReviewSummary[] {
      const state = store.load(projectRoot);
      if (state === null) return [];
      return state.reviews
        .filter((review) => filter.status === undefined || review.status === filter.status)
        .filter((review) => filter.taskId === undefined || review.taskId === filter.taskId)
        .map(summarizeReview);
    },
  };
}

export type ReviewService = ReturnType<typeof createReviewService>;
