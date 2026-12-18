import { randomUUID } from 'node:crypto';

import {
  captureDiff as captureDiffAdapter,
  changedLinesSinceSnapshot,
  MAX_DIFF_BYTES,
  snapshotBlobs,
  type CaptureDiff,
  type DiffCapture,
} from '../adapters/git-diff.js';
import { JsonReviewModeStore } from '../adapters/json-review-mode-store.js';
import { FileReviewObjectStore } from '../adapters/review-object-store.js';
import { createProbeMaterializer } from '../adapters/probe-tree.js';
import { createProbeCommandRunner } from '../adapters/probe-runner.js';
import {
  ProbeTreeRefusedError,
  REPLAY_MAX_STDOUT_BYTES,
  REPLAY_TIMEOUT_MS,
  replayClaimsMatch,
  validateReplayClaim,
  type ReplayClaim,
} from '../domain/probe-tree.js';
import { initialState, withReviewMode, withReviews, type ProjectState } from '../domain/project-state.js';
import { checkConsent, ConsentRequiredError } from '../domain/consent.js';
import {
  resolveReviewMode,
  type ReviewModePreference,
  type ReviewModeScope,
  type ReviewModeStatus,
} from '../domain/review-mode.js';
import { reviewStatusFor, type ReviewStatusView } from '../domain/status.js';
import {
  LensExecutionRefusedError,
  MAX_PROMPT_BYTES,
  composeLensPrompt,
  composeRefutationPrompt,
  validateExecutedResult,
  type ValidatedExecutedFinding,
} from '../domain/review-execution.js';
import {
  assessRisk,
  correctionBudgetFor,
  CORRECTION_BUDGET_POLICY,
  reviewPolicyContent,
  escalateAssessment,
  selectAgentReviewLenses,
  selectReviewLenses,
  validateAgentEscalation,
  validateLensSelectionReason,
  type AgentEscalation,
  type RiskAssessment,
  type RiskTier,
} from '../domain/risk.js';
import {
  abandonReview as abandonReviewInDomain,
  acknowledgeReview as acknowledgeReviewInDomain,
  artifactSubjectFor,
  captureFinding as captureFindingInDomain,
  capturedLenses,
  cloneReview,
  lensPlanFor,
  MAX_CORRECTION_CONTEXT_LINES,
  receiptIdFor,
  revisionFor,
  createReview as createReviewInDomain,
  frozenManifestMoved,
  generationOf,
  invalidateReview as invalidateReviewInDomain,
  markFindingAddressed as markFindingAddressedInDomain,
  refuteFinding as refuteFindingInDomain,
  resolveSupersession,
  sealReview as sealReviewInDomain,
  startCorrection as startCorrectionInDomain,
  validateCorrection as validateCorrectionInDomain,
  verdictFor,
  verifyReviewEvidence,
  REVIEW_LENSES,
  type Finding,
  type FindingSeverity,
  type FrozenFile,
  type RecoveryDisposition,
  type RecoveryProvenance,
  type Review,
  type ReviewCoverage,
  type ReviewLens,
  type ReviewStatus,
} from '../domain/review.js';
import type { MaterializeProbe, ProbeCommandResult, RunProbeCommand } from '../ports/probe-tree.js';
import type { ReviewModeStore } from '../ports/review-mode-store.js';
import type { ExecuteLens } from '../ports/review-executor.js';
import type { ReviewObjectStore } from '../ports/review-object-store.js';
import type { StateStore } from '../ports/state-store.js';

export type { ReviewCoverage, ReviewModePreference, ReviewModeScope, ReviewModeStatus };

export interface ReviewServiceDeps {
  newId?: () => string;
  now?: () => string;
  captureDiff?: CaptureDiff;
  /**
   * The lens-execution port (ADR 0031). Absent by default: a service without
   * one refuses every execution as `executor_unavailable` instead of
   * crashing, so the MCP tool stays honest on a host that configured no
   * executor.
   */
  executeLens?: ExecuteLens;
  /**
   * The probe-tree materializer port (ADR 0034). Defaults to the temp-tree
   * adapter: a relayed refutation materializes the frozen candidate and
   * points its prompt at the probe tree, while lens execution does not
   * materialize in v1.
   */
  materializeProbe?: MaterializeProbe;
  /**
   * The probe-command runner port (ADR 0035). Defaults to the spawn
   * adapter: a claimed reproduction is replayed without a shell inside a
   * fresh submit-time probe tree and admitted only on exit+stdout match.
   */
  runProbeCommand?: RunProbeCommand;
  /** Global review-mode store; defaults to the JSON store under the user's home. */
  globalModeStore?: ReviewModeStore;
  /**
   * Content-addressed store for captured patches; defaults to the filesystem
   * store under `<project>/.gentle-mcp/objects` (or the repository's git
   * common dir when the project is a checkout). Review start persists the
   * patch there so it survives the worktree, and doctor verifies it.
   */
  objectStore?: ReviewObjectStore;
}

export interface ReviewSummary {
  id: string;
  taskId?: string;
  lineageId?: string;
  supersedes?: string;
  receiptId?: string;
  status: ReviewStatus;
  verdict?: Review['verdict'];
  baseRef: string;
  diffSha256: string;
  filesChanged: string[];
  filesChangedCount: number;
  frozenFileCount: number;
  findingsCount: number;
  evidenceCount: number;
  revision: number;
  evidenceTipHash?: string;
  evidenceVerified: boolean;
  burned: boolean;
  inCorrection: boolean;
  correctionValidated: boolean;
  capturedLenses: ReviewLens[];
  riskTier?: RiskTier;
  riskReasons?: string[];
  requiredLenses: ReviewLens[];
  artifactSubjects: { lens: ReviewLens; capture: string; refute: string }[];
  selectedLenses?: ReviewLens[];
  lensSelectionReason?: string;
  agentEscalation?: AgentEscalation;
  originalChangedLines?: number;
  correctionBudget?: number;
  correctionBudgetPolicy?: string;
  correctionActualLines?: number;
  recovery?: RecoveryProvenance;
  policyHash?: string;
  generation?: number;
  createdAt: string;
  updatedAt: string;
  acknowledgedAt?: string;
  ackBy?: string;
  abandonedAt?: string;
  abandonedBy?: string;
  abandonReason?: string;
  invalidatedAt?: string;
  invalidatedBy?: string;
  invalidateReason?: string;
  /**
   * review_start only: the CAS digest of the captured patch, stored under
   * `.gentle-mcp/objects` (shared through the git common dir in a checkout). A response field, never persisted state.
   */
  patchObject?: string;
  /** review_start only: why the patch was not stored (over the object cap). */
  patchSkipped?: string;
}

export function summarizeReview(review: Review): ReviewSummary {
  return {
    id: review.id,
    ...(review.taskId !== undefined ? { taskId: review.taskId } : {}),
    ...(review.lineageId !== undefined ? { lineageId: review.lineageId } : {}),
    ...(review.supersedes !== undefined ? { supersedes: review.supersedes } : {}),
    ...(review.receipt !== undefined ? { receiptId: review.receipt.id } : {}),
    status: review.status,
    ...(review.verdict !== undefined ? { verdict: review.verdict } : {}),
    baseRef: review.baseRef,
    diffSha256: review.diffSha256,
    filesChanged: [...review.filesChanged],
    filesChangedCount: review.filesChanged.length,
    frozenFileCount: (review.frozenFiles ?? []).length,
    findingsCount: review.findings.length,
    evidenceCount: (review.evidence ?? []).length,
    revision: revisionFor(review),
    ...((review.evidence ?? []).length > 0
      ? { evidenceTipHash: review.evidence[review.evidence.length - 1].hash }
      : {}),
    evidenceVerified: verifyReviewEvidence(review),
    burned: review.status === 'acknowledged',
    inCorrection: review.status === 'correcting',
    correctionValidated: (review.evidence ?? []).some((event) => event.kind === 'correction_validated'),
    capturedLenses: capturedLenses(review),
    ...(review.risk !== undefined ? { riskTier: review.risk.tier, riskReasons: [...review.risk.reasons] } : {}),
    requiredLenses: [...lensPlanFor(review)],
    artifactSubjects: lensPlanFor(review).map((lens) => ({
      lens,
      capture: artifactSubjectFor(review, lens, 'capture'),
      refute: artifactSubjectFor(review, lens, 'refute'),
    })),
    ...(review.selectedLenses !== undefined ? { selectedLenses: [...review.selectedLenses] } : {}),
    ...(review.lensSelectionReason !== undefined ? { lensSelectionReason: review.lensSelectionReason } : {}),
    ...(review.agentEscalation !== undefined ? { agentEscalation: { ...review.agentEscalation } } : {}),
    ...(review.originalChangedLines !== undefined ? { originalChangedLines: review.originalChangedLines } : {}),
    ...(review.correctionBudget !== undefined ? { correctionBudget: review.correctionBudget } : {}),
    ...(review.correctionBudgetPolicy !== undefined ? { correctionBudgetPolicy: review.correctionBudgetPolicy } : {}),
    ...(review.correctionActualLines !== undefined ? { correctionActualLines: review.correctionActualLines } : {}),
    ...(review.policyHash !== undefined ? { policyHash: review.policyHash } : {}),
    ...(review.generation !== undefined ? { generation: review.generation } : {}),
    ...(review.recovery !== undefined
      ? {
          recovery: {
            ...review.recovery,
            ...(review.recovery.evidenceRefs !== undefined ? { evidenceRefs: [...review.recovery.evidenceRefs] } : {}),
          },
        }
      : {}),
    createdAt: review.createdAt,
    updatedAt: review.updatedAt,
    ...(review.acknowledgedAt !== undefined ? { acknowledgedAt: review.acknowledgedAt } : {}),
    ...(review.ackBy !== undefined ? { ackBy: review.ackBy } : {}),
    ...(review.abandonedAt !== undefined ? { abandonedAt: review.abandonedAt } : {}),
    ...(review.abandonedBy !== undefined ? { abandonedBy: review.abandonedBy } : {}),
    ...(review.abandonReason !== undefined ? { abandonReason: review.abandonReason } : {}),
    ...(review.invalidatedAt !== undefined ? { invalidatedAt: review.invalidatedAt } : {}),
    ...(review.invalidatedBy !== undefined ? { invalidatedBy: review.invalidatedBy } : {}),
    ...(review.invalidateReason !== undefined ? { invalidateReason: review.invalidateReason } : {}),
  };
}

export interface CaptureFindingInput {
  lens: ReviewLens;
  severity: FindingSeverity;
  path?: string;
  line?: number;
  message: string;
  attestedBy?: string;
  expectedRevision: number;
}

/**
 * One relayed lens execution request (ADR 0032): the composed prompt the host
 * agent runs with its own subagent mechanism, plus the revision it was
 * composed against. Stateless by design: issuing it stores nothing, bumps no
 * revision and records no evidence.
 */
export interface RelayLensRequest {
  reviewId: string;
  lens: ReviewLens;
  expectedRevision: number;
  prompt: string;
}

/**
 * One per-lens outcome of a whole-plan execution (ADR 0036): admitted with
 * its finding count, or refused with the refusal message (which carries its
 * code as a prefix, like every `LensExecutionRefusedError` message).
 */
export type PlanLensExecutionOutcome =
  | { lens: ReviewLens; ok: true; findings: number }
  | { lens: ReviewLens; ok: false; error: string };

/** The result of executing the whole frozen lens plan in one call (ADR 0036). */
export interface PlanExecutionResult {
  review: Review;
  lenses: PlanLensExecutionOutcome[];
}

/** One per-lens entry of a batched relay plan request (ADR 0036). */
export type RelayPlanLensEntry =
  | { lens: ReviewLens; ok: true; prompt: string }
  | { lens: ReviewLens; ok: false; error: string };

/**
 * A batched relay plan request (ADR 0036): one prompt per planned lens, or a
 * per-lens refusal (for example an over-budget prompt). Stateless like the
 * single-lens relay: issuing it stores nothing and bumps no revision.
 */
export interface RelayPlanRequestResult {
  reviewId: string;
  expectedRevision: number;
  lenses: RelayPlanLensEntry[];
}

/**
 * One relayed refutation request (ADR 0033): the composed refutation prompt
 * the host agent runs with its own subagent mechanism, plus the revision it
 * was composed against. Stateless by design, like the lens relay: issuing it
 * stores nothing, bumps no revision and records no evidence.
 */
export interface RelayRefuteRequest {
  reviewId: string;
  findingIndex: number;
  expectedRevision: number;
  prompt: string;
  probeDir: string;
}

/**
 * Compare-and-swap guard (ADR 0025, required by ADR 0026): every mutation
 * must pass the revision it observed via review_status (the STATUS binding
 * revision, or the last summary revision). A missing or malformed
 * expectedRevision, or one that no longer matches after another mutation
 * moved the review, is refused inside the lock, before the domain
 * transition, and stores nothing.
 */
function assertRevision(review: Review, expectedRevision: number): void {
  if (expectedRevision === undefined || !Number.isInteger(expectedRevision) || expectedRevision < 0) {
    throw new Error('expectedRevision is required: call review_status and pass the binding revision');
  }
  if (expectedRevision !== revisionFor(review)) {
    throw new Error(
      `revision conflict: expected revision ${expectedRevision} but current revision is ${revisionFor(review)}`,
    );
  }
}

function locked<T>(store: StateStore, projectRoot: string, fn: () => T): T {
  return store.withLock ? store.withLock(projectRoot, fn) : fn();
}

/**
 * Build an agent escalation from the paired start/assess inputs: the item
 * and the reason must come together, mirroring gentle-ai's flags. The reason
 * is validated untrimmed (the bound applies to the trimmed text) and the
 * frozen copy stored on the review carries it trimmed.
 */
/**
 * The original changed lines of a capture (ADR 0024). The real adapter always
 * reports them; a injected fake capture without the field falls back to the
 * frozen manifest's non-binary line count so the budget derivation still has
 * a deterministic input.
 */
function originalLinesOf(captured: DiffCapture): number {
  if (typeof captured.originalChangedLines === 'number') return captured.originalChangedLines;
  return (captured.frozenFiles ?? [])
    .filter((file) => !file.binary)
    .reduce((sum, file) => sum + file.lineCount, 0);
}

/** Blocker-cited frozen paths, mirroring the domain's correction-scope derivation. */
function blockerCitedPaths(review: Review): string[] {
  const paths: string[] = [];
  for (const finding of review.findings) {
    if (finding.severity !== 'blocker' || finding.refutedBy !== undefined || finding.path === undefined) continue;
    if (!paths.includes(finding.path)) paths.push(finding.path);
  }
  return paths;
}

/**
 * Paths whose frozen entry moved between the stored manifest and a recapture,
 * duplicating the domain's minimal equality (path, sha256, size, lineCount,
 * deleted; the binary flag is manifest metadata, not identity).
 */
function frozenEntryMoved(left: FrozenFile, right: FrozenFile): boolean {
  return (
    left.path !== right.path ||
    left.sha256 !== right.sha256 ||
    left.size !== right.size ||
    left.lineCount !== right.lineCount ||
    (left.deleted === true) !== (right.deleted === true)
  );
}

function changedFrozenPaths(review: Review, recaptured: readonly FrozenFile[]): string[] {
  const originalByPath = new Map((review.frozenFiles ?? []).map((file) => [file.path, file]));
  const recapturedByPath = new Map(recaptured.map((file) => [file.path, file]));
  const changed: string[] = [];
  for (const file of recaptured) {
    const original = originalByPath.get(file.path);
    if (!original || frozenEntryMoved(original, file)) changed.push(file.path);
  }
  for (const file of review.frozenFiles ?? []) {
    if (!recapturedByPath.has(file.path)) changed.push(file.path);
  }
  return changed;
}

function buildEscalation(input: { escalateItem?: number; escalateReason?: string }): AgentEscalation | undefined {
  if (input.escalateItem === undefined && input.escalateReason === undefined) return undefined;
  if (input.escalateItem === undefined || input.escalateReason === undefined) {
    throw new Error('pass escalateItem and escalateReason together');
  }
  const escalation: AgentEscalation = { item: input.escalateItem, reason: input.escalateReason };
  validateAgentEscalation(escalation);
  return { item: escalation.item, reason: escalation.reason.trim() };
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
  const materializeProbe = deps.materializeProbe ?? createProbeMaterializer();
  const runProbeCommand = deps.runProbeCommand ?? createProbeCommandRunner();
  const globalModeStore = deps.globalModeStore ?? new JsonReviewModeStore();
  const objectStore = deps.objectStore ?? new FileReviewObjectStore();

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

  /**
   * Resolve the effective review mode (ADR 0016): the global store plus the
   * loaded clone state (a null state means the clone scope is unset). A
   * missing or corrupt global store never throws here: it fails closed. An
   * unreadable project state projects off for the same reason - the mode is a
   * safety net, so every failure resolves toward disabled, never toward a
   * silent re-enable.
   */
  function modeStatus(projectRoot: string): ReviewModeStatus {
    let globalPreference: ReviewModePreference | undefined;
    try {
      globalPreference = globalModeStore.load();
    } catch {
      globalPreference = 'off';
    }
    let clonePreference: ReviewModePreference | undefined;
    try {
      clonePreference = store.load(projectRoot)?.reviewMode;
    } catch {
      clonePreference = 'off';
    }
    return resolveReviewMode({ global: globalPreference, clone: clonePreference });
  }

  /** A lens may only execute (in-process or relayed) while the review is capturing. */
  function assertCapturing(candidate: Review): void {
    if (candidate.status !== 'capturing') {
      throw new Error(`cannot execute a lens on a ${candidate.status} review`);
    }
  }

  /** A lens may only execute (in-process or relayed) while capturing and in the frozen plan. */
  function assertExecutable(candidate: Review, lens: ReviewLens): void {
    assertCapturing(candidate);
    const plan = lensPlanFor(candidate);
    if (!plan.includes(lens)) {
      throw new LensExecutionRefusedError(
        'lens_not_planned',
        `lens "${lens}" is not in this review's selected lens plan (${plan.join(', ')})`,
      );
    }
  }

  /**
   * The shared post-execution admission tail for the command and relay paths
   * (ADR 0031/0032): validate the whole result, recapture and compare the
   * candidate hash, then admit every finding inside the store lock with one
   * clock and one save. Validation precedes any admission and the drift
   * check precedes the lock, so a malformed result or a moved candidate
   * stores nothing, whichever transport produced the result.
   */
  async function admitExecutedResult(input: {
    projectRoot: string;
    reviewId: string;
    lens: ReviewLens;
    expectedRevision: number;
    before: Review;
    result: unknown;
  }): Promise<Review> {
    const validated = validateExecutedResult(input.result, input.lens);
    if (!validated.ok) {
      throw new LensExecutionRefusedError(validated.code, validated.reason);
    }
    const { attestedBy, findings } = validated;
    const capturedAfter = await captureDiff(input.projectRoot, input.before.baseRef);
    if (capturedAfter.diffSha256 !== input.before.diffSha256) {
      throw new LensExecutionRefusedError(
        'candidate_moved',
        'the candidate diff changed while the lens executed; its result is refused and nothing was stored',
      );
    }
    return locked(store, input.projectRoot, () => {
      const state = loadExisting(input.projectRoot, input.reviewId);
      const review = findReview(state, input.reviewId);
      assertRevision(review, input.expectedRevision);
      assertExecutable(review, input.lens);
      // One clock for every finding of this execution, and one save at the
      // end: a finding that fails admission refuses the whole result.
      const timestamp = now();
      let updated = review;
      for (const finding of findings) {
        updated = captureFindingInDomain(
          updated,
          {
            lens: finding.lens,
            severity: finding.severity,
            ...(finding.path !== undefined ? { path: finding.path } : {}),
            ...(finding.line !== undefined ? { line: finding.line } : {}),
            message: finding.message,
            attestedBy,
            recordedAt: timestamp,
          },
          timestamp,
        );
      }
      if (findings.length > 0) store.save(input.projectRoot, replaceReview(state, updated));
      return cloneReview(updated);
    });
  }

  /**
   * The shared locked refutation admission for the direct and relayed paths
   * (ADR 0033): revision CAS, domain `refuteFinding`, one clock and one save,
   * exactly once. The domain owns every refutation rule - bounds, blocker-only,
   * not-already-refuted, frozen-citation validity and refuter independence -
   * so a submission by the capturer refuses here and stores nothing, with no
   * second check in the service.
   */
  function admitRefutation(
    projectRoot: string,
    reviewId: string,
    input: { findingIndex: number; by: string; reason: string; path?: string; line?: number; expectedRevision: number },
  ): Review {
    return locked(store, projectRoot, () => {
      const state = loadExisting(projectRoot, reviewId);
      const review = findReview(state, reviewId);
      assertRevision(review, input.expectedRevision);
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
  }

  return {
    /** The effective review mode for a project: any off wins, on by default. */
    mode(projectRoot: string): ReviewModeStatus {
      return modeStatus(projectRoot);
    },

    /**
     * Set the review mode in one scope and return the resulting status.
     * Clone writes ride the project state lock; global writes go to the
     * global store. The MCP surface exposes status only — writes are
     * CLI-only so an agent call can never undo a standing opt-out.
     */
    setMode(projectRoot: string, scope: ReviewModeScope, preference: ReviewModePreference): ReviewModeStatus {
      if (scope === 'global') {
        // Serialize the global write with the shared file lock when the store
        // offers one; a plain injected store keeps the unlocked write.
        const lockable = globalModeStore as ReviewModeStore & { withLock?: <T>(fn: () => T) => T };
        const write = () => globalModeStore.save(preference);
        if (lockable.withLock !== undefined) lockable.withLock(write);
        else write();
      } else {
        locked(store, projectRoot, () => {
          const existing = store.load(projectRoot);
          const state = existing ?? initialState(projectRoot, now());
          store.save(projectRoot, withReviewMode(state, preference));
        });
      }
      return modeStatus(projectRoot);
    },

    async start(
      projectRoot: string,
      input: {
        taskId?: string;
        baseRef?: string;
        consent?: { diffSha256: string };
        supersedes?: string;
        disposition?: RecoveryDisposition;
        dispositionReason?: string;
        actor?: string;
        maintainerAuthorization?: string;
        lenses?: readonly string[];
        lensesReason?: string;
        focus?: string;
        escalateItem?: number;
        escalateReason?: string;
      },
    ): Promise<ReviewSummary> {
      // Recovery pairing (ADR 0027) is checked before any capture: a
      // superseding start must declare disposition, reason and actor together,
      // and none of them may appear without a superseded predecessor.
      const recoveryDeclared =
        input.disposition !== undefined ||
        input.dispositionReason !== undefined ||
        input.actor !== undefined ||
        input.maintainerAuthorization !== undefined;
      if (input.supersedes === undefined && recoveryDeclared) {
        throw new Error('recovery disposition requires supersedes');
      }
      if (input.supersedes !== undefined) {
        if (input.disposition === undefined) {
          throw new Error('superseding review_start requires a recovery disposition: pass disposition');
        }
        if (input.dispositionReason === undefined) {
          throw new Error('superseding review_start requires a recovery disposition reason: pass dispositionReason');
        }
        if (input.actor === undefined) {
          throw new Error('superseding review_start requires a recovery actor: pass actor');
        }
      }
      // The user-owned review mode switch (ADR 0016) is checked FIRST,
      // before any capture: when it is off, no new review starts and nothing
      // is written. In-flight operations (capture/seal/correction/ack) are
      // unaffected; off blocks new starts only.
      if (modeStatus(projectRoot).effective === 'off') {
        throw new Error(
          'review mode is disabled for this project (receipt-driven development is off): run `gentle-mcp review-mode enable` to re-enable it',
        );
      }
      const escalation = buildEscalation(input);
      // Capture before loading: no snapshot is held across the git await, so
      // a task created meanwhile is read fresh below and cannot be erased.
      const captured = await captureDiff(projectRoot, input.baseRef);
      // Escalation raises the tier BEFORE lens selection and consent,
      // mirroring gentle-ai START: the frozen plan and the consent envelope
      // always name the escalated high tier, and assess reports the same.
      const assessment = escalateAssessment(assessRisk(captured.frozenFiles ?? []), escalation);
      // Lens selection comes before consent, mirroring the facade flow: the
      // consent envelope must name the final frozen plan, not the tier default.
      let plan: ReviewLens[];
      let agentSelected = false;
      if (input.lenses !== undefined) {
        if (input.focus !== undefined) {
          throw new Error('pass either lenses with lensesReason or focus, not both');
        }
        validateLensSelectionReason(input.lensesReason ?? '');
        plan = selectAgentReviewLenses(assessment, input.lenses);
        agentSelected = true;
      } else if (input.lensesReason !== undefined) {
        throw new Error('lensesReason requires lenses');
      } else {
        plan = selectReviewLenses(assessment, input.focus);
      }
      // Consent is the human's decision about THIS exact candidate, named by
      // its diff hash: a medium or high tier refuses to start until the caller
      // passes consent for the assessed diff, and a refused start writes
      // nothing (the lock below is never entered). A bare boolean no longer
      // grants it - it can be sent without ever relaying the envelope to the
      // human, while the exact hash binds the decision to the reviewed bytes.
      const decision = checkConsent({ ...assessment, requiredLenses: plan }, captured.diffSha256, input.consent);
      if (!decision.ok) throw new ConsentRequiredError(decision.request, decision.reason);
      return locked(store, projectRoot, () => {
        const existing = store.load(projectRoot);
        if (input.taskId !== undefined) {
          const task = existing?.tasks.find((candidate) => candidate.id === input.taskId);
          if (!task) throw new Error(`task not found: ${input.taskId}`);
        }
        const state = existing ?? initialState(projectRoot, now());
        // Resolve lineage inside the lock, against the freshest state: a
        // superseded id must exist and must not already be acknowledged.
        const lineage = input.supersedes !== undefined ? resolveSupersession(state.reviews, input.supersedes) : undefined;
        // Frozen recovery provenance (ADR 0027): built from the predecessor as
        // re-read inside the lock, so predecessorRevision names the exact
        // evidence length this supersession observed. Only scope_changed may
        // preserve the predecessor's consumed correction accounting.
        let recovery: RecoveryProvenance | undefined;
        let generation: number | undefined;
        if (lineage !== undefined) {
          const predecessor = state.reviews.find((candidate) => candidate.id === lineage.supersedes)!;
          // No-fork guard (ADR 0030): a predecessor that already has a
          // successor cannot be superseded again, so a lineage stays a chain
          // instead of forking silently. Refused before anything is created.
          const existingSuccessor = state.reviews.find((candidate) => candidate.supersedes === predecessor.id);
          if (existingSuccessor !== undefined) {
            throw new Error(
              `lineage fork refused: ${predecessor.id} already has a successor (${existingSuccessor.id}); inspect the existing authority`,
            );
          }
          generation = generationOf(predecessor, new Map(state.reviews.map((candidate) => [candidate.id, candidate]))) + 1;
          if (input.disposition === 'invalidated' && predecessor.status !== 'invalidated') {
            throw new Error('disposition invalidated requires an invalidated predecessor');
          }
          const predecessorSpentAttempt = (predecessor.evidence ?? []).some(
            (event) => event.kind === 'correction_started',
          );
          const evidenceRefs =
            input.disposition === 'escalated'
              ? predecessor.findings
                  .map((finding) => finding.artifactDigest)
                  .filter((digest): digest is string => digest !== undefined)
              : undefined;
          if (evidenceRefs !== undefined) {
            const digests = new Set(
              predecessor.findings
                .map((finding) => finding.artifactDigest)
                .filter((digest): digest is string => digest !== undefined),
            );
            for (const ref of evidenceRefs) {
              if (!digests.has(ref)) throw new Error(`recovery evidence ref is not a predecessor finding digest: ${ref}`);
            }
          }
          recovery = {
            predecessorLineageId: predecessor.id,
            predecessorRevision: revisionFor(predecessor),
            disposition: input.disposition as RecoveryDisposition,
            reason: input.dispositionReason as string,
            actor: input.actor as string,
            ...(input.disposition === 'escalated' && input.maintainerAuthorization !== undefined
              ? { maintainerAuthorization: input.maintainerAuthorization }
              : {}),
            consumedCorrectionAttempts:
              input.disposition === 'scope_changed' && predecessorSpentAttempt ? 1 : 0,
            consumedCorrectionLines:
              input.disposition === 'scope_changed' ? (predecessor.correctionActualLines ?? 0) : 0,
            ...(evidenceRefs !== undefined && evidenceRefs.length > 0 ? { evidenceRefs } : {}),
          };
        }
        const review = createReviewInDomain({
          id: newId(),
          taskId: input.taskId,
          ...(lineage !== undefined ? { lineageId: lineage.lineageId, supersedes: lineage.supersedes } : {}),
          baseRef: captured.baseRef,
          diffSha256: captured.diffSha256,
          filesChanged: captured.filesChanged,
          frozenFiles: captured.frozenFiles ?? [],
          risk: assessment,
          // Freeze the actual plan whenever the caller chose it (focus or an
          // agent selection); a plain default start falls back to the tier
          // plan in risk.requiredLenses, exactly like a legacy review.
          ...(agentSelected || input.focus !== undefined ? { selectedLenses: plan } : {}),
          ...(agentSelected ? { lensSelectionReason: (input.lensesReason as string).trim() } : {}),
          ...(escalation !== undefined ? { agentEscalation: escalation } : {}),
          // Freeze the correction budget at start (ADR 0024): derived from the
          // captured original changed lines, never re-derived afterwards.
          originalChangedLines: originalLinesOf(captured),
          correctionBudget: correctionBudgetFor(originalLinesOf(captured)),
          correctionBudgetPolicy: CORRECTION_BUDGET_POLICY,
          ...(recovery !== undefined ? { recovery } : {}),
          // Freeze the canonical policy content at start (ADR 0028): the
          // domain derives and stores its sha256 beside it.
          policyContent: reviewPolicyContent(),
          ...(generation !== undefined ? { generation } : {}),
          now: now(),
        });
        // Persist the captured patch content-addressed, inside the same lock as
        // the state write: the transient capture is otherwise lost when the
        // worktree moves. The pointer is keyed by the review identity
        // (diffSha256), never used as an object key, since it also fingerprints
        // untracked files. An over-cap patch is skipped, not truncated.
        const patchBytes = Buffer.from(captured.patch, 'utf8');
        let patchObject: string | undefined;
        let patchSkipped: string | undefined;
        if (patchBytes.length > MAX_DIFF_BYTES) {
          patchSkipped = `patch is ${patchBytes.length} bytes, over the ${MAX_DIFF_BYTES}-byte object cap; not stored`;
        } else {
          patchObject = objectStore.put(projectRoot, patchBytes);
          objectStore.putPatch(projectRoot, captured.diffSha256, patchObject);
        }
        store.save(projectRoot, withReviews(state, [...state.reviews, review]));
        const summary = summarizeReview(review);
        return {
          ...summary,
          ...(patchObject !== undefined ? { patchObject } : {}),
          ...(patchSkipped !== undefined ? { patchSkipped } : {}),
        };
      });
    },

    /** Assess the candidate without writing anything: the consent envelope's preview. */
    async assess(
      projectRoot: string,
      input: { baseRef?: string; escalateItem?: number; escalateReason?: string } = {},
    ): Promise<
      RiskAssessment & { filesChangedCount: number; diffSha256: string; originalChangedLines: number; correctionBudget: number }
    > {
      const escalation = buildEscalation(input);
      const captured = await captureDiff(projectRoot, input.baseRef);
      const assessment = escalateAssessment(assessRisk(captured.frozenFiles ?? []), escalation);
      const originalChangedLines = originalLinesOf(captured);
      return {
        ...assessment,
        filesChangedCount: captured.filesChanged.length,
        diffSha256: captured.diffSha256,
        originalChangedLines,
        correctionBudget: correctionBudgetFor(originalChangedLines),
      };
    },

    /**
     * Is this exact change already approved? Captures the diff (like assess)
     * and looks for an acknowledged approved review with the same diff hash
     * and an equivalent frozen manifest. Read-only: nothing is written.
     */
    async coverage(
      projectRoot: string,
      input: { baseRef?: string } = {},
    ): Promise<ReviewCoverage> {
      const captured = await captureDiff(projectRoot, input.baseRef);
      // Off means the gate is unmanaged (ADR 0016): never covered, but
      // distinctly disabled so callers can exit 0 instead of blocking.
      if (modeStatus(projectRoot).effective === 'off') {
        return { covered: false, diffSha256: captured.diffSha256, disabled: true };
      }
      const state = store.load(projectRoot);
      if (state === null) return { covered: false, diffSha256: captured.diffSha256 };
      // A receipt is only evidence while its chain verifies and the receipt id
      // is reproducible from the stored fields: coverage is a gate primitive,
      // so a hand-edited acknowledged review must answer covered:false. The
      // chain must be non-empty (every genuine review seeds a started event),
      // so a hand-written review cannot cover a diff by carrying no evidence;
      // a legacy acknowledged review without a receipt still counts when that
      // chain verifies, and simply reports no receiptId.
      const matches = state.reviews.filter(
        (review) =>
          review.status === 'acknowledged' &&
          review.verdict === 'approved' &&
          (review.evidence ?? []).length > 0 &&
          verifyReviewEvidence(review) &&
          (review.receipt === undefined ||
            review.receipt.id === receiptIdFor(review, review.receipt.acknowledgedAt)) &&
          review.diffSha256 === captured.diffSha256 &&
          !frozenManifestMoved(review.frozenFiles, captured.frozenFiles ?? []),
      );
      if (matches.length === 0) return { covered: false, diffSha256: captured.diffSha256 };
      const newest = matches.reduce((best, review) =>
        (review.acknowledgedAt ?? review.updatedAt) >= (best.acknowledgedAt ?? best.updatedAt) ? review : best,
      );
      return {
        covered: true,
        reviewId: newest.id,
        ...(newest.receipt !== undefined ? { receiptId: newest.receipt.id } : {}),
        lineageId: newest.lineageId ?? newest.id,
        diffSha256: captured.diffSha256,
      };
    },

    /**
     * STATUS negotiation (ADR 0025): derive the sole next transition and the
     * current revision for an existing review, or for a fresh candidate when
     * no reviewId names one. Read-only: nothing is written. For a correcting
     * review the correction-budget flags are measured against a recapture
     * exactly as validateCorrection measures them (changed cited paths since
     * the correction-start snapshot); the context flag counts the recaptured
     * lineCount of those changed cited paths.
     */
    async status(
      projectRoot: string,
      input: { reviewId?: string; baseRef?: string } = {},
    ): Promise<ReviewStatusView & { reviewId?: string }> {
      const mode = modeStatus(projectRoot);
      if (input.reviewId !== undefined) {
        const review = cloneReview(findReview(loadExisting(projectRoot, input.reviewId), input.reviewId));
        let correctionBudgetExceeded: boolean | undefined;
        let correctionContextExceeded: boolean | undefined;
        if (review.status === 'correcting') {
          const recaptured = await captureDiff(projectRoot, review.baseRef);
          const changed = new Set(changedFrozenPaths(review, recaptured.frozenFiles ?? []));
          const changedCited = blockerCitedPaths(review).filter((path) => changed.has(path));
          if (review.correctionBaseline !== undefined && review.correctionBudget !== undefined) {
            const measured = await changedLinesSinceSnapshot(projectRoot, review.correctionBaseline, changedCited);
            const actual = Object.values(measured).reduce((sum, lines) => sum + lines, 0);
            correctionBudgetExceeded = actual > review.correctionBudget;
          }
          const recapturedByPath = new Map((recaptured.frozenFiles ?? []).map((file) => [file.path, file]));
          const contextLines = changedCited.reduce(
            (sum, path) => sum + (recapturedByPath.get(path)?.lineCount ?? 0),
            0,
          );
          correctionContextExceeded = contextLines > MAX_CORRECTION_CONTEXT_LINES;
        }
        return {
          ...reviewStatusFor({
            mode,
            review,
            ...(correctionBudgetExceeded !== undefined ? { correctionBudgetExceeded } : {}),
            ...(correctionContextExceeded !== undefined ? { correctionContextExceeded } : {}),
          }),
          reviewId: review.id,
        };
      }
      const captured = await captureDiff(projectRoot, input.baseRef);
      assessRisk(captured.frozenFiles ?? []);
      return reviewStatusFor({
        mode,
        fresh: { diffSha256: captured.diffSha256, filesChangedCount: captured.filesChanged.length },
      });
    },

    capture(projectRoot: string, reviewId: string, input: CaptureFindingInput): Review {
      return locked(store, projectRoot, () => {
        const state = loadExisting(projectRoot, reviewId);
        const review = findReview(state, reviewId);
        assertRevision(review, input.expectedRevision);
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

    /**
     * Execute one planned lens over the frozen candidate and admit what it
     * returns (ADR 0031). The candidate hash is re-checked before and after
     * the execution, the whole result is validated before anything is
     * admitted, and admission runs inside the store lock: a moved candidate,
     * a malformed result, a lens outside the frozen plan or a revision that
     * changed meanwhile stores nothing.
     */
    async executeLens(
      projectRoot: string,
      reviewId: string,
      input: { lens: ReviewLens; expectedRevision: number },
    ): Promise<Review> {
      const before = findReview(loadExisting(projectRoot, reviewId), reviewId);
      assertRevision(before, input.expectedRevision);
      assertExecutable(before, input.lens);
      const capturedBefore = await captureDiff(projectRoot, before.baseRef);
      if (capturedBefore.diffSha256 !== before.diffSha256) {
        throw new LensExecutionRefusedError(
          'candidate_moved',
          'the candidate diff changed since this review was started; start a new review for the moved candidate',
        );
      }
      const executor = deps.executeLens;
      if (executor === undefined) {
        throw new LensExecutionRefusedError('executor_unavailable', 'no lens executor is configured for this server');
      }
      const executed = await executor({
        reviewId: before.id,
        lens: input.lens,
        baseRef: before.baseRef,
        diffSha256: before.diffSha256,
        patch: capturedBefore.patch,
        frozenFiles: before.frozenFiles ?? [],
      });
      return admitExecutedResult({
        projectRoot,
        reviewId,
        lens: input.lens,
        expectedRevision: input.expectedRevision,
        before,
        result: executed,
      });
    },

    /**
     * Execute the whole frozen lens plan in one call (ADR 0036), mirroring
     * gentle-ai's plan execution: the pre-checks run once (revision CAS,
     * capturing status, candidate-hash re-check), every planned lens launches
     * concurrently, and admission is then serialized strictly in canonical
     * plan order through the same shared tail as `executeLens` - completion
     * order is not authority. Each lens is an independent slot: an executor
     * refusal or an admission refusal records that lens's outcome and never
     * poisons the rest of the plan, so partial success is a successful call
     * (stored findings exist exactly for the ok lenses, and sealing still
     * requires every planned lens). The executor requests take their
     * `frozenFiles` from the hash-matched capture, so a legacy review
     * without a stored manifest still names the frozen bytes; a passive
     * (empty) plan succeeds with no outcomes and needs no executor.
     */
    async executePlan(
      projectRoot: string,
      reviewId: string,
      input: { expectedRevision: number },
    ): Promise<PlanExecutionResult> {
      const before = findReview(loadExisting(projectRoot, reviewId), reviewId);
      assertRevision(before, input.expectedRevision);
      assertCapturing(before);
      const capturedBefore = await captureDiff(projectRoot, before.baseRef);
      if (capturedBefore.diffSha256 !== before.diffSha256) {
        throw new LensExecutionRefusedError(
          'candidate_moved',
          'the candidate diff changed since this review was started; start a new review for the moved candidate',
        );
      }
      const plan = lensPlanFor(before);
      if (plan.length === 0) {
        return { review: cloneReview(before), lenses: [] };
      }
      const executor = deps.executeLens;
      if (executor === undefined) {
        throw new LensExecutionRefusedError('executor_unavailable', 'no lens executor is configured for this server');
      }
      // Launch every planned lens concurrently; a per-lens executor refusal
      // settles as that lens's rejected slot, never as a batch failure.
      const settled = await Promise.allSettled(
        plan.map(async (lens) =>
          executor({
            reviewId: before.id,
            lens,
            baseRef: before.baseRef,
            diffSha256: before.diffSha256,
            patch: capturedBefore.patch,
            frozenFiles: capturedBefore.frozenFiles ?? [],
          }),
        ),
      );
      // Admit strictly in plan order, threading the evolving revision: each
      // admitted review supplies the next expectedRevision, and a refused
      // lens leaves `current` untouched for the lenses after it.
      let current = before;
      const lenses: PlanLensExecutionOutcome[] = [];
      for (let index = 0; index < plan.length; index += 1) {
        const lens = plan[index];
        const outcome = settled[index];
        if (outcome.status === 'rejected') {
          lenses.push({
            lens,
            ok: false,
            error: outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason),
          });
          continue;
        }
        try {
          const admitted = await admitExecutedResult({
            projectRoot,
            reviewId,
            lens,
            expectedRevision: revisionFor(current),
            before: current,
            result: outcome.value,
          });
          const findings = admitted.findings.length - current.findings.length;
          current = admitted;
          lenses.push({ lens, ok: true, findings });
        } catch (error) {
          lenses.push({ lens, ok: false, error: error instanceof Error ? error.message : String(error) });
        }
      }
      return { review: cloneReview(current), lenses };
    },

    /**
     * Compose one relayed lens execution for the host agent (ADR 0032): the
     * same pre-execution checks as `executeLens`, then the domain-composed
     * prompt over the fresh capture. Stateless by design: nothing is stored,
     * no revision is bumped and no evidence is recorded, so the caller runs
     * the prompt with its own subagent mechanism and submits the JSON result
     * through `relaySubmit`.
     */
    async relayRequest(
      projectRoot: string,
      reviewId: string,
      input: { lens: ReviewLens; expectedRevision: number },
    ): Promise<RelayLensRequest> {
      const before = findReview(loadExisting(projectRoot, reviewId), reviewId);
      assertRevision(before, input.expectedRevision);
      assertExecutable(before, input.lens);
      const captured = await captureDiff(projectRoot, before.baseRef);
      if (captured.diffSha256 !== before.diffSha256) {
        throw new LensExecutionRefusedError(
          'candidate_moved',
          'the candidate diff changed since this review was started; start a new review for the moved candidate',
        );
      }
      const prompt = composeLensPrompt({
        reviewId: before.id,
        lens: input.lens,
        baseRef: before.baseRef,
        diffSha256: before.diffSha256,
        patch: captured.patch,
        frozenFiles: before.frozenFiles ?? [],
      });
      const promptBytes = Buffer.byteLength(prompt, 'utf8');
      if (promptBytes > MAX_PROMPT_BYTES) {
        throw new LensExecutionRefusedError(
          'context_budget_exceeded',
          `composed lens prompt is ${promptBytes} bytes (limit ${MAX_PROMPT_BYTES}); ` +
            'the evidence is never truncated, so this candidate cannot be reviewed by one execution',
        );
      }
      return { reviewId: before.id, lens: input.lens, expectedRevision: revisionFor(before), prompt };
    },

    /**
     * Compose relayed lens executions for every planned lens in one call
     * (ADR 0036): the same once-only pre-checks as `relayRequest` (revision
     * CAS, capturing status, candidate-hash comparison), then one budgeted
     * domain-composed prompt per planned lens over the hash-matched capture.
     * A lens whose prompt busts the budget records its own `ok:false` entry
     * and never blocks the others' prompts. Stateless by design, exactly like
     * `relayRequest`: nothing is stored, no revision is bumped and no
     * evidence is recorded; submission stays per-lens via `relaySubmit`.
     */
    async relayPlanRequest(
      projectRoot: string,
      reviewId: string,
      input: { expectedRevision: number },
    ): Promise<RelayPlanRequestResult> {
      const before = findReview(loadExisting(projectRoot, reviewId), reviewId);
      assertRevision(before, input.expectedRevision);
      assertCapturing(before);
      const captured = await captureDiff(projectRoot, before.baseRef);
      if (captured.diffSha256 !== before.diffSha256) {
        throw new LensExecutionRefusedError(
          'candidate_moved',
          'the candidate diff changed since this review was started; start a new review for the moved candidate',
        );
      }
      const lenses: RelayPlanLensEntry[] = lensPlanFor(before).map((lens) => {
        try {
          const prompt = composeLensPrompt({
            reviewId: before.id,
            lens,
            baseRef: before.baseRef,
            diffSha256: before.diffSha256,
            patch: captured.patch,
            frozenFiles: captured.frozenFiles ?? [],
          });
          const promptBytes = Buffer.byteLength(prompt, 'utf8');
          if (promptBytes > MAX_PROMPT_BYTES) {
            throw new LensExecutionRefusedError(
              'context_budget_exceeded',
              `composed lens prompt is ${promptBytes} bytes (limit ${MAX_PROMPT_BYTES}); ` +
                'the evidence is never truncated, so this candidate cannot be reviewed by one execution',
            );
          }
          return { lens, ok: true, prompt };
        } catch (error) {
          return { lens, ok: false, error: error instanceof Error ? error.message : String(error) };
        }
      });
      return { reviewId: before.id, expectedRevision: revisionFor(before), lenses };
    },

    /**
     * Admit one relayed lens result the host agent submits back (ADR 0032):
     * the candidate result is built from the submitted identity and findings
     * and runs through the same admission tail as `executeLens` - whole-result
     * validation, candidate-hash re-check, then locked admission. A refused
     * submit stores nothing.
     */
    async relaySubmit(
      projectRoot: string,
      reviewId: string,
      input: {
        lens: ReviewLens;
        expectedRevision: number;
        attestedBy: string;
        findings: readonly ValidatedExecutedFinding[];
      },
    ): Promise<Review> {
      const before = findReview(loadExisting(projectRoot, reviewId), reviewId);
      return admitExecutedResult({
        projectRoot,
        reviewId,
        lens: input.lens,
        expectedRevision: input.expectedRevision,
        before,
        result: { attestedBy: input.attestedBy, findings: input.findings },
      });
    },

    /**
     * Compose one relayed refutation for the host agent (ADR 0033): revision
     * CAS and `capturing` status, the same target pre-checks the domain
     * `refuteFinding` refuses on (index in range, blocker severity, not
     * already refuted) so a prompt is never composed for nonsense, a recapture
     * whose `diffSha256` must still match the frozen candidate
     * (`candidate_moved`), then the domain-composed prompt over the fresh
     * capture, budget-checked like the lens relay. The frozen candidate is
     * materialized into a probe tree (ADR 0034) and the prompt points at it;
     * a materializer refusal propagates typed. Stateless by design: nothing
     * is stored, no revision is bumped and no evidence is recorded.
     */
    async relayRefuteRequest(
      projectRoot: string,
      reviewId: string,
      input: { findingIndex: number; expectedRevision: number },
    ): Promise<RelayRefuteRequest> {
      const before = findReview(loadExisting(projectRoot, reviewId), reviewId);
      assertRevision(before, input.expectedRevision);
      if (before.status !== 'capturing') {
        throw new Error(`cannot refute findings on a ${before.status} review`);
      }
      if (
        typeof input.findingIndex !== 'number' ||
        !Number.isInteger(input.findingIndex) ||
        input.findingIndex < 0 ||
        input.findingIndex >= before.findings.length
      ) {
        throw new Error(`finding index out of range: ${input.findingIndex}`);
      }
      const finding = before.findings[input.findingIndex];
      if (finding.severity !== 'blocker') {
        throw new Error('only blocker findings can be refuted');
      }
      if (finding.refutedBy !== undefined) {
        throw new Error(`finding already refuted: ${input.findingIndex}`);
      }
      const captured = await captureDiff(projectRoot, before.baseRef);
      if (captured.diffSha256 !== before.diffSha256) {
        throw new LensExecutionRefusedError(
          'candidate_moved',
          'the candidate diff changed since this review was started; start a new review for the moved candidate',
        );
      }
      const assertWithinBudget = (candidate: string): void => {
        const promptBytes = Buffer.byteLength(candidate, 'utf8');
        if (promptBytes > MAX_PROMPT_BYTES) {
          throw new LensExecutionRefusedError(
            'context_budget_exceeded',
            `composed refutation prompt is ${promptBytes} bytes (limit ${MAX_PROMPT_BYTES}); ` +
              'the evidence is never truncated, so this candidate cannot be reviewed by one execution',
          );
        }
      };
      // Legacy reviews stored before frozen manifests existed carry no
      // manifest of their own; the hash-matched fresh capture is the only
      // manifest naming the frozen bytes, so both the materializer and the
      // prompt take theirs from it. For reviews that stored a manifest the
      // two are identical (the diff hash just compared), so nothing changes.
      const capturedFrozenFiles = captured.frozenFiles ?? [];
      const promptRequest = {
        reviewId: before.id,
        findingIndex: input.findingIndex,
        baseRef: before.baseRef,
        diffSha256: before.diffSha256,
        patch: captured.patch,
        frozenFiles: capturedFrozenFiles,
        finding,
      };
      // Budget first, so an over-budget candidate refuses before any probe
      // tree is materialized; the final prompt is budget-checked again
      // because the probe section is part of the bytes the host receives.
      assertWithinBudget(composeRefutationPrompt(promptRequest));
      const materialized = await materializeProbe({
        projectRoot,
        baseRef: before.baseRef,
        patch: captured.patch,
        frozenFiles: capturedFrozenFiles,
      });
      let prompt: string;
      try {
        prompt = composeRefutationPrompt({ ...promptRequest, probeDir: materialized.probeDir });
        assertWithinBudget(prompt);
      } catch (error) {
        // The tree is already materialized and no prompt will point at it:
        // dispose it (swallowing disposal failures) instead of stranding
        // it in os.tmpdir(). A successful request never disposes; the host
        // refuter uses the tree under ordinary OS-temp lifetime.
        try {
          await materialized.dispose();
        } catch {
          // Disposal failure never replaces the refusal being propagated.
        }
        throw error;
      }
      return {
        reviewId: before.id,
        findingIndex: input.findingIndex,
        expectedRevision: revisionFor(before),
        prompt,
        probeDir: materialized.probeDir,
      };
    },

    /**
     * Admit one relayed refutation the host agent submits back (ADR 0033):
     * the candidate is recaptured and its hash compared first
     * (`candidate_moved`), then the submission runs through the same locked
     * admission as `refute` - revision CAS, domain `refuteFinding` (bounds,
     * independence, frozen citation), one clock and one save. The
     * `{"upheld":true}` outcome is never submitted: the tool schema requires
     * `by`/`reason`, and the absence of a submission is the uphold signal.
     * A refused submit stores nothing.
     */
    async relayRefuteSubmit(
      projectRoot: string,
      reviewId: string,
      input: {
        findingIndex: number;
        expectedRevision: number;
        by: string;
        reason: string;
        path?: string;
        line?: number;
        reproduction?: ReplayClaim;
      },
    ): Promise<Review> {
      const before = findReview(loadExisting(projectRoot, reviewId), reviewId);
      const captured = await captureDiff(projectRoot, before.baseRef);
      if (captured.diffSha256 !== before.diffSha256) {
        throw new LensExecutionRefusedError(
          'candidate_moved',
          'the candidate diff changed since this review was started; start a new review for the moved candidate',
        );
      }
      if (input.reproduction !== undefined) {
        // Server-side replay (ADR 0035): validate the claim before any
        // probe exists, materialize a FRESH submit-time probe from the
        // captured manifest (never a request-time directory), run the
        // claimed argv there, dispose in `finally`, and admit only on an
        // exit+stdout match after probe-path normalization.
        const validated = validateReplayClaim(input.reproduction);
        if (!validated.ok) {
          throw new ProbeTreeRefusedError('replay_malformed', validated.reason);
        }
        const claim = validated.claim;
        const materialized = await materializeProbe({
          projectRoot,
          baseRef: before.baseRef,
          patch: captured.patch,
          frozenFiles: captured.frozenFiles ?? [],
        });
        let actual: ProbeCommandResult;
        try {
          actual = await runProbeCommand({
            cwd: materialized.probeDir,
            argv: claim.argv,
            timeoutMs: REPLAY_TIMEOUT_MS,
            maxStdoutBytes: REPLAY_MAX_STDOUT_BYTES,
          });
        } finally {
          try {
            await materialized.dispose();
          } catch {
            // Disposal failure never replaces the outcome being propagated.
          }
        }
        if (!replayClaimsMatch(claim, actual)) {
          throw new ProbeTreeRefusedError(
            'replay_mismatch',
            `reproduction replay did not match the claim (claimed exit ${claim.exitCode}, actual exit ${actual.exitCode ?? 'null'}; ` +
              'exit code and normalized stdout must both match)',
          );
        }
      }
      return admitRefutation(projectRoot, reviewId, input);
    },

    refute(
      projectRoot: string,
      reviewId: string,
      input: { findingIndex: number; by: string; reason: string; path?: string; line?: number; expectedRevision: number },
    ): Review {
      return admitRefutation(projectRoot, reviewId, input);
    },

    async seal(projectRoot: string, reviewId: string, expectedRevision: number): Promise<Review> {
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
        assertRevision(review, expectedRevision);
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

    async startCorrection(projectRoot: string, reviewId: string, expectedRevision: number): Promise<Review> {
      // Snapshot before the lock, mirroring seal's capture-first flow: the
      // blocker-cited files are hashed to git blobs now so the correction's
      // actual changed lines can be measured against exactly this content at
      // validation (ADR 0024). If a blocker cites no path the domain will
      // refuse the round; the blobs written here are harmless.
      const before = findReview(loadExisting(projectRoot, reviewId), reviewId);
      // The baseline must be the sealed content, not whatever the cited files
      // became after sealing: recapture and refuse when a cited file moved,
      // so a rewrite done before correction start cannot become its own
      // baseline and validate at near-zero actual lines.
      const recaptured = await captureDiff(projectRoot, before.baseRef);
      for (const path of blockerCitedPaths(before)) {
        const frozen = (before.frozenFiles ?? []).find((file) => file.path === path);
        if (frozen === undefined || frozen.deleted === true) continue;
        const live = (recaptured.frozenFiles ?? []).find((file) => file.path === path);
        if (live === undefined || live.sha256 !== frozen.sha256 || live.lineCount !== frozen.lineCount) {
          throw new Error(`correction baseline refused: ${path} changed since the review was sealed`);
        }
      }
      const baseline = await snapshotBlobs(projectRoot, blockerCitedPaths(before));
      return locked(store, projectRoot, () => {
        const state = loadExisting(projectRoot, reviewId);
        const review = findReview(state, reviewId);
        assertRevision(review, expectedRevision);
        const updated = startCorrectionInDomain(review, now(), baseline);
        store.save(projectRoot, replaceReview(state, updated));
        return cloneReview(updated);
      });
    },

    markAddressed(
      projectRoot: string,
      reviewId: string,
      input: { findingIndex: number; by: string; expectedRevision: number },
    ): Review {
      return locked(store, projectRoot, () => {
        const state = loadExisting(projectRoot, reviewId);
        const review = findReview(state, reviewId);
        assertRevision(review, input.expectedRevision);
        const updated = markFindingAddressedInDomain(review, input.findingIndex, {
          by: input.by,
          now: now(),
        });
        store.save(projectRoot, replaceReview(state, updated));
        return cloneReview(updated);
      });
    },

    async validateCorrection(projectRoot: string, reviewId: string, expectedRevision: number): Promise<Review> {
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
      // Measure the actual correction size against the correction-start blob
      // snapshot before entering the lock (ADR 0024); the domain sums the
      // changed cited paths and refuses an over-budget correction before the
      // context-lines guard. Legacy reviews without a baseline pass undefined
      // and keep context-only enforcement.
      const correctionLinesByPath =
        before.correctionBaseline !== undefined
          ? await changedLinesSinceSnapshot(
              projectRoot,
              before.correctionBaseline,
              changedFrozenPaths(before, recaptured.frozenFiles ?? []),
            )
          : undefined;
      return locked(store, projectRoot, () => {
        const state = loadExisting(projectRoot, reviewId);
        const review = findReview(state, reviewId);
        assertRevision(review, expectedRevision);
        assertCorrectable(review);
        const updated = validateCorrectionInDomain(
          review,
          { diffSha256: recaptured.diffSha256, frozenFiles: recaptured.frozenFiles ?? [] },
          now(),
          correctionLinesByPath,
        );
        store.save(projectRoot, replaceReview(state, updated));
        return cloneReview(updated);
      });
    },

    ack(projectRoot: string, reviewId: string, expectedRevision: number, by?: string): Review {
      return locked(store, projectRoot, () => {
        const state = loadExisting(projectRoot, reviewId);
        const review = findReview(state, reviewId);
        assertRevision(review, expectedRevision);
        const updated = acknowledgeReviewInDomain(review, { now: now(), by });
        store.save(projectRoot, replaceReview(state, updated));
        return cloneReview(updated);
      });
    },

    /**
     * Release a stuck review (capturing, verdict_ready or correcting) with a
     * required reason. An acknowledged review — and its approved receipt —
     * can never be released this way; the domain guard refuses it.
     */
    abandon(projectRoot: string, reviewId: string, input: { reason: string; by?: string; expectedRevision: number }): Review {
      return locked(store, projectRoot, () => {
        const state = loadExisting(projectRoot, reviewId);
        const review = findReview(state, reviewId);
        assertRevision(review, input.expectedRevision);
        const updated = abandonReviewInDomain(review, { reason: input.reason, by: input.by, now: now() });
        store.save(projectRoot, replaceReview(state, updated));
        return cloneReview(updated);
      });
    },

    /**
     * Invalidate a pristine review: still capturing, no findings captured and
     * only the started evidence event. The lighter release verb — it destroys
     * nothing admitted, so a reason suffices.
     */
    invalidate(projectRoot: string, reviewId: string, input: { reason: string; by?: string; expectedRevision: number }): Review {
      return locked(store, projectRoot, () => {
        const state = loadExisting(projectRoot, reviewId);
        const review = findReview(state, reviewId);
        assertRevision(review, input.expectedRevision);
        const updated = invalidateReviewInDomain(review, { reason: input.reason, by: input.by, now: now() });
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
