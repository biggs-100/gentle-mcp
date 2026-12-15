import { createHash } from 'node:crypto';

import type { AgentEscalation, RiskAssessment, RiskLens, RiskTier } from './risk.js';

// The lens union is owned by risk.ts (declared once, there); review.ts only
// aliases the type. The runtime list and plan stay here because review.ts is
// executed directly as TypeScript by the src-level tests, and a value import
// of `./risk.js` cannot be resolved by Node's type stripping (only type-only
// imports are erased) - so duplicating the literal at runtime would be the
// alternative to a broken test run.
export type ReviewLens = RiskLens;
export type FindingSeverity = 'blocker' | 'warning' | 'suggestion';
export type ReviewStatus = 'capturing' | 'verdict_ready' | 'correcting' | 'acknowledged' | 'abandoned' | 'invalidated';
export type ReviewVerdict = 'approved' | 'changes_requested';

/**
 * Recovery disposition (ADR 0027), ported from gentle-ai's compact recovery
 * provenance (`RecoveryDisposition` in `internal/reviewtransaction/compact.go`):
 * a superseding review declares why the predecessor is being replaced.
 */
export type RecoveryDisposition = 'scope_changed' | 'invalidated' | 'escalated';

/** The closed disposition set, mirroring the upstream enum. */
export const RECOVERY_DISPOSITIONS: readonly RecoveryDisposition[] = ['scope_changed', 'invalidated', 'escalated'];

/** Mirrors upstream `MaxCompactCorrectionAttempts`: one correction attempt per lineage. */
export const MAX_RECOVERY_CORRECTION_ATTEMPTS = 1;

/**
 * Frozen recovery provenance (ADR 0027), mirroring upstream
 * `CompactRecoveryProvenance`: the predecessor generation, its revision, the
 * declared disposition, reason and actor, plus the correction accounting the
 * predecessor already spent. `RecoveredAt` upstream is not a separate field
 * here: it is the successor started event's `at` timestamp. In this lite model
 * a generation's unique identity is its review id (the shared `lineageId` is
 * the chain id every generation inherits), so `predecessorLineageId` names the
 * predecessor review id and validation refuses it equalling the successor's
 * own review id.
 */
export interface RecoveryProvenance {
  readonly predecessorLineageId: string;
  readonly predecessorRevision: number;
  readonly disposition: RecoveryDisposition;
  readonly reason: string;
  readonly actor: string;
  readonly maintainerAuthorization?: string;
  readonly consumedCorrectionAttempts: number;
  readonly consumedCorrectionLines: number;
  readonly evidenceRefs?: readonly string[];
}

export interface ReviewRisk {
  readonly tier: RiskTier;
  readonly reasons: readonly string[];
  readonly requiredLenses: readonly ReviewLens[];
}

export interface FrozenFile {
  readonly path: string;
  readonly sha256: string;
  readonly size: number;
  readonly lineCount: number;
  readonly deleted?: boolean;
  readonly binary?: boolean;
}

export interface Finding {
  readonly lens: ReviewLens;
  readonly severity: FindingSeverity;
  readonly path?: string;
  readonly line?: number;
  readonly message: string;
  readonly attestedBy?: string;
  readonly artifactDigest?: string;
  readonly addressedAt?: string;
  readonly addressedBy?: string;
  readonly refutedAt?: string;
  readonly refutedBy?: string;
  readonly refutedReason?: string;
  readonly refutedPath?: string;
  readonly refutedLine?: number;
  readonly refutationDigest?: string;
  readonly recordedAt: string;
}

export type ReviewEvidenceKind =
  | 'started'
  | 'finding_captured'
  | 'finding_refuted'
  | 'sealed'
  | 'correction_started'
  | 'finding_addressed'
  | 'correction_validated'
  | 'acknowledged'
  | 'abandoned'
  | 'invalidated';

export interface ReviewEvidenceEvent {
  readonly seq: number;
  readonly kind: ReviewEvidenceKind;
  readonly at: string;
  readonly prevHash: string;
  readonly hash: string;
  readonly findingIndex?: number;
  readonly lens?: ReviewLens;
  readonly severity?: FindingSeverity;
  readonly path?: string;
  readonly line?: number;
  readonly attestedBy?: string;
  readonly message?: string;
  readonly verdict?: ReviewVerdict;
  readonly findingsCount?: number;
  readonly diffSha256?: string;
  readonly ackBy?: string;
  readonly abandonBy?: string;
  readonly abandonReason?: string;
  readonly invalidateBy?: string;
  readonly invalidateReason?: string;
  readonly addressedCount?: number;
  readonly riskTier?: RiskTier;
  readonly selectedLenses?: readonly ReviewLens[];
  readonly lensSelectionReason?: string;
  readonly artifactDigest?: string;
  readonly refutationDigest?: string;
  readonly agentEscalation?: AgentEscalation;
  readonly originalChangedLines?: number;
  readonly correctionBudget?: number;
  readonly correctionBudgetPolicy?: string;
  /** Frozen recovery provenance; present only on the started event (ADR 0027). */
  readonly recovery?: RecoveryProvenance;
  /** Frozen review policy hash; present only on the started event (ADR 0028). */
  readonly policyHash?: string;
  /** Frozen review policy content; present only on the started event (ADR 0028). */
  readonly frozenPolicyContent?: string;
  /** Frozen lineage generation; present only on the started event (ADR 0030). */
  readonly generation?: number;
}

export interface ReviewReceipt {
  readonly id: string;
  readonly verdict: ReviewVerdict;
  readonly acknowledgedAt: string;
  readonly diffSha256: string;
  readonly lineageId: string;
}

export interface Review {
  readonly id: string;
  readonly taskId?: string;
  readonly lineageId?: string;
  readonly supersedes?: string;
  readonly baseRef: string;
  readonly diffSha256: string;
  readonly filesChanged: readonly string[];
  readonly frozenFiles: readonly FrozenFile[];
  readonly findings: readonly Finding[];
  readonly evidence: readonly ReviewEvidenceEvent[];
  readonly status: ReviewStatus;
  readonly verdict?: ReviewVerdict;
  readonly risk?: ReviewRisk;
  readonly selectedLenses?: readonly ReviewLens[];
  readonly lensSelectionReason?: string;
  readonly agentEscalation?: AgentEscalation;
  readonly originalChangedLines?: number;
  readonly correctionBudget?: number;
  readonly correctionBudgetPolicy?: string;
  readonly correctionBaseline?: Readonly<Record<string, string>>;
  readonly correctionActualLines?: number;
  /** Declared recovery provenance when this review superseded another (ADR 0027). */
  readonly recovery?: RecoveryProvenance;
  /** Frozen review policy hash, derived from `frozenPolicyContent` at start (ADR 0028). */
  readonly policyHash?: string;
  /** The exact frozen policy text this review was judged under (ADR 0028). */
  readonly frozenPolicyContent?: string;
  /** Frozen lineage generation: 1 for a root, predecessor generation plus one for a successor (ADR 0030). */
  readonly generation?: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly acknowledgedAt?: string;
  readonly ackBy?: string;
  readonly abandonedAt?: string;
  readonly abandonedBy?: string;
  readonly abandonReason?: string;
  readonly invalidatedAt?: string;
  readonly invalidatedBy?: string;
  readonly invalidateReason?: string;
  readonly receipt?: ReviewReceipt;
}

/**
 * Whether the current diff is already covered by an approved review.
 * `disabled` is present only when the user-owned review mode is off
 * (ADR 0016): coverage then answers `covered: false` with `disabled: true`
 * and the delivery gate reports `disabled/unmanaged` instead of blocking.
 */
export interface ReviewCoverage {
  readonly covered: boolean;
  readonly reviewId?: string;
  readonly receiptId?: string;
  readonly lineageId?: string;
  readonly diffSha256: string;
  readonly disabled?: true;
}

export const REVIEW_LENSES: readonly ReviewLens[] = ['risk', 'readability', 'reliability', 'resilience'];
export const FINDING_SEVERITIES: readonly FindingSeverity[] = ['blocker', 'warning', 'suggestion'];
export const REVIEW_STATUSES: readonly ReviewStatus[] = [
  'capturing',
  'verdict_ready',
  'correcting',
  'acknowledged',
  'abandoned',
  'invalidated',
];
export const REVIEW_VERDICTS: readonly ReviewVerdict[] = ['approved', 'changes_requested'];
export const REVIEW_EVIDENCE_KINDS: readonly ReviewEvidenceKind[] = [
  'started',
  'finding_captured',
  'finding_refuted',
  'sealed',
  'correction_started',
  'finding_addressed',
  'correction_validated',
  'acknowledged',
  'abandoned',
  'invalidated',
];
export const REVIEW_EVIDENCE_GENESIS = '0'.repeat(64);
export const RISK_TIERS: readonly RiskTier[] = ['passive', 'medium', 'high'];

/**
 * Correction context budget, measured in lines of the changed blocker-cited
 * frozen files. An MCP server has no model context to measure, so the lines
 * the targeted validator must read are the unbounded dimension we can measure
 * deterministically. The evidence is never truncated: an over-budget
 * correction is refused, not shortened.
 */
export const MAX_CORRECTION_CONTEXT_LINES = 20_000;

/**
 * A correction that would make the validator read more than the context
 * budget. Deterministic only: it is thrown from a fully assembled manifest,
 * never from a doubt about what the validator would need.
 */
export class CorrectionContextExceededError extends Error {
  readonly lines: number;
  readonly limit: number;
  readonly paths: readonly string[];

  constructor(lines: number, limit: number, paths: readonly string[]) {
    super(
      `correction context exceeds the budget: ${lines} lines across ${paths.length} changed file(s) ` +
        `(limit ${limit}) - the evidence is never truncated, so retrying cannot succeed: ` +
        `abandon this review (review_abandon) and review the change as smaller candidates`,
    );
    this.name = 'CorrectionContextExceededError';
    this.lines = lines;
    this.limit = limit;
    this.paths = paths;
  }
}

/**
 * Correction budget (ADR 0024), duplicated from risk.ts `correctionBudgetFor`
 * (see the note on the lens union above): half the original changed lines
 * rounded up, capped at 200, never below two for a positive candidate. The
 * policy name `floor_two` is frozen with the budget at start; re-derivation
 * refuses any other policy.
 */
const CORRECTION_BUDGET_POLICY = 'floor_two';

/**
 * The frozen review policy (ADR 0028), duplicated from risk.ts
 * `reviewPolicyContent`/`reviewPolicyHash` (see the note on the lens union
 * above): the canonical rules JSON and its sha256, frozen into every new
 * review at start so a receipt proves the rules it was judged under even
 * after the defaults later change. A domain test pins this copy to the
 * risk.ts derivation. `correctionContextLines` reads the local
 * `MAX_CORRECTION_CONTEXT_LINES` constant, which a risk.ts test pins that
 * copy's literal to.
 */
const FROZEN_POLICY_CONTENT_MAX_CHARS = 65_536;
const POLICY_HASH_RE = /^[0-9a-f]{64}$/;

function defaultReviewPolicyContent(): string {
  return JSON.stringify({
    version: 1,
    tiers: ['passive', 'medium', 'high'],
    lensPlans: {
      passive: requiredLensesForTier('passive'),
      medium: requiredLensesForTier('medium'),
      high: requiredLensesForTier('high'),
    },
    focusDefault: 'reliability',
    agentEscalationItems: [1, 2, 3, 4, 5, 6],
    correctionBudgetPolicy: CORRECTION_BUDGET_POLICY,
    maxCorrectionChangedLines: 200,
    correctionContextLines: MAX_CORRECTION_CONTEXT_LINES,
  });
}

function policyContentHash(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

function correctionBudgetFor(originalChangedLines: number): number {
  const legacy = Math.min(200, Math.ceil(originalChangedLines / 2));
  return originalChangedLines > 0 && legacy < 2 ? 2 : legacy;
}

/**
 * A correction whose actual changed lines (measured between the
 * correction-start blob snapshot and the validated files) exceed the budget
 * frozen at start. Refused, never truncated: the change must be reviewed as
 * smaller candidates instead.
 */
export class CorrectionBudgetExceededError extends Error {
  readonly actualLines: number;
  readonly budget: number;
  readonly paths: readonly string[];

  constructor(actualLines: number, budget: number, paths: readonly string[]) {
    super(
      `correction exceeds its budget: ${actualLines} changed line(s) across ${paths.length} file(s) (budget ${budget}) - ` +
        `abandon this review (review_abandon) and review the change as smaller candidates`,
    );
    this.name = 'CorrectionBudgetExceededError';
    this.actualLines = actualLines;
    this.budget = budget;
    this.paths = paths;
  }
}

export type ArtifactRole = 'capture' | 'refute';

export type ArtifactAdmissionCode = 'binding_mismatch' | 'out_of_scope' | 'incomplete';

/**
 * A typed artifact-admission refusal (ADR 0022), mirroring gentle-ai's
 * admission decisions: `binding_mismatch` (the payload does not bind to this
 * review's frozen subject, or the refuter is the capturing identity),
 * `out_of_scope` (the citation or lens is outside the frozen candidate/plan)
 * and `incomplete` (the finding shape itself is invalid). A refusal stores
 * nothing: admission is checked before any state is applied.
 */
export class ArtifactAdmissionError extends Error {
  readonly code: ArtifactAdmissionCode;

  constructor(code: ArtifactAdmissionCode, message: string) {
    super(message);
    this.name = 'ArtifactAdmissionError';
    this.code = code;
  }
}

/**
 * The frozen artifact subject for one lens and role: sha256 over the
 * canonical payload binding the review id, the diff fingerprint, the frozen
 * manifest (the existing canonical manifest string) in frozen order, the
 * lens and the role. Deterministic for a given review+lens+role, and a
 * different review id or diff yields a different subject.
 */
export function artifactSubjectFor(review: Review, lens: ReviewLens, role: ArtifactRole): string {
  const payload: Record<string, unknown> = {
    reviewId: review.id,
    diffSha256: review.diffSha256,
    manifest: canonicalFrozenManifest(review.frozenFiles ?? []),
    lens,
    role,
  };
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

/**
 * The capture artifact digest: sha256 over the canonical payload binding the
 * finding to its lens's capture subject, with undefined fields omitted in
 * fixed order. The message is the validated/trimmed one as stored.
 */
export function captureArtifactDigest(review: Review, finding: Finding): string {
  const payload: Record<string, unknown> = {
    subject: artifactSubjectFor(review, finding.lens, 'capture'),
    lens: finding.lens,
    severity: finding.severity,
    ...(finding.path !== undefined ? { path: finding.path } : {}),
    ...(finding.line !== undefined ? { line: finding.line } : {}),
    message: typeof finding.message === 'string' ? finding.message.trim() : finding.message,
    ...(finding.attestedBy !== undefined ? { attestedBy: finding.attestedBy } : {}),
  };
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

/**
 * The refutation artifact digest: sha256 over the canonical payload binding
 * the refutation to the finding's lens refute subject, with by/reason
 * trimmed as stored and undefined fields omitted.
 */
export function refutationArtifactDigest(
  review: Review,
  findingIndex: number,
  input: { by: string; reason: string; path?: string; line?: number },
): string {
  const finding = review.findings[findingIndex];
  const payload: Record<string, unknown> = {
    subject: artifactSubjectFor(review, finding.lens, 'refute'),
    findingIndex,
    by: typeof input.by === 'string' ? input.by.trim() : input.by,
    reason: typeof input.reason === 'string' ? input.reason.trim() : input.reason,
    ...(input.path !== undefined ? { path: input.path } : {}),
    ...(input.line !== undefined ? { line: input.line } : {}),
  };
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

/** The default lens plan a tier carries: none, the default focus lens, or all four in canonical order. */
export function requiredLensesForTier(tier: RiskTier): ReviewLens[] {
  if (tier === 'passive') return [];
  if (tier === 'medium') return ['reliability'];
  return [...REVIEW_LENSES];
}

/** Duplicated from risk.ts (see the note on the lens union above); a domain test pins the two copies together. */
export const LENS_SELECTION_REASON_MAX = 500;

/** Duplicated from risk.ts (see the note above): the escalation reason bound in UTF-8 bytes. */
export const AGENT_ESCALATION_REASON_MAX_BYTES = 500;

/**
 * The narrow escalation rule, duplicated from risk.ts `validateAgentEscalation`
 * (see the note above): an integer item from 1 to 6 and a trimmed non-empty
 * reason of at most 500 UTF-8 bytes. Returns the trimmed frozen copy.
 */
function normalizeAgentEscalation(value: AgentEscalation, fail: (reason: string) => Error): AgentEscalation {
  if (!isRecord(value)) throw fail('agentEscalation must be an object');
  const reason = typeof value.reason === 'string' ? value.reason.trim() : '';
  if (
    typeof value.item !== 'number' ||
    !Number.isInteger(value.item) ||
    value.item < 1 ||
    value.item > 6 ||
    reason.length === 0 ||
    new TextEncoder().encode(reason).length > AGENT_ESCALATION_REASON_MAX_BYTES
  ) {
    throw fail('agentEscalation requires an item from 1 to 6 and a non-empty bounded reason');
  }
  return { item: value.item, reason };
}

const SHA256_RE = /^[0-9a-f]{64}$/i;

type EvidenceDraft = Omit<ReviewEvidenceEvent, 'seq' | 'prevHash' | 'hash'>;

/** The recovery byte bound: reason and maintainer authorization are at most 500 UTF-8 bytes. */
const RECOVERY_TEXT_MAX_BYTES = 500;
/** The recovery actor bound: at most 200 characters, like every other attested identity here. */
const RECOVERY_ACTOR_MAX_CHARS = 200;

/**
 * Deep copy of recovery provenance in fixed key order. The fixed order is what
 * the evidence hash commits to, so a stored copy and its started-event copy
 * hash identically regardless of the caller's key order.
 */
function cloneRecovery(recovery: RecoveryProvenance): RecoveryProvenance {
  return {
    predecessorLineageId: recovery.predecessorLineageId,
    predecessorRevision: recovery.predecessorRevision,
    disposition: recovery.disposition,
    reason: recovery.reason,
    actor: recovery.actor,
    ...(recovery.maintainerAuthorization !== undefined
      ? { maintainerAuthorization: recovery.maintainerAuthorization }
      : {}),
    consumedCorrectionAttempts: recovery.consumedCorrectionAttempts,
    consumedCorrectionLines: recovery.consumedCorrectionLines,
    ...(recovery.evidenceRefs !== undefined ? { evidenceRefs: [...recovery.evidenceRefs] } : {}),
  };
}

/**
 * Validate and normalize recovery provenance, mirroring upstream
 * `compact.go` validation (ADR 0027): the predecessor lineage differs from the
 * successor's own lineage, its revision is a non-negative integer, reason and
 * actor are non-blank and bounded, escalated requires maintainer authorization,
 * evidence refs are escalated-only, consumed attempts are 0..1 and consumed
 * lines 0..successorBudget, zero attempts spend zero lines, and only
 * scope_changed may preserve a consumed attempt. `ownLineageId`/`successorBudget`
 * may be null when only the shape is being parsed (evidence events are parsed
 * before the review's budget is known); the stored review is always fully
 * validated by its callers against both.
 */
function normalizeRecoveryProvenance(
  value: unknown,
  ownLineageId: string | null,
  successorBudget: number | null,
  fail: (reason: string) => Error,
): RecoveryProvenance {
  if (!isRecord(value)) throw fail('recovery must be an object');
  if (
    typeof value.predecessorLineageId !== 'string' ||
    value.predecessorLineageId.trim().length === 0 ||
    (ownLineageId !== null && value.predecessorLineageId === ownLineageId)
  ) {
    throw fail('recovery.predecessorLineageId must be non-blank and differ from the successor lineage');
  }
  if (
    typeof value.predecessorRevision !== 'number' ||
    !Number.isInteger(value.predecessorRevision) ||
    value.predecessorRevision < 0
  ) {
    throw fail('recovery.predecessorRevision must be a non-negative integer');
  }
  if (
    typeof value.disposition !== 'string' ||
    !RECOVERY_DISPOSITIONS.includes(value.disposition as RecoveryDisposition)
  ) {
    throw fail('recovery.disposition is invalid');
  }
  const disposition = value.disposition as RecoveryDisposition;
  const reason = typeof value.reason === 'string' ? value.reason.trim() : '';
  if (reason.length === 0 || new TextEncoder().encode(reason).length > RECOVERY_TEXT_MAX_BYTES) {
    throw fail('recovery.reason must be non-blank and at most 500 UTF-8 bytes');
  }
  const actor = typeof value.actor === 'string' ? value.actor.trim() : '';
  if (actor.length === 0 || actor.length > RECOVERY_ACTOR_MAX_CHARS) {
    throw fail('recovery.actor must be non-blank and at most 200 characters');
  }
  let maintainerAuthorization: string | undefined;
  if (value.maintainerAuthorization !== undefined) {
    const trimmed = typeof value.maintainerAuthorization === 'string' ? value.maintainerAuthorization.trim() : '';
    if (
      disposition !== 'escalated' ||
      trimmed.length === 0 ||
      new TextEncoder().encode(trimmed).length > RECOVERY_TEXT_MAX_BYTES
    ) {
      throw fail('recovery.maintainerAuthorization is only valid on an escalated recovery and must be non-blank and at most 500 UTF-8 bytes');
    }
    maintainerAuthorization = trimmed;
  }
  if (disposition === 'escalated' && maintainerAuthorization === undefined) {
    throw fail('recovery.maintainerAuthorization is required for an escalated recovery');
  }
  let evidenceRefs: string[] | undefined;
  if (value.evidenceRefs !== undefined) {
    if (
      disposition !== 'escalated' ||
      !Array.isArray(value.evidenceRefs) ||
      value.evidenceRefs.length === 0 ||
      value.evidenceRefs.some((ref) => typeof ref !== 'string' || !SHA256_RE.test(ref))
    ) {
      throw fail('recovery.evidenceRefs are only valid on an escalated recovery and must be non-empty 64-character hex digests');
    }
    evidenceRefs = [...(value.evidenceRefs as string[])];
  }
  if (
    typeof value.consumedCorrectionAttempts !== 'number' ||
    !Number.isInteger(value.consumedCorrectionAttempts) ||
    value.consumedCorrectionAttempts < 0 ||
    value.consumedCorrectionAttempts > MAX_RECOVERY_CORRECTION_ATTEMPTS
  ) {
    throw fail('recovery.consumedCorrectionAttempts must be an integer from 0 to 1');
  }
  const consumedCorrectionAttempts = value.consumedCorrectionAttempts;
  if (
    typeof value.consumedCorrectionLines !== 'number' ||
    !Number.isInteger(value.consumedCorrectionLines) ||
    value.consumedCorrectionLines < 0 ||
    (successorBudget !== null && value.consumedCorrectionLines > successorBudget)
  ) {
    throw fail('recovery.consumedCorrectionLines must be a non-negative integer within the successor correction budget');
  }
  const consumedCorrectionLines = value.consumedCorrectionLines;
  if (consumedCorrectionAttempts === 0 && consumedCorrectionLines !== 0) {
    throw fail('recovery.consumedCorrectionLines must be 0 when no correction attempt was consumed');
  }
  if (consumedCorrectionAttempts > 0 && disposition !== 'scope_changed') {
    throw fail('recovery.consumedCorrectionAttempts may only be preserved by a scope_changed recovery');
  }
  return {
    predecessorLineageId: value.predecessorLineageId,
    predecessorRevision: value.predecessorRevision,
    disposition,
    reason,
    actor,
    ...(maintainerAuthorization !== undefined ? { maintainerAuthorization } : {}),
    consumedCorrectionAttempts,
    consumedCorrectionLines,
    ...(evidenceRefs !== undefined ? { evidenceRefs } : {}),
  };
}

/**
 * Validate frozen recovery provenance against the successor's own lineage and
 * correction budget (ADR 0027), mirroring upstream `compact.go` §844-870.
 * Throws a plain error naming the offending field.
 */
export function validateRecoveryProvenance(
  recovery: RecoveryProvenance,
  ownLineageId: string,
  successorBudget: number,
): void {
  normalizeRecoveryProvenance(recovery, ownLineageId, successorBudget, (reason) => new Error(reason));
}

/**
 * Every field name the canonical evidence payload commits to, in commitment
 * order (ADR 0029). Adding a canonical field requires adding its name here
 * and mirroring it in status.ts; tests/domain/verifier-parity.test.ts
 * enforces both.
 */
export const EVIDENCE_CANONICAL_FIELDS = [
  'seq',
  'kind',
  'at',
  'prevHash',
  'findingIndex',
  'lens',
  'severity',
  'path',
  'line',
  'attestedBy',
  'message',
  'verdict',
  'findingsCount',
  'diffSha256',
  'ackBy',
  'abandonBy',
  'abandonReason',
  'invalidateBy',
  'invalidateReason',
  'addressedCount',
  'riskTier',
  'selectedLenses',
  'lensSelectionReason',
  'artifactDigest',
  'refutationDigest',
  'agentEscalation',
  'originalChangedLines',
  'correctionBudget',
  'correctionBudgetPolicy',
  'recovery',
  'policyHash',
  'frozenPolicyContent',
  'generation',
] as const;

function canonicalEvidenceHash(event: Omit<ReviewEvidenceEvent, 'hash'>): string {
  const payload: Record<string, unknown> = {
    seq: event.seq,
    kind: event.kind,
    at: event.at,
    prevHash: event.prevHash,
  };
  if (event.findingIndex !== undefined) payload.findingIndex = event.findingIndex;
  if (event.lens !== undefined) payload.lens = event.lens;
  if (event.severity !== undefined) payload.severity = event.severity;
  if (event.path !== undefined) payload.path = event.path;
  if (event.line !== undefined) payload.line = event.line;
  if (event.attestedBy !== undefined) payload.attestedBy = event.attestedBy;
  if (event.message !== undefined) payload.message = event.message;
  if (event.verdict !== undefined) payload.verdict = event.verdict;
  if (event.findingsCount !== undefined) payload.findingsCount = event.findingsCount;
  if (event.diffSha256 !== undefined) payload.diffSha256 = event.diffSha256;
  if (event.ackBy !== undefined) payload.ackBy = event.ackBy;
  if (event.abandonBy !== undefined) payload.abandonBy = event.abandonBy;
  if (event.abandonReason !== undefined) payload.abandonReason = event.abandonReason;
  if (event.invalidateBy !== undefined) payload.invalidateBy = event.invalidateBy;
  if (event.invalidateReason !== undefined) payload.invalidateReason = event.invalidateReason;
  if (event.addressedCount !== undefined) payload.addressedCount = event.addressedCount;
  if (event.riskTier !== undefined) payload.riskTier = event.riskTier;
  if (event.selectedLenses !== undefined) payload.selectedLenses = [...event.selectedLenses];
  if (event.lensSelectionReason !== undefined) payload.lensSelectionReason = event.lensSelectionReason;
  if (event.artifactDigest !== undefined) payload.artifactDigest = event.artifactDigest;
  if (event.refutationDigest !== undefined) payload.refutationDigest = event.refutationDigest;
  if (event.agentEscalation !== undefined) {
    payload.agentEscalation = { item: event.agentEscalation.item, reason: event.agentEscalation.reason };
  }
  if (event.originalChangedLines !== undefined) payload.originalChangedLines = event.originalChangedLines;
  if (event.correctionBudget !== undefined) payload.correctionBudget = event.correctionBudget;
  if (event.correctionBudgetPolicy !== undefined) payload.correctionBudgetPolicy = event.correctionBudgetPolicy;
  // Recovery is committed last, present-only, in fixed key order (ADR 0027).
  if (event.recovery !== undefined) payload.recovery = cloneRecovery(event.recovery);
  // The frozen policy binding is committed after recovery, present-only
  // (ADR 0028), so historical event hashes are unchanged when it is absent.
  if (event.policyHash !== undefined) payload.policyHash = event.policyHash;
  if (event.frozenPolicyContent !== undefined) payload.frozenPolicyContent = event.frozenPolicyContent;
  // The lineage generation is committed last, present-only (ADR 0030), so
  // historical event hashes are unchanged when it is absent.
  if (event.generation !== undefined) payload.generation = event.generation;
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

/**
 * The canonical evidence hash over the named payload fields, ignoring the
 * stored `.hash`. The internal builder (`makeEvidenceEvent`) only ever reads
 * those named fields, so this agrees with every legitimately built event.
 */
export function hashEvidenceEvent(event: ReviewEvidenceEvent): string {
  return canonicalEvidenceHash(event);
}

function makeEvidenceEvent(seq: number, prevHash: string, draft: EvidenceDraft): ReviewEvidenceEvent {
  const withoutHash: Omit<ReviewEvidenceEvent, 'hash'> = {
    seq,
    kind: draft.kind,
    at: draft.at,
    prevHash,
    ...(draft.findingIndex !== undefined ? { findingIndex: draft.findingIndex } : {}),
    ...(draft.lens !== undefined ? { lens: draft.lens } : {}),
    ...(draft.severity !== undefined ? { severity: draft.severity } : {}),
    ...(draft.path !== undefined ? { path: draft.path } : {}),
    ...(draft.line !== undefined ? { line: draft.line } : {}),
    ...(draft.attestedBy !== undefined ? { attestedBy: draft.attestedBy } : {}),
    ...(draft.message !== undefined ? { message: draft.message } : {}),
    ...(draft.verdict !== undefined ? { verdict: draft.verdict } : {}),
    ...(draft.findingsCount !== undefined ? { findingsCount: draft.findingsCount } : {}),
    ...(draft.diffSha256 !== undefined ? { diffSha256: draft.diffSha256 } : {}),
    ...(draft.ackBy !== undefined ? { ackBy: draft.ackBy } : {}),
    ...(draft.abandonBy !== undefined ? { abandonBy: draft.abandonBy } : {}),
    ...(draft.abandonReason !== undefined ? { abandonReason: draft.abandonReason } : {}),
    ...(draft.invalidateBy !== undefined ? { invalidateBy: draft.invalidateBy } : {}),
    ...(draft.invalidateReason !== undefined ? { invalidateReason: draft.invalidateReason } : {}),
    ...(draft.addressedCount !== undefined ? { addressedCount: draft.addressedCount } : {}),
    ...(draft.riskTier !== undefined ? { riskTier: draft.riskTier } : {}),
    ...(draft.selectedLenses !== undefined ? { selectedLenses: [...draft.selectedLenses] } : {}),
    ...(draft.lensSelectionReason !== undefined ? { lensSelectionReason: draft.lensSelectionReason } : {}),
    ...(draft.artifactDigest !== undefined ? { artifactDigest: draft.artifactDigest } : {}),
    ...(draft.refutationDigest !== undefined ? { refutationDigest: draft.refutationDigest } : {}),
    ...(draft.agentEscalation !== undefined
      ? { agentEscalation: { item: draft.agentEscalation.item, reason: draft.agentEscalation.reason } }
      : {}),
    ...(draft.originalChangedLines !== undefined ? { originalChangedLines: draft.originalChangedLines } : {}),
    ...(draft.correctionBudget !== undefined ? { correctionBudget: draft.correctionBudget } : {}),
    ...(draft.correctionBudgetPolicy !== undefined ? { correctionBudgetPolicy: draft.correctionBudgetPolicy } : {}),
    ...(draft.recovery !== undefined ? { recovery: cloneRecovery(draft.recovery) } : {}),
    ...(draft.policyHash !== undefined ? { policyHash: draft.policyHash } : {}),
    ...(draft.frozenPolicyContent !== undefined ? { frozenPolicyContent: draft.frozenPolicyContent } : {}),
    ...(draft.generation !== undefined ? { generation: draft.generation } : {}),
  };
  return { ...withoutHash, hash: canonicalEvidenceHash(withoutHash) };
}

function appendEvidenceEvent(
  evidence: readonly ReviewEvidenceEvent[],
  draft: EvidenceDraft,
): ReviewEvidenceEvent {
  const seq = evidence.length;
  const prevHash = seq === 0 ? REVIEW_EVIDENCE_GENESIS : evidence[seq - 1].hash;
  return makeEvidenceEvent(seq, prevHash, draft);
}

/**
 * Verify the hash-linked evidence chain. A missing or empty chain verifies
 * trivially only for a genuine legacy review: one that predates evidence
 * (no chain) AND predates risk (no stored risk). Legacy chains predate both.
 * A `correcting` review never predates evidence (`startCorrection` seeds the
 * chain), and a risk-carrying review never predates it either (`createReview`
 * seeds the started event with the tier), so an empty chain beside either is
 * broken, not legacy. Transitions rebuild a legacy chain deterministically
 * before appending.
 */
export function verifyReviewEvidence(review: Review): boolean {
  const evidence = review.evidence ?? [];
  if (!Array.isArray(evidence) || evidence.length === 0) {
    // A released review always carries its terminal event (`abandonReview` and
    // `invalidateReview` rebuild a legacy chain before appending), so an empty
    // chain beside a released status is broken, never legacy.
    return (
      review.status !== 'correcting' &&
      review.status !== 'abandoned' &&
      review.status !== 'invalidated' &&
      review.risk === undefined &&
      review.selectedLenses === undefined &&
      review.lensSelectionReason === undefined &&
      review.agentEscalation === undefined &&
      review.originalChangedLines === undefined &&
      review.correctionBudget === undefined &&
      review.correctionBudgetPolicy === undefined &&
      review.recovery === undefined &&
      review.policyHash === undefined &&
      review.frozenPolicyContent === undefined &&
      review.generation === undefined
    );
  }
  for (let index = 0; index < evidence.length; index += 1) {
    const event = evidence[index];
    if (event.seq !== index) return false;
    const expectedPrevHash = index === 0 ? REVIEW_EVIDENCE_GENESIS : evidence[index - 1].hash;
    if (event.prevHash !== expectedPrevHash) return false;
    if (event.hash !== canonicalEvidenceHash(event)) return false;
  }
  // The chain must also agree with the plain stored fields: a hand edit to
  // findings, verdict, diff or ack fields leaves the hashes above intact,
  // so without these cross-checks it would pass the next transition.
  if (evidence[0].kind !== 'started') return false;
  const startedEvent = evidence[0];
  if (startedEvent.at !== review.createdAt) return false;
  // The tier is part of the evidence chain: a stored risk downgraded after the
  // fact no longer matches the started event, and a stored risk without its
  // event is a broken chain, not a legacy review.
  if (startedEvent.riskTier !== undefined) {
    if (review.risk === undefined || review.risk.tier !== startedEvent.riskTier) return false;
  }
  if (review.risk !== undefined && startedEvent.riskTier !== review.risk.tier) return false;
  // The frozen lens selection is part of the evidence chain too: the stored
  // plan and reason must agree with the started event in both directions, so
  // a hand edit after start breaks verification instead of widening the plan.
  if (startedEvent.selectedLenses !== undefined || review.selectedLenses !== undefined) {
    if (startedEvent.selectedLenses === undefined || review.selectedLenses === undefined) return false;
    if (startedEvent.selectedLenses.length !== review.selectedLenses.length) return false;
    if (
      startedEvent.selectedLenses.some((lens: ReviewLens, index: number) => lens !== review.selectedLenses![index])
    ) {
      return false;
    }
  }
  if (
    (startedEvent.lensSelectionReason !== undefined || review.lensSelectionReason !== undefined) &&
    startedEvent.lensSelectionReason !== review.lensSelectionReason
  ) {
    return false;
  }
  // The frozen agent escalation agrees with the started event in both
  // directions, and an escalation only ever sits beside the high tier it
  // raised: a hand edit to the stored item or reason, or a downgraded tier,
  // breaks verification.
  if (startedEvent.agentEscalation !== undefined || review.agentEscalation !== undefined) {
    if (startedEvent.agentEscalation === undefined || review.agentEscalation === undefined) return false;
    if (
      startedEvent.agentEscalation.item !== review.agentEscalation.item ||
      startedEvent.agentEscalation.reason !== review.agentEscalation.reason
    ) {
      return false;
    }
    if (review.risk?.tier !== 'high') return false;
  }
  // The frozen correction budget (ADR 0024) agrees with the started event in
  // both directions, and the stored triple must re-derive: a budget without
  // its original line count, an unknown policy, or a hand-raised budget
  // breaks verification instead of widening the correction.
  if (
    (startedEvent.originalChangedLines !== undefined || review.originalChangedLines !== undefined) &&
    startedEvent.originalChangedLines !== review.originalChangedLines
  ) {
    return false;
  }
  if (
    (startedEvent.correctionBudget !== undefined || review.correctionBudget !== undefined) &&
    startedEvent.correctionBudget !== review.correctionBudget
  ) {
    return false;
  }
  if (
    (startedEvent.correctionBudgetPolicy !== undefined || review.correctionBudgetPolicy !== undefined) &&
    startedEvent.correctionBudgetPolicy !== review.correctionBudgetPolicy
  ) {
    return false;
  }
  if (review.correctionBudgetPolicy !== undefined && review.correctionBudgetPolicy !== CORRECTION_BUDGET_POLICY) {
    return false;
  }
  if (review.correctionBudget !== undefined) {
    if (review.originalChangedLines === undefined) return false;
    if (review.correctionBudgetPolicy !== CORRECTION_BUDGET_POLICY) return false;
    if (review.correctionBudget !== correctionBudgetFor(review.originalChangedLines)) return false;
  }
  // The frozen recovery provenance (ADR 0027) agrees with the started event in
  // both directions, lives only there, and re-validates against the stored
  // lineage and budget: a hand edit to the stored disposition, reason or
  // consumed accounting breaks verification instead of rewriting the recovery.
  if (evidence.slice(1).some((event) => event.recovery !== undefined)) return false;
  if (startedEvent.recovery !== undefined || review.recovery !== undefined) {
    if (startedEvent.recovery === undefined || review.recovery === undefined) return false;
    if (JSON.stringify(cloneRecovery(startedEvent.recovery)) !== JSON.stringify(cloneRecovery(review.recovery))) {
      return false;
    }
    if (review.correctionBudget === undefined) return false;
    try {
      validateRecoveryProvenance(review.recovery, review.id, review.correctionBudget);
    } catch {
      return false;
    }
  }
  // The frozen policy binding (ADR 0028) agrees with the started event in
  // both directions, lives only there, and re-derives: when the frozen
  // content is present its sha256 must equal the policy hash, and content
  // without a hash fails verification. A hash-only historical review
  // verifies on agreement alone (mirroring gentle-ai readable historical
  // authority); only targeted validation fails closed without the content.
  if (
    evidence
      .slice(1)
      .some((event) => event.policyHash !== undefined || event.frozenPolicyContent !== undefined)
  ) {
    return false;
  }
  if (
    (startedEvent.policyHash !== undefined || review.policyHash !== undefined) &&
    startedEvent.policyHash !== review.policyHash
  ) {
    return false;
  }
  if (
    (startedEvent.frozenPolicyContent !== undefined || review.frozenPolicyContent !== undefined) &&
    startedEvent.frozenPolicyContent !== review.frozenPolicyContent
  ) {
    return false;
  }
  if (review.frozenPolicyContent !== undefined) {
    if (review.policyHash === undefined) return false;
    if (policyContentHash(review.frozenPolicyContent) !== review.policyHash) return false;
  }
  // The frozen lineage generation (ADR 0030) agrees with the started event in
  // both directions, like the selected lens plan: a hand edit to the stored
  // generation, or a generation without its started-event copy, breaks
  // verification instead of rewriting where this review sits in its lineage.
  if (
    (startedEvent.generation !== undefined || review.generation !== undefined) &&
    startedEvent.generation !== review.generation
  ) {
    return false;
  }

  let cursor = 1;
  const findingEvents: ReviewEvidenceEvent[] = [];
  const refutedEvents: ReviewEvidenceEvent[] = [];
  while (
    cursor < evidence.length &&
    (evidence[cursor].kind === 'finding_captured' || evidence[cursor].kind === 'finding_refuted')
  ) {
    if (evidence[cursor].kind === 'finding_captured') findingEvents.push(evidence[cursor]);
    else refutedEvents.push(evidence[cursor]);
    cursor += 1;
  }
  let sealedEvent: ReviewEvidenceEvent | undefined;
  if (cursor < evidence.length && evidence[cursor].kind === 'sealed') {
    sealedEvent = evidence[cursor];
    cursor += 1;
  }
  let correctionStartedEvent: ReviewEvidenceEvent | undefined;
  if (cursor < evidence.length && evidence[cursor].kind === 'correction_started') {
    correctionStartedEvent = evidence[cursor];
    cursor += 1;
  }
  const addressedEvents: ReviewEvidenceEvent[] = [];
  while (cursor < evidence.length && evidence[cursor].kind === 'finding_addressed') {
    addressedEvents.push(evidence[cursor]);
    cursor += 1;
  }
  let correctionValidatedEvent: ReviewEvidenceEvent | undefined;
  if (cursor < evidence.length && evidence[cursor].kind === 'correction_validated') {
    correctionValidatedEvent = evidence[cursor];
    cursor += 1;
  }
  let acknowledgedEvent: ReviewEvidenceEvent | undefined;
  if (cursor < evidence.length && evidence[cursor].kind === 'acknowledged') {
    acknowledgedEvent = evidence[cursor];
    cursor += 1;
  }
  let abandonedEvent: ReviewEvidenceEvent | undefined;
  if (cursor < evidence.length && evidence[cursor].kind === 'abandoned') {
    abandonedEvent = evidence[cursor];
    cursor += 1;
  }
  let invalidatedEvent: ReviewEvidenceEvent | undefined;
  if (cursor < evidence.length && evidence[cursor].kind === 'invalidated') {
    invalidatedEvent = evidence[cursor];
    cursor += 1;
  }
  if (cursor !== evidence.length) return false;

  const findings = review.findings ?? [];
  if (!Array.isArray(findings) || findingEvents.length !== findings.length) return false;
  const recomputeArtifactBinding = !correctionValidatedEvent && (review.frozenFiles ?? []).length > 0;
  for (let index = 0; index < findingEvents.length; index += 1) {
    const event = findingEvents[index];
    const finding = findings[index];
    if (event.findingIndex !== index) return false;
    if (event.lens !== finding.lens) return false;
    if (event.severity !== finding.severity) return false;
    if (event.path !== finding.path) return false;
    if (event.line !== finding.line) return false;
    if (event.attestedBy !== finding.attestedBy) return false;
    if (event.message !== finding.message) return false;
    if (event.at !== finding.recordedAt) return false;
    // Artifact binding (ADR 0022): the digest is present on the finding and
    // its capturing event together, or on neither (uniform absence is a
    // legacy chain and replays). When present it must recompute from the
    // frozen subject. After a validated correction the subject itself has
    // moved to the corrected diff/manifest by design, and a manifest-less
    // legacy review (empty frozenFiles, where the diff hash alone governs)
    // has no manifest to recompute from, so in those cases the binding is
    // checked against the chain-committed event digest instead of a subject
    // that no longer exists in the stored review.
    if ((finding.artifactDigest === undefined) !== (event.artifactDigest === undefined)) return false;
    if (finding.artifactDigest !== undefined) {
      if (finding.artifactDigest !== event.artifactDigest) return false;
      if (recomputeArtifactBinding) {
        const { artifactDigest: _findingDigest, refutationDigest: _findingRefutationDigest, ...withoutDigests } = finding;
        if (finding.artifactDigest !== captureArtifactDigest(review, withoutDigests)) return false;
      }
    }
  }

  if (findings.some((finding) => finding.refutedBy !== undefined && finding.addressedBy !== undefined)) return false;
  const refutedIndexes = new Set<number>();
  findings.forEach((finding, index) => {
    if (finding.refutedBy !== undefined) refutedIndexes.add(index);
  });
  if (refutedEvents.length !== refutedIndexes.size) return false;
  const seenRefuted = new Set<number>();
  for (const event of refutedEvents) {
    const findingIndex = event.findingIndex;
    if (findingIndex === undefined || !refutedIndexes.has(findingIndex) || seenRefuted.has(findingIndex)) return false;
    seenRefuted.add(findingIndex);
    const finding = findings[findingIndex];
    if (event.attestedBy !== finding.refutedBy) return false;
    if (event.message !== finding.refutedReason) return false;
    if (event.path !== finding.refutedPath) return false;
    if (event.line !== finding.refutedLine) return false;
    if (event.at !== finding.refutedAt) return false;
  }
  // Refutation binding mirrors capture binding above: present on the finding
  // and its refuted event together or on neither (legacy), and recomputed
  // from the frozen refute subject unless a validated correction moved it.
  for (let index = 0; index < findings.length; index += 1) {
    const finding = findings[index];
    const refutedEvent = refutedEvents.find((candidate) => candidate.findingIndex === index);
    if ((finding.refutationDigest === undefined) !== (refutedEvent?.refutationDigest === undefined)) return false;
    if (finding.refutationDigest !== undefined) {
      if (finding.refutationDigest !== refutedEvent?.refutationDigest) return false;
      if (recomputeArtifactBinding) {
        if (finding.refutedBy === undefined || finding.refutedReason === undefined) return false;
        const expected = refutationArtifactDigest(review, index, {
          by: finding.refutedBy,
          reason: finding.refutedReason,
          ...(finding.refutedPath !== undefined ? { path: finding.refutedPath } : {}),
          ...(finding.refutedLine !== undefined ? { line: finding.refutedLine } : {}),
        });
        if (finding.refutationDigest !== expected) return false;
      }
    }
  }

  // `started` and `sealed` commit to the review as it was sealed, before any
  // correction: the sealed event is checked against the pre-correction
  // fingerprint, and against changes_requested once a round has started.
  const originalDiffSha = sealedEvent ? sealedEvent.diffSha256 : review.diffSha256;
  if (startedEvent.diffSha256 !== originalDiffSha) return false;

  if (sealedEvent) {
    const sealedVerdict = correctionStartedEvent ? 'changes_requested' : review.verdict;
    if (sealedEvent.verdict !== sealedVerdict) return false;
    if (sealedEvent.findingsCount !== findings.length) return false;
    const sealedDiffSha = correctionValidatedEvent ? startedEvent.diffSha256 : review.diffSha256;
    if (sealedEvent.diffSha256 !== sealedDiffSha) return false;
  }
  if ((review.status === 'verdict_ready' || review.status === 'acknowledged') && !sealedEvent) return false;

  if (correctionStartedEvent) {
    if (!sealedEvent) return false;
    if (correctionStartedEvent.verdict !== 'changes_requested') return false;
    if (correctionStartedEvent.findingsCount !== findings.length) return false;
  }
  if (correctionValidatedEvent && !correctionStartedEvent) return false;
  if (addressedEvents.length > 0 && !correctionStartedEvent) return false;

  const addressedIndexes = new Set<number>();
  findings.forEach((finding, index) => {
    if (finding.addressedBy !== undefined) addressedIndexes.add(index);
  });
  if (addressedEvents.length !== addressedIndexes.size) return false;
  const seenAddressed = new Set<number>();
  for (const event of addressedEvents) {
    const findingIndex = event.findingIndex;
    if (findingIndex === undefined || !addressedIndexes.has(findingIndex) || seenAddressed.has(findingIndex)) return false;
    seenAddressed.add(findingIndex);
    const finding = findings[findingIndex];
    if (event.attestedBy !== finding.addressedBy) return false;
    if (event.at !== finding.addressedAt) return false;
  }

  if (correctionValidatedEvent) {
    if (review.status !== 'verdict_ready' && review.status !== 'acknowledged' && review.status !== 'abandoned') return false;
    if (correctionValidatedEvent.verdict !== review.verdict) return false;
    if (correctionValidatedEvent.findingsCount !== findings.length) return false;
    if (correctionValidatedEvent.diffSha256 !== review.diffSha256) return false;
    const addressedBlockers = findings.filter(
      (finding) => finding.severity === 'blocker' && finding.refutedBy === undefined && finding.addressedBy !== undefined,
    ).length;
    if (correctionValidatedEvent.addressedCount !== addressedBlockers) return false;
  }
  if (review.status === 'correcting' && (!correctionStartedEvent || correctionValidatedEvent)) return false;
  // A review abandoned mid-correction keeps its correction_started event with
  // no correction_validated after it; abandoning is the exit it left by.
  if (
    correctionStartedEvent &&
    !correctionValidatedEvent &&
    review.status !== 'correcting' &&
    review.status !== 'abandoned'
  )
    return false;
  if (acknowledgedEvent && correctionStartedEvent && !correctionValidatedEvent) return false;

  if (acknowledgedEvent) {
    if (review.status !== 'acknowledged') return false;
    if (acknowledgedEvent.verdict !== review.verdict) return false;
    if (acknowledgedEvent.diffSha256 !== review.diffSha256) return false;
    if (acknowledgedEvent.ackBy !== review.ackBy) return false;
    if (acknowledgedEvent.at !== review.acknowledgedAt) return false;
  }
  if (review.status === 'acknowledged' && !acknowledgedEvent) return false;

  // The release events cross-check exactly like the acknowledged event: the
  // stored release fields must match the terminal event, a released status
  // without its event must not verify, and at most one terminal event may
  // close a chain.
  if (abandonedEvent) {
    if (review.status !== 'abandoned') return false;
    if (acknowledgedEvent || invalidatedEvent) return false;
    if (abandonedEvent.abandonBy !== review.abandonedBy) return false;
    if (abandonedEvent.abandonReason !== review.abandonReason) return false;
    if (abandonedEvent.at !== review.abandonedAt) return false;
  }
  if (review.status === 'abandoned' && !abandonedEvent) return false;
  if (invalidatedEvent) {
    if (review.status !== 'invalidated') return false;
    if (acknowledgedEvent || abandonedEvent) return false;
    // Invalidation destroys nothing admitted: a genuine invalidated chain is
    // only the started event plus the terminal one, with no findings, seal or
    // correction round before it.
    if (sealedEvent || correctionStartedEvent || findingEvents.length > 0) return false;
    if (invalidatedEvent.invalidateBy !== review.invalidatedBy) return false;
    if (invalidatedEvent.invalidateReason !== review.invalidateReason) return false;
    if (invalidatedEvent.at !== review.invalidatedAt) return false;
  }
  if (review.status === 'invalidated' && !invalidatedEvent) return false;
  return true;
}

/**
 * The review revision is its evidence length, because every domain mutation
 * appends exactly one hash-linked event: the length is therefore a monotonic,
 * tamper-evident revision with no stored counter to migrate or forge. CAS
 * callers pass the revision they observed (via review_status) as
 * expectedRevision, and a mutation whose observed revision no longer matches
 * is refused before anything is applied.
 */
export function revisionFor(review: Review): number {
  return (review.evidence ?? []).length;
}

/**
 * The lineage generation of a review (ADR 0030): its frozen `generation`
 * when present, otherwise — for a legacy review persisted before generations
 * were frozen — the depth of its `supersedes` chain through `byId`, with a
 * root counting as 1. The walk is cycle-safe: it stops at a repeated review
 * id or a predecessor missing from the map instead of looping forever on a
 * hand-edited chain.
 */
export function generationOf(review: Review, byId: ReadonlyMap<string, Review>): number {
  if (review.generation !== undefined) return review.generation;
  let generation = 1;
  const visited = new Set<string>([review.id]);
  let current: Review | undefined = review;
  while (current?.supersedes !== undefined) {
    const predecessorId = current.supersedes;
    if (visited.has(predecessorId)) break;
    const predecessor = byId.get(predecessorId);
    if (predecessor === undefined) break;
    visited.add(predecessorId);
    generation += 1;
    current = predecessor;
  }
  return generation;
}

function rebuildEvidence(review: Review): ReviewEvidenceEvent[] {
  const chain: ReviewEvidenceEvent[] = [];
  chain.push(
    appendEvidenceEvent(chain, {
      kind: 'started',
      at: review.createdAt,
      diffSha256: review.diffSha256,
      ...(review.risk !== undefined ? { riskTier: review.risk.tier } : {}),
      ...(review.selectedLenses !== undefined ? { selectedLenses: [...review.selectedLenses] } : {}),
      ...(review.lensSelectionReason !== undefined ? { lensSelectionReason: review.lensSelectionReason } : {}),
      ...(review.agentEscalation !== undefined
        ? { agentEscalation: { item: review.agentEscalation.item, reason: review.agentEscalation.reason } }
        : {}),
      ...(review.originalChangedLines !== undefined ? { originalChangedLines: review.originalChangedLines } : {}),
      ...(review.correctionBudget !== undefined ? { correctionBudget: review.correctionBudget } : {}),
      ...(review.correctionBudgetPolicy !== undefined ? { correctionBudgetPolicy: review.correctionBudgetPolicy } : {}),
      ...(review.recovery !== undefined ? { recovery: cloneRecovery(review.recovery) } : {}),
      ...(review.policyHash !== undefined ? { policyHash: review.policyHash } : {}),
      ...(review.frozenPolicyContent !== undefined ? { frozenPolicyContent: review.frozenPolicyContent } : {}),
      ...(review.generation !== undefined ? { generation: review.generation } : {}),
    }),
  );
  review.findings.forEach((finding, index) => {
    chain.push(
      appendEvidenceEvent(chain, {
        kind: 'finding_captured',
        at: finding.recordedAt,
        findingIndex: index,
        lens: finding.lens,
        severity: finding.severity,
        ...(finding.path !== undefined ? { path: finding.path } : {}),
        ...(finding.line !== undefined ? { line: finding.line } : {}),
        ...(finding.attestedBy !== undefined ? { attestedBy: finding.attestedBy } : {}),
        message: finding.message.trim(),
        ...(finding.artifactDigest !== undefined ? { artifactDigest: finding.artifactDigest } : {}),
      }),
    );
  });
  review.findings.forEach((finding, index) => {
    if (finding.refutedBy === undefined) return;
    chain.push(
      appendEvidenceEvent(chain, {
        kind: 'finding_refuted',
        at: finding.refutedAt ?? review.updatedAt,
        findingIndex: index,
        attestedBy: finding.refutedBy,
        message: (finding.refutedReason ?? '').trim(),
        ...(finding.refutedPath !== undefined ? { path: finding.refutedPath } : {}),
        ...(finding.refutedLine !== undefined ? { line: finding.refutedLine } : {}),
        ...(finding.refutationDigest !== undefined ? { refutationDigest: finding.refutationDigest } : {}),
      }),
    );
  });
  // A sealed event describes a review that reached a verdict. Only statuses
  // that can legitimately carry one get it: a `capturing` review with a stray
  // stored verdict must not be persisted with a chain its own verifier rejects.
  const sealedStatus =
    review.status === 'verdict_ready' || review.status === 'correcting' || review.status === 'acknowledged';
  if (sealedStatus && review.verdict !== undefined) {
    chain.push(
      appendEvidenceEvent(chain, {
        kind: 'sealed',
        at: review.updatedAt,
        verdict: review.verdict,
        findingsCount: review.findings.length,
        diffSha256: review.diffSha256,
      }),
    );
  }
  return chain;
}

function evidenceForTransition(review: Review): ReviewEvidenceEvent[] {
  const evidence = review.evidence ?? [];
  // A correcting review always carries evidence (startCorrection seeds it),
  // and a risk-carrying one always does too (createReview seeds the started
  // event with the tier): rebuilding an empty chain there would omit
  // correction_started or mint a started event from the stored tier, so fail
  // closed instead of reconstructing a chain that only agrees with itself.
  if (
    (!Array.isArray(evidence) || evidence.length === 0) &&
    (review.status === 'correcting' ||
      review.risk !== undefined ||
      review.policyHash !== undefined ||
      review.frozenPolicyContent !== undefined)
  ) {
    throw new Error('review evidence chain is broken');
  }
  if (!Array.isArray(evidence) || evidence.length === 0) {
    // A rebuilt chain is a reconstruction, so it is only usable once it passes
    // the same cross-check a stored chain must pass: an inconsistent review is
    // never minted a chain it would brick on the next transition.
    const rebuilt = rebuildEvidence(review);
    if (!verifyReviewEvidence({ ...review, evidence: rebuilt })) {
      throw new Error('review evidence chain is broken');
    }
    return rebuilt;
  }
  if (!verifyReviewEvidence(review)) throw new Error('review evidence chain is broken');
  return evidence.map((event) => ({ ...event }));
}

function cloneFinding(finding: Finding): Finding {
  return { ...finding };
}

export function cloneReview(review: Review): Review {
  return {
    ...review,
    filesChanged: [...review.filesChanged],
    frozenFiles: (review.frozenFiles ?? []).map((file) => ({ ...file })),
    findings: review.findings.map(cloneFinding),
    evidence: (review.evidence ?? []).map((event) => ({
      ...event,
      ...(event.selectedLenses !== undefined ? { selectedLenses: [...event.selectedLenses] } : {}),
      ...(event.agentEscalation !== undefined ? { agentEscalation: { ...event.agentEscalation } } : {}),
      ...(event.recovery !== undefined ? { recovery: cloneRecovery(event.recovery) } : {}),
    })),
    ...(review.recovery !== undefined ? { recovery: cloneRecovery(review.recovery) } : {}),
    ...(review.selectedLenses !== undefined ? { selectedLenses: [...review.selectedLenses] } : {}),
    ...(review.lensSelectionReason !== undefined ? { lensSelectionReason: review.lensSelectionReason } : {}),
    ...(review.agentEscalation !== undefined ? { agentEscalation: { ...review.agentEscalation } } : {}),
    ...(review.correctionBaseline !== undefined ? { correctionBaseline: { ...review.correctionBaseline } } : {}),
    ...(review.receipt !== undefined ? { receipt: { ...review.receipt } } : {}),
    ...(review.risk !== undefined
      ? {
          risk: {
            tier: review.risk.tier,
            reasons: [...review.risk.reasons],
            requiredLenses: [...review.risk.requiredLenses],
          },
        }
      : {}),
  };
}

function validateFrozenFiles(
  files: readonly FrozenFile[],
  fail: (reason: string) => Error,
): FrozenFile[] {
  if (!Array.isArray(files)) throw fail('frozenFiles must be an array');
  const seen = new Set<string>();
  return files.map((file, index) => {
    const at = `frozenFiles[${index}]`;
    if (!isRecord(file)) throw fail(`${at} must be an object`);
    // Machine-generated from git output: a POSIX filename may legally
    // contain a backslash, and containment was already proven by the
    // adapter's realpath check. Only caller-shaped escapes reject here.
    if (typeof file.path !== 'string' || file.path.startsWith('/') || file.path.split('/').includes('..')) {
      throw fail(`${at}.path must be a relative path with no leading / and no .. segments`);
    }
    if (seen.has(file.path)) throw fail(`duplicate frozen file path: ${file.path}`);
    seen.add(file.path);
    if (typeof file.sha256 !== 'string' || !SHA256_RE.test(file.sha256)) {
      throw fail(`${at}.sha256 must be a 64-character hex digest`);
    }
    if (typeof file.size !== 'number' || !Number.isInteger(file.size) || file.size < 0) {
      throw fail(`${at}.size must be a non-negative integer`);
    }
    if (typeof file.lineCount !== 'number' || !Number.isInteger(file.lineCount) || file.lineCount < 0) {
      throw fail(`${at}.lineCount must be a non-negative integer`);
    }
    if (file.deleted !== undefined && typeof file.deleted !== 'boolean') {
      throw fail(`${at}.deleted must be a boolean`);
    }
    if (file.binary !== undefined && typeof file.binary !== 'boolean') {
      throw fail(`${at}.binary must be a boolean`);
    }
    return {
      path: file.path,
      sha256: file.sha256,
      size: file.size,
      lineCount: file.lineCount,
      ...(file.deleted ? { deleted: true } : {}),
      ...(file.binary ? { binary: true } : {}),
    };
  });
}

function validateFindingFields(finding: Finding, fail: (reason: string) => Error): { message: string } {
  if (!REVIEW_LENSES.includes(finding.lens)) {
    throw fail(`unknown lens ${String(finding.lens)}`);
  }
  if (!FINDING_SEVERITIES.includes(finding.severity)) {
    throw fail(`unknown severity ${String(finding.severity)}`);
  }
  if (typeof finding.message !== 'string') {
    throw fail('invalid finding message: must be a string of 1..2000 trimmed characters');
  }
  const message = finding.message.trim();
  if (message.length < 1 || message.length > 2000) {
    throw fail('invalid finding message: must be 1..2000 trimmed characters');
  }
  if (finding.path !== undefined) {
    if (
      typeof finding.path !== 'string' ||
      finding.path.trim().length === 0 ||
      finding.path.startsWith('/') ||
      finding.path.includes('\\') ||
      finding.path.split('/').includes('..')
    ) {
      throw fail('invalid finding path: must be a relative path with no leading /, no backslash and no .. segments');
    }
  }
  if (finding.line !== undefined) {
    if (typeof finding.line !== 'number' || !Number.isInteger(finding.line) || finding.line < 1) {
      throw fail('invalid finding line: must be an integer >= 1');
    }
  }
  if (finding.attestedBy !== undefined) {
    if (typeof finding.attestedBy !== 'string' || finding.attestedBy.trim().length === 0 || finding.attestedBy.trim().length > 200) {
      throw fail('invalid finding attestedBy: must be at most 200 characters');
    }
  }
  if ((finding.addressedBy === undefined) !== (finding.addressedAt === undefined)) {
    throw fail('addressedBy and addressedAt must appear together');
  }
  if (finding.addressedBy !== undefined) {
    if (typeof finding.addressedBy !== 'string' || finding.addressedBy.trim().length === 0 || finding.addressedBy.trim().length > 200) {
      throw fail('invalid finding addressedBy: must be at most 200 characters');
    }
  }
  if (finding.addressedAt !== undefined) {
    if (typeof finding.addressedAt !== 'string' || finding.addressedAt.length === 0) {
      throw fail('invalid finding addressedAt: must be a non-empty string');
    }
  }
  if (
    (finding.refutedBy === undefined) !== (finding.refutedAt === undefined) ||
    (finding.refutedBy === undefined) !== (finding.refutedReason === undefined)
  ) {
    throw fail('refutedAt, refutedBy and refutedReason must appear together');
  }
  if (finding.refutedBy !== undefined) {
    if (typeof finding.refutedBy !== 'string' || finding.refutedBy.trim().length === 0 || finding.refutedBy.trim().length > 200) {
      throw fail('invalid finding refutedBy: must be at most 200 characters');
    }
  }
  if (finding.refutedReason !== undefined) {
    if (
      typeof finding.refutedReason !== 'string' ||
      finding.refutedReason.trim().length === 0 ||
      finding.refutedReason.trim().length > 2000
    ) {
      throw fail('invalid finding refutedReason: must be 1..2000 trimmed characters');
    }
  }
  if (finding.refutedAt !== undefined) {
    if (typeof finding.refutedAt !== 'string' || finding.refutedAt.length === 0) {
      throw fail('invalid finding refutedAt: must be a non-empty string');
    }
  }
  if (finding.refutedPath !== undefined) {
    if (
      typeof finding.refutedPath !== 'string' ||
      finding.refutedPath.trim().length === 0 ||
      finding.refutedPath.startsWith('/') ||
      finding.refutedPath.includes('\\') ||
      finding.refutedPath.split('/').includes('..')
    ) {
      throw fail('invalid finding refutedPath: must be a relative path with no leading /, no backslash and no .. segments');
    }
  }
  if (finding.refutedLine !== undefined) {
    if (finding.refutedPath === undefined) {
      throw fail('refutedLine requires refutedPath');
    }
    if (typeof finding.refutedLine !== 'number' || !Number.isInteger(finding.refutedLine) || finding.refutedLine < 1) {
      throw fail('invalid finding refutedLine: must be an integer >= 1');
    }
  }
  if (typeof finding.recordedAt !== 'string' || finding.recordedAt.length === 0) {
    throw fail('recordedAt is required');
  }
  return { message };
}

function normalizeRisk(risk: RiskAssessment): ReviewRisk {
  if (!RISK_TIERS.includes(risk.tier)) {
    throw new Error(`invalid review: unknown risk tier ${String(risk.tier)}`);
  }
  return {
    tier: risk.tier,
    reasons: [...new Set(risk.reasons)].sort(),
    requiredLenses: requiredLensesForTier(risk.tier),
  };
}

export interface Supersession {
  readonly supersedes: string;
  readonly lineageId: string;
}

/**
 * Resolve the lineage bookkeeping for a replacement review: the superseded
 * review must exist and must not have been acknowledged (acknowledgement is
 * terminal), and the replacement inherits the superseded review's lineage id
 * (its own id when it is a root), so the whole correction chain keeps one id.
 * A released (abandoned or invalidated) predecessor may be superseded: it can
 * never cover a diff (coverage counts only acknowledged approved reviews), so
 * letting its replacement inherit the lineage keeps the chain honest.
 * This is metadata only: it is not part of the evidence chain (ADR 0014).
 */
export function resolveSupersession(reviews: readonly Review[], supersededId: string): Supersession {
  if (typeof supersededId !== 'string' || supersededId.trim().length === 0) {
    throw new Error('invalid supersession: superseded review id is required');
  }
  const superseded = reviews.find((review) => review.id === supersededId);
  if (!superseded) throw new Error(`superseded review not found: ${supersededId}`);
  if (superseded.status === 'acknowledged') {
    throw new Error(`cannot supersede an acknowledged review: ${supersededId}`);
  }
  return { supersedes: supersededId, lineageId: superseded.lineageId ?? superseded.id };
}

/**
 * The deterministic receipt id: sha256 over the canonical
 * `${review.id}\n${review.diffSha256}\n${verdict}\n${acknowledgedAt}` string.
 * Same review, verdict and acknowledgement instant always yield the same id,
 * so a receipt can be recomputed and compared, and any field change yields a
 * different one.
 */
export function receiptIdFor(review: Review, acknowledgedAt: string): string {
  if (review.verdict === undefined) {
    throw new Error('cannot compute a receipt id for an unsealed review');
  }
  return createHash('sha256')
    .update(`${review.id}\n${review.diffSha256}\n${review.verdict}\n${acknowledgedAt}`)
    .digest('hex');
}

export function createReview(input: {
  id: string;
  taskId?: string;
  lineageId?: string;
  supersedes?: string;
  baseRef: string;
  diffSha256: string;
  filesChanged: readonly string[];
  frozenFiles?: readonly FrozenFile[];
  risk?: RiskAssessment;
  selectedLenses?: readonly ReviewLens[];
  lensSelectionReason?: string;
  agentEscalation?: AgentEscalation;
  originalChangedLines?: number;
  correctionBudget?: number;
  correctionBudgetPolicy?: string;
  recovery?: RecoveryProvenance;
  policyContent?: string;
  policyHash?: string;
  generation?: number;
  now: string;
}): Review {
  if (typeof input.id !== 'string' || input.id.trim().length === 0) {
    throw new Error('invalid review: id is required');
  }
  // The lineage generation (ADR 0030) defaults to 1 for a root review; a
  // successor is frozen at predecessor generation plus one by the caller.
  const generation = input.generation ?? 1;
  if (!Number.isInteger(generation) || generation < 1) {
    throw new Error('invalid review: generation must be a positive integer');
  }
  if (input.taskId !== undefined && (typeof input.taskId !== 'string' || input.taskId.trim().length === 0)) {
    throw new Error('invalid review: taskId must be a non-empty string when present');
  }
  for (const field of ['lineageId', 'supersedes'] as const) {
    const value = input[field];
    if (value !== undefined && (typeof value !== 'string' || value.trim().length === 0)) {
      throw new Error(`invalid review: ${field} must be a non-empty string when present`);
    }
  }
  // "" is the stored unborn-HEAD/index label and must round-trip through seal.
  if (typeof input.baseRef !== 'string' || (input.baseRef.trim().length === 0 && input.baseRef !== '')) {
    throw new Error('invalid review: baseRef must be a string');
  }
  if (typeof input.diffSha256 !== 'string' || !SHA256_RE.test(input.diffSha256)) {
    throw new Error('invalid review: diffSha256 must be a 64-character hex digest');
  }
  if (!Array.isArray(input.filesChanged) || input.filesChanged.some((file) => typeof file !== 'string')) {
    throw new Error('invalid review: filesChanged must be an array of strings');
  }
  const frozenFiles = validateFrozenFiles(input.frozenFiles ?? [], (reason) => new Error(`invalid review: ${reason}`));
  const risk = input.risk !== undefined ? normalizeRisk(input.risk) : undefined;
  let selectedLenses: ReviewLens[] | undefined;
  if (input.selectedLenses !== undefined) {
    if (
      !Array.isArray(input.selectedLenses) ||
      input.selectedLenses.some((lens) => !REVIEW_LENSES.includes(lens))
    ) {
      throw new Error('invalid review: selectedLenses must be an array of valid lenses');
    }
    if (new Set(input.selectedLenses).size !== input.selectedLenses.length) {
      throw new Error('invalid review: selectedLenses must not repeat a lens');
    }
    selectedLenses = REVIEW_LENSES.filter((lens) => input.selectedLenses!.includes(lens));
  }
  let lensSelectionReason: string | undefined;
  if (input.lensSelectionReason !== undefined) {
    if (selectedLenses === undefined) {
      throw new Error('invalid review: lensSelectionReason requires selectedLenses');
    }
    if (
      typeof input.lensSelectionReason !== 'string' ||
      input.lensSelectionReason.trim().length === 0 ||
      input.lensSelectionReason.trim().length > LENS_SELECTION_REASON_MAX
    ) {
      throw new Error(
        `a lens selection reason is required and must be at most ${LENS_SELECTION_REASON_MAX} characters`,
      );
    }
    lensSelectionReason = input.lensSelectionReason.trim();
  }
  let agentEscalation: AgentEscalation | undefined;
  if (input.agentEscalation !== undefined) {
    agentEscalation = normalizeAgentEscalation(
      input.agentEscalation,
      (reason) => new Error(`invalid review: ${reason}`),
    );
    if (risk?.tier !== 'high') {
      throw new Error('invalid review: agentEscalation requires a high risk tier');
    }
  }
  // The correction budget is guaranteed by the server to equal the floor_two
  // derivation over the original changed lines; the domain re-derives it here
  // so a mismatched budget or an unknown policy can never be frozen.
  if (
    input.originalChangedLines !== undefined &&
    (!Number.isInteger(input.originalChangedLines) || input.originalChangedLines < 0)
  ) {
    throw new Error('invalid review: originalChangedLines must be a non-negative integer');
  }
  if (input.correctionBudgetPolicy !== undefined && input.correctionBudgetPolicy !== CORRECTION_BUDGET_POLICY) {
    throw new Error(`invalid review: correctionBudgetPolicy must be "${CORRECTION_BUDGET_POLICY}"`);
  }
  if (input.correctionBudget !== undefined) {
    if (!Number.isInteger(input.correctionBudget) || input.correctionBudget < 0) {
      throw new Error('invalid review: correctionBudget must be a non-negative integer');
    }
    if (input.originalChangedLines === undefined) {
      throw new Error('invalid review: correctionBudget requires originalChangedLines');
    }
    if (input.correctionBudget !== correctionBudgetFor(input.originalChangedLines)) {
      throw new Error(
        `invalid review: correctionBudget must equal the ${CORRECTION_BUDGET_POLICY} correction budget for originalChangedLines`,
      );
    }
  }
  // Recovery provenance (ADR 0027) is frozen at start and validated against
  // the new review's own id and correction budget: consumed correction lines
  // are bounded by the successor budget, so a recovery without a frozen
  // budget has nothing to bound them against and refuses.
  let recovery: RecoveryProvenance | undefined;
  if (input.recovery !== undefined) {
    if (input.correctionBudget === undefined) {
      throw new Error('invalid review: recovery requires correctionBudget');
    }
    recovery = normalizeRecoveryProvenance(
      input.recovery,
      input.id,
      input.correctionBudget,
      (reason) => new Error(`invalid review: ${reason}`),
    );
  }
  // Frozen policy binding (ADR 0028), mirroring gentle-ai START
  // (`compact.go:779-804`): when policy content is present its sha256 must
  // equal the supplied hash and both are frozen; a hash alone is stored as
  // the historical shape; with neither, every NEW review defaults to the
  // canonical policy content derived above so it is always bound.
  let frozenPolicyContent: string | undefined;
  let policyHash: string | undefined;
  if (input.policyContent !== undefined) {
    if (typeof input.policyContent !== 'string' || input.policyContent.length > FROZEN_POLICY_CONTENT_MAX_CHARS) {
      throw new Error(
        `invalid review: frozenPolicyContent must be a string of at most ${FROZEN_POLICY_CONTENT_MAX_CHARS} characters`,
      );
    }
    const derived = policyContentHash(input.policyContent);
    if (input.policyHash !== undefined && input.policyHash !== derived) {
      throw new Error(`frozen policy content does not match policy hash ${input.policyHash}`);
    }
    frozenPolicyContent = input.policyContent;
    policyHash = derived;
  } else if (input.policyHash !== undefined) {
    if (typeof input.policyHash !== 'string' || !POLICY_HASH_RE.test(input.policyHash)) {
      throw new Error('invalid review: policyHash must be a 64-character lowercase hex digest');
    }
    policyHash = input.policyHash;
  } else {
    frozenPolicyContent = defaultReviewPolicyContent();
    policyHash = policyContentHash(frozenPolicyContent);
  }
  if (typeof input.now !== 'string' || input.now.length === 0) {
    throw new Error('invalid review: now is required');
  }
  return {
    id: input.id,
    ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
    ...(input.lineageId !== undefined ? { lineageId: input.lineageId } : {}),
    ...(input.supersedes !== undefined ? { supersedes: input.supersedes } : {}),
    baseRef: input.baseRef,
    diffSha256: input.diffSha256,
    filesChanged: [...input.filesChanged],
    frozenFiles,
    findings: [],
    evidence: [
      makeEvidenceEvent(0, REVIEW_EVIDENCE_GENESIS, {
        kind: 'started',
        at: input.now,
        diffSha256: input.diffSha256,
        ...(risk !== undefined ? { riskTier: risk.tier } : {}),
        ...(selectedLenses !== undefined ? { selectedLenses: [...selectedLenses] } : {}),
        ...(lensSelectionReason !== undefined ? { lensSelectionReason } : {}),
        ...(agentEscalation !== undefined ? { agentEscalation: { ...agentEscalation } } : {}),
        ...(input.originalChangedLines !== undefined ? { originalChangedLines: input.originalChangedLines } : {}),
        ...(input.correctionBudget !== undefined ? { correctionBudget: input.correctionBudget } : {}),
        ...(input.correctionBudgetPolicy !== undefined ? { correctionBudgetPolicy: input.correctionBudgetPolicy } : {}),
        ...(recovery !== undefined ? { recovery: cloneRecovery(recovery) } : {}),
        ...(policyHash !== undefined ? { policyHash } : {}),
        ...(frozenPolicyContent !== undefined ? { frozenPolicyContent } : {}),
        generation,
      }),
    ],
    status: 'capturing',
    ...(risk !== undefined ? { risk } : {}),
    ...(selectedLenses !== undefined ? { selectedLenses: [...selectedLenses] } : {}),
    ...(lensSelectionReason !== undefined ? { lensSelectionReason } : {}),
    ...(agentEscalation !== undefined ? { agentEscalation: { ...agentEscalation } } : {}),
    ...(input.originalChangedLines !== undefined ? { originalChangedLines: input.originalChangedLines } : {}),
    ...(input.correctionBudget !== undefined ? { correctionBudget: input.correctionBudget } : {}),
    ...(input.correctionBudgetPolicy !== undefined ? { correctionBudgetPolicy: input.correctionBudgetPolicy } : {}),
    ...(recovery !== undefined ? { recovery: cloneRecovery(recovery) } : {}),
    ...(policyHash !== undefined ? { policyHash } : {}),
    ...(frozenPolicyContent !== undefined ? { frozenPolicyContent } : {}),
    generation,
    createdAt: input.now,
    updatedAt: input.now,
  };
}

/** Append a finding immutably. Findings are only capturable while capturing. */
export function captureFinding(review: Review, finding: Finding, now: string): Review {
  if (review.status !== 'capturing') {
    throw new Error(`cannot capture findings on a ${review.status} review`);
  }
  // One clock: the stored finding and its event share `now`, so a caller
  // cannot mint a review whose chain fails its own verifier by passing a
  // recordedAt that diverges from the capture timestamp. Any supplied
  // recordedAt is discarded and replaced with the capture clock, so the
  // event and the finding share one timestamp.
  const stamped: Finding = { ...finding, recordedAt: now };
  const { message } = validateFindingFields(
    stamped,
    (reason) => new ArtifactAdmissionError('incomplete', `invalid finding: ${reason}`),
  );
  if (finding.path !== undefined) {
    const frozen = review.frozenFiles.find((file) => file.path === finding.path);
    if (!frozen) {
      throw new ArtifactAdmissionError('out_of_scope', `finding path is not in frozen candidate: ${finding.path}`);
    }
    if (frozen.deleted) {
      throw new ArtifactAdmissionError('out_of_scope', `finding cites a deleted frozen file: ${finding.path}`);
    }
    if (finding.line !== undefined && finding.line > frozen.lineCount) {
      throw new ArtifactAdmissionError(
        'out_of_scope',
        `finding line exceeds frozen candidate: ${finding.path}:${finding.line}`,
      );
    }
  }
  const evidence = evidenceForTransition(review);
  const plan = lensPlanFor(review);
  if (!plan.includes(finding.lens)) {
    throw new ArtifactAdmissionError(
      'out_of_scope',
      `lens "${finding.lens}" is not in this review's selected lens plan (${plan.join(', ')})`,
    );
  }
  // Provider-owned admission (ADR 0022): the server recomputes the digest
  // over this review's frozen capture subject and the stored finding. A
  // caller-supplied digest that differs refuses the capture and stores
  // nothing; no digest supplied binds to the recomputed one.
  const candidate: Finding = { ...stamped, message };
  const artifactDigest = captureArtifactDigest(review, candidate);
  if (finding.artifactDigest !== undefined && finding.artifactDigest !== artifactDigest) {
    throw new ArtifactAdmissionError(
      'binding_mismatch',
      `artifact digest mismatch for lens "${finding.lens}": the finding does not bind to this review's frozen subject`,
    );
  }
  const event = appendEvidenceEvent(evidence, {
    kind: 'finding_captured',
    at: now,
    findingIndex: review.findings.length,
    lens: finding.lens,
    severity: finding.severity,
    ...(finding.path !== undefined ? { path: finding.path } : {}),
    ...(finding.line !== undefined ? { line: finding.line } : {}),
    ...(finding.attestedBy !== undefined ? { attestedBy: finding.attestedBy } : {}),
    message,
    artifactDigest,
  });
  return {
    ...review,
    filesChanged: [...review.filesChanged],
    frozenFiles: review.frozenFiles.map((file) => ({ ...file })),
    findings: [...review.findings.map(cloneFinding), { ...candidate, artifactDigest }],
    evidence: [...evidence, event],
    updatedAt: now,
  };
}

/**
 * Refute one blocker finding immutably while capturing. The refutation is
 * attested (`by` + `reason`, optionally citing a frozen path/line) and
 * appended to the evidence chain as `finding_refuted`; a refuted blocker no
 * longer moves the verdict.
 */
export function refuteFinding(
  review: Review,
  findingIndex: number,
  input: { by: string; reason: string; path?: string; line?: number; now: string },
): Review {
  if (review.status !== 'capturing') {
    throw new Error(`cannot refute findings on a ${review.status} review`);
  }
  if (typeof input.by !== 'string' || input.by.trim().length === 0 || input.by.trim().length > 200) {
    throw new Error('invalid finding refutation: by must be at most 200 characters');
  }
  const by = input.by.trim();
  if (typeof input.reason !== 'string' || input.reason.trim().length === 0 || input.reason.trim().length > 2000) {
    throw new Error('invalid finding refutation: reason must be 1..2000 trimmed characters');
  }
  const reason = input.reason.trim();
  if (
    typeof findingIndex !== 'number' ||
    !Number.isInteger(findingIndex) ||
    findingIndex < 0 ||
    findingIndex >= review.findings.length
  ) {
    throw new Error(`finding index out of range: ${findingIndex}`);
  }
  const target = review.findings[findingIndex];
  if (target.severity !== 'blocker') {
    throw new Error('only blocker findings can be refuted');
  }
  if (target.refutedBy !== undefined) {
    throw new Error(`finding already refuted: ${findingIndex}`);
  }
  if (input.line !== undefined && input.path === undefined) {
    throw new Error('invalid finding refutation: refutedLine requires refutedPath');
  }
  if (input.line !== undefined && (typeof input.line !== 'number' || !Number.isInteger(input.line) || input.line < 1)) {
    throw new Error('invalid finding refutation: line must be an integer >= 1');
  }
  if (input.path !== undefined) {
    const frozen = review.frozenFiles.find((file) => file.path === input.path);
    if (!frozen) {
      throw new Error(`finding path is not in frozen candidate: ${input.path}`);
    }
    if (frozen.deleted) {
      throw new Error(`finding cites a deleted frozen file: ${input.path}`);
    }
    if (input.line !== undefined && input.line > frozen.lineCount) {
      throw new Error(`finding line exceeds frozen candidate: ${input.path}:${input.line}`);
    }
  }
  // Refuter independence (ADR 0022): the identity that captured the finding
  // cannot refute it, so self-refutation is refused at admission and stores
  // nothing. Checked after every other validation, before anything applies.
  if (target.attestedBy !== undefined && target.attestedBy.trim() === by) {
    throw new ArtifactAdmissionError(
      'binding_mismatch',
      'a finding cannot be refuted by the identity that captured it',
    );
  }
  const refutationDigest = refutationArtifactDigest(review, findingIndex, {
    by,
    reason,
    ...(input.path !== undefined ? { path: input.path } : {}),
    ...(input.line !== undefined ? { line: input.line } : {}),
  });
  const evidence = evidenceForTransition(review);
  const event = appendEvidenceEvent(evidence, {
    kind: 'finding_refuted',
    at: input.now,
    findingIndex,
    attestedBy: by,
    message: reason,
    ...(input.path !== undefined ? { path: input.path } : {}),
    ...(input.line !== undefined ? { line: input.line } : {}),
    refutationDigest,
  });
  return {
    ...review,
    filesChanged: [...review.filesChanged],
    frozenFiles: review.frozenFiles.map((file) => ({ ...file })),
    findings: review.findings.map((finding, index) =>
      index === findingIndex
        ? {
            ...finding,
            refutedAt: input.now,
            refutedBy: by,
            refutedReason: reason,
            ...(input.path !== undefined ? { refutedPath: input.path } : {}),
            ...(input.line !== undefined ? { refutedLine: input.line } : {}),
            refutationDigest,
          }
        : { ...finding },
    ),
    evidence: [...evidence, event],
    updatedAt: input.now,
  };
}

/** The lenses with at least one captured finding, sorted and unique. */
export function capturedLenses(review: Review): ReviewLens[] {
  return [...new Set(review.findings.map((finding) => finding.lens))].sort();
}

/**
 * The frozen lens plan this review must satisfy: the selected plan when one
 * was frozen at start, otherwise the risk plan (all four for a legacy review
 * that predates risk).
 */
export function lensPlanFor(review: Review): readonly ReviewLens[] {
  return review.selectedLenses ?? review.risk?.requiredLenses ?? REVIEW_LENSES;
}

function missingLenses(review: Review): ReviewLens[] {
  const captured = new Set(capturedLenses(review));
  return lensPlanFor(review).filter((lens) => !captured.has(lens));
}

/**
 * The deterministic verdict: every required lens must have been captured at
 * least once, and any unrefuted blocker finding makes it `changes_requested`.
 * The required set comes from the review's risk plan (all four for legacy
 * reviews); a passive review requires none and therefore seals on zero
 * findings unless a blocker was recorded.
 */
export function verdictFor(review: Review): ReviewVerdict {
  const missing = missingLenses(review);
  if (missing.length > 0) {
    throw new Error(`review is incomplete: missing lenses: ${missing.join(', ')}`);
  }
  return review.findings.some((finding) => finding.severity === 'blocker' && finding.refutedBy === undefined)
    ? 'changes_requested'
    : 'approved';
}

export function sealReview(review: Review, now: string): Review {
  if (review.status !== 'capturing') {
    throw new Error(`cannot seal a ${review.status} review`);
  }
  const verdict = verdictFor(review);
  const evidence = evidenceForTransition(review);
  const event = appendEvidenceEvent(evidence, {
    kind: 'sealed',
    at: now,
    verdict,
    findingsCount: review.findings.length,
    diffSha256: review.diffSha256,
  });
  return {
    ...cloneReview(review),
    status: 'verdict_ready',
    verdict,
    evidence: [...evidence, event],
    updatedAt: now,
  };
}

export function startCorrection(review: Review, now: string, baseline?: Record<string, string>): Review {
  // One correction attempt per lineage (ADR 0027): a scope_changed recovery
  // that preserved the predecessor's consumed attempt has already spent this
  // lineage's single round, so the successor cannot spend another.
  if ((review.recovery?.consumedCorrectionAttempts ?? 0) >= 1) {
    throw new Error(
      'correction round already consumed by predecessor recovery: the lineage already spent its one correction attempt',
    );
  }
  if ((review.evidence ?? []).some((event) => event.kind === 'correction_started')) {
    throw new Error('correction round already applied to this review');
  }
  if (review.status !== 'verdict_ready') {
    throw new Error(`cannot start correction on a ${review.status} review`);
  }
  if (review.verdict !== 'changes_requested') {
    throw new Error('only a changes_requested verdict can enter correction');
  }
  // Fail fast before the round is consumed: a pathless blocker can never
  // derive correction scope, so entering `correcting` would strand the
  // review in a state with no exit. `validateCorrection` keeps the same
  // check as defense-in-depth.
  review.findings.forEach((finding, index) => {
    if (finding.severity === 'blocker' && finding.refutedBy === undefined && finding.path === undefined) {
      throw new Error(`blocker finding ${index} cites no frozen path; correction scope cannot be derived`);
    }
  });
  // A budgeted review measures its fix against the correction-start blob
  // snapshot (ADR 0024): every blocker-cited path that exists in the frozen
  // manifest must have a baseline entry, or the actual-lines measurement at
  // validation would silently undercount. Legacy reviews carry no budget and
  // keep the baseline optional.
  if (review.correctionBudget !== undefined) {
    const cited = new Set<string>();
    for (const finding of review.findings) {
      if (finding.severity === 'blocker' && finding.refutedBy === undefined && finding.path !== undefined) {
        cited.add(finding.path);
      }
    }
    for (const path of cited) {
      const frozen = (review.frozenFiles ?? []).find((file) => file.path === path);
      if (frozen === undefined || frozen.deleted === true) continue;
      if (baseline?.[path] === undefined) {
        throw new Error(`correction baseline is incomplete: no snapshot for blocker-cited path: ${path}`);
      }
    }
  }
  const evidence = evidenceForTransition(review);
  const event = appendEvidenceEvent(evidence, {
    kind: 'correction_started',
    at: now,
    verdict: review.verdict,
    findingsCount: review.findings.length,
  });
  return {
    ...cloneReview(review),
    ...(baseline !== undefined ? { correctionBaseline: { ...baseline } } : {}),
    status: 'correcting',
    evidence: [...evidence, event],
    updatedAt: now,
  };
}

export function markFindingAddressed(
  review: Review,
  findingIndex: number,
  input: { by: string; now: string },
): Review {
  if (review.status !== 'correcting') {
    throw new Error(`cannot address findings on a ${review.status} review`);
  }
  if (typeof input.by !== 'string' || input.by.trim().length === 0 || input.by.trim().length > 200) {
    throw new Error('invalid finding addressedBy: must be at most 200 characters');
  }
  const by = input.by.trim();
  if (
    typeof findingIndex !== 'number' ||
    !Number.isInteger(findingIndex) ||
    findingIndex < 0 ||
    findingIndex >= review.findings.length
  ) {
    throw new Error(`finding index out of range: ${findingIndex}`);
  }
  const target = review.findings[findingIndex];
  if (target.severity !== 'blocker') {
    throw new Error('only blocker findings can be addressed');
  }
  if (target.refutedBy !== undefined) {
    throw new Error(`refuted finding cannot be addressed: ${findingIndex}`);
  }
  if (target.addressedBy !== undefined) {
    throw new Error(`finding already addressed: ${findingIndex}`);
  }
  const evidence = evidenceForTransition(review);
  const event = appendEvidenceEvent(evidence, {
    kind: 'finding_addressed',
    at: input.now,
    findingIndex,
    attestedBy: by,
  });
  return {
    ...cloneReview(review),
    findings: review.findings.map((finding, index) =>
      index === findingIndex ? { ...finding, addressedAt: input.now, addressedBy: by } : { ...finding },
    ),
    evidence: [...evidence, event],
    updatedAt: input.now,
  };
}

function frozenFilesEqual(left: FrozenFile, right: FrozenFile): boolean {
  return (
    left.path === right.path &&
    left.sha256 === right.sha256 &&
    left.size === right.size &&
    left.lineCount === right.lineCount &&
    (left.deleted === true) === (right.deleted === true)
  );
}

/**
 * Canonical projection of a frozen manifest for staleness comparison: the
 * optional `deleted` flag is normalized to a boolean, so a manifest persisted
 * by an older build compares equal to a fresh capture of the same bytes. The
 * `binary` flag is deliberately excluded: it is manifest metadata, not
 * identity - an older build stored a truly binary file without it, and a
 * recapture sets it over the same sha256/size/lineCount, so including it would
 * report a change that did not happen.
 */
export function canonicalFrozenManifest(files: readonly FrozenFile[]): string {
  return JSON.stringify(
    files.map((file) => ({
      path: file.path,
      sha256: file.sha256,
      size: file.size,
      lineCount: file.lineCount,
      deleted: file.deleted === true,
    })),
  );
}

/**
 * Whether a recaptured manifest differs from the stored one. A stored empty
 * manifest is a legacy review persisted before frozen manifests existed: for
 * those the diff hash alone governs (ADR 0009), so nothing is compared.
 */
export function frozenManifestMoved(
  stored: readonly FrozenFile[],
  recaptured: readonly FrozenFile[],
): boolean {
  if (stored.length === 0) return false;
  return canonicalFrozenManifest(recaptured) !== canonicalFrozenManifest(stored);
}

export function validateCorrection(
  review: Review,
  recaptured: { diffSha256: string; frozenFiles: readonly FrozenFile[] },
  now: string,
  correctionLinesByPath?: Readonly<Record<string, number>>,
): Review {
  // Targeted validation needs the semantic policy context (ADR 0028),
  // mirroring gentle-ai's `FrozenPolicyForTargetedValidation`
  // (`compact.go:2127`): a hash-only historical review fails closed here,
  // before any other check, while a legacy review with neither field
  // proceeds exactly as before.
  if (review.policyHash !== undefined && review.frozenPolicyContent === undefined) {
    throw new Error(
      `review has policy hash "${review.policyHash}" but no frozen policy content; start a new review before targeted validation`,
    );
  }
  if (review.status !== 'correcting') {
    throw new Error(`cannot validate correction on a ${review.status} review`);
  }
  const evidence = evidenceForTransition(review);

  const isUnaddressedBlocker = (finding: Finding): boolean =>
    finding.severity === 'blocker' && finding.refutedBy === undefined && finding.addressedBy === undefined;
  const unaddressed: number[] = [];
  review.findings.forEach((finding, index) => {
    if (isUnaddressedBlocker(finding)) unaddressed.push(index);
  });
  if (unaddressed.length > 0) {
    throw new Error(`unaddressed blocker findings: ${unaddressed.join(', ')}`);
  }

  const allowed: string[] = [];
  for (let index = 0; index < review.findings.length; index += 1) {
    const finding = review.findings[index];
    if (finding.severity !== 'blocker') continue;
    if (finding.refutedBy !== undefined) continue;
    if (finding.path === undefined) {
      throw new Error(`blocker finding ${index} cites no frozen path; correction scope cannot be derived`);
    }
    if (!allowed.includes(finding.path)) allowed.push(finding.path);
  }

  const validatedFiles = validateFrozenFiles(recaptured.frozenFiles, (reason) =>
    new Error(`invalid correction manifest: ${reason}`),
  );

  const originalByPath = new Map((review.frozenFiles ?? []).map((file) => [file.path, file]));
  const recapturedByPath = new Map(validatedFiles.map((file) => [file.path, file]));
  const changed: string[] = [];
  for (const file of validatedFiles) {
    const original = originalByPath.get(file.path);
    if (!original || !frozenFilesEqual(original, file)) changed.push(file.path);
  }
  for (const file of review.frozenFiles ?? []) {
    if (!recapturedByPath.has(file.path)) changed.push(file.path);
  }
  for (const path of changed) {
    if (!allowed.includes(path)) {
      throw new Error(`correction changes a file outside the scope of blocker findings: ${path}`);
    }
  }
  for (const path of allowed) {
    if (!changed.includes(path)) {
      throw new Error(`blocker-cited file unchanged by correction: ${path}`);
    }
  }

  // The frozen correction budget (ADR 0024): the actual fix size, measured
  // between the correction-start blob snapshot and the validated files, must
  // fit the budget derived at start. Legacy reviews carry no budget and skip
  // this entirely; the context-lines guard below still applies to every
  // review, because it bounds a different thing (what the validator reads).
  let correctionActualLines: number | undefined;
  if (review.correctionBudget !== undefined) {
    // A changed path without a measurement is never counted as zero: the
    // budget is only meaningful when every changed cited file was measured
    // against the correction-start snapshot, so absence fails closed here
    // instead of silently fitting any rewrite inside the budget.
    let actual = 0;
    for (const path of changed) {
      const measured = correctionLinesByPath?.[path];
      if (measured === undefined) {
        throw new Error(`correction actual lines were not measured for changed path: ${path}`);
      }
      actual += measured;
    }
    if (actual > review.correctionBudget) {
      throw new CorrectionBudgetExceededError(actual, review.correctionBudget, [...changed]);
    }
    correctionActualLines = actual;
  }

  // The evidence is never truncated, so the lines the validator would have to
  // read are a hard budget: a deleted file contributes nothing to read.
  let correctionContextLines = 0;
  for (const path of changed) {
    correctionContextLines += recapturedByPath.get(path)?.lineCount ?? 0;
  }
  if (correctionContextLines > MAX_CORRECTION_CONTEXT_LINES) {
    throw new CorrectionContextExceededError(correctionContextLines, MAX_CORRECTION_CONTEXT_LINES, changed);
  }

  // The unaddressed-blocker guard above already threw for every blocker that
  // is neither refuted nor addressed, so the recomputed verdict can only be
  // approved here: there is no changes_requested arm left to reach.
  const verdict: ReviewVerdict = 'approved';
  const addressedCount = review.findings.filter(
    (finding) => finding.severity === 'blocker' && finding.refutedBy === undefined && finding.addressedBy !== undefined,
  ).length;
  const event = appendEvidenceEvent(evidence, {
    kind: 'correction_validated',
    at: now,
    verdict,
    findingsCount: review.findings.length,
    diffSha256: recaptured.diffSha256,
    addressedCount,
  });
  const { acknowledgedAt: _acknowledgedAt, ackBy: _ackBy, ...withoutAck } = cloneReview(review);
  return {
    ...withoutAck,
    diffSha256: recaptured.diffSha256,
    filesChanged: validatedFiles.map((file) => file.path),
    frozenFiles: validatedFiles,
    findings: review.findings.map((finding) => ({ ...finding })),
    evidence: [...evidence, event],
    status: 'verdict_ready',
    verdict,
    ...(correctionActualLines !== undefined ? { correctionActualLines } : {}),
    updatedAt: now,
  };
}

export function acknowledgeReview(review: Review, input: { now: string; by?: string }): Review {
  if (review.status !== 'verdict_ready') {
    throw new Error(`cannot acknowledge a ${review.status} review`);
  }
  let ackBy: string | undefined;
  if (input.by !== undefined) {
    if (typeof input.by !== 'string' || input.by.trim().length === 0 || input.by.trim().length > 200) {
      throw new Error('invalid review acknowledgement: by must be at most 200 characters');
    }
    ackBy = input.by.trim();
  }
  // Verify the chain against the stored fields before trusting the stored
  // verdict: a tampered findings/verdict edit must report as a broken chain.
  const evidence = evidenceForTransition(review);
  if (review.verdict !== 'approved') {
    throw new Error('cannot acknowledge a changes_requested review: only an approved verdict can burn authority');
  }
  const event = appendEvidenceEvent(evidence, {
    kind: 'acknowledged',
    at: input.now,
    ...(ackBy !== undefined ? { ackBy } : {}),
    verdict: review.verdict,
    diffSha256: review.diffSha256,
  });
  const lineageId = review.lineageId ?? review.id;
  const receipt: ReviewReceipt = {
    id: receiptIdFor(review, input.now),
    verdict: review.verdict,
    acknowledgedAt: input.now,
    diffSha256: review.diffSha256,
    lineageId,
  };
  return {
    ...cloneReview(review),
    status: 'acknowledged',
    acknowledgedAt: input.now,
    ...(ackBy !== undefined ? { ackBy } : {}),
    receipt,
    evidence: [...evidence, event],
    updatedAt: input.now,
  };
}

/**
 * Shared release-input normalization for abandon/invalidate: the reason is
 * always required (trimmed, 1..2000 characters) because a release without a
 * stated cause is indistinguishable from a lost review; `by` is optional and
 * a whitespace-only value normalizes to absent, mirroring how an omitted
 * `by` behaves on acknowledgement.
 */
function normalizeReleaseInput(
  verb: 'abandon' | 'invalidate',
  input: { reason: string; by?: string },
): { reason: string; by?: string } {
  if (typeof input.reason !== 'string' || input.reason.trim().length === 0 || input.reason.trim().length > 2000) {
    throw new Error(`invalid review ${verb}: reason must be 1..2000 trimmed characters`);
  }
  let by: string | undefined;
  if (input.by !== undefined) {
    if (typeof input.by !== 'string') {
      throw new Error(`invalid review ${verb}: by must be at most 200 characters`);
    }
    const trimmed = input.by.trim();
    if (trimmed.length > 200) {
      throw new Error(`invalid review ${verb}: by must be at most 200 characters`);
    }
    by = trimmed.length > 0 ? trimmed : undefined;
  }
  return { reason: input.reason.trim(), by };
}

/**
 * Release a stuck review without touching any approved receipt: abandoning
 * is allowed from capturing, verdict_ready and correcting — the states a
 * review can be stranded in — and is refused from every terminal status, so
 * an acknowledged review (and its receipt) can never be released after the
 * fact. Captured findings stay in place as history; only the status and the
 * terminal evidence event change, and neither a verdict nor a receipt is
 * ever set here. `invalidateReview` is the lighter verb for the pristine
 * case where nothing was admitted yet.
 */
export function abandonReview(review: Review, input: { reason: string; by?: string; now: string }): Review {
  if (review.status !== 'capturing' && review.status !== 'verdict_ready' && review.status !== 'correcting') {
    throw new Error(`cannot abandon a ${review.status} review`);
  }
  const { reason, by } = normalizeReleaseInput('abandon', input);
  const evidence = evidenceForTransition(review);
  const event = appendEvidenceEvent(evidence, {
    kind: 'abandoned',
    at: input.now,
    abandonReason: reason,
    ...(by !== undefined ? { abandonBy: by } : {}),
  });
  return {
    ...cloneReview(review),
    status: 'abandoned',
    abandonedAt: input.now,
    abandonReason: reason,
    ...(by !== undefined ? { abandonedBy: by } : {}),
    evidence: [...evidence, event],
    updatedAt: input.now,
  };
}

/**
 * Invalidate a review that never got going. Pristine — the only state this
 * lite model admits here — means still capturing, zero captured findings and
 * an evidence chain holding only the started event (an empty legacy chain
 * counts, because the transition rebuilds it to exactly that before
 * appending). Anything else refuses with a `pristine` message: once findings
 * were captured, abandoning is the honest verb, because invalidation must
 * never pretend admitted evidence does not exist.
 */
export function invalidateReview(review: Review, input: { reason: string; by?: string; now: string }): Review {
  const evidence = review.evidence ?? [];
  const pristine =
    review.status === 'capturing' &&
    review.findings.length === 0 &&
    (evidence.length === 0 || (evidence.length === 1 && evidence[0].kind === 'started'));
  if (!pristine) {
    throw new Error(
      'cannot invalidate a non-pristine review: invalidate requires a pristine capturing review with no findings captured',
    );
  }
  const { reason, by } = normalizeReleaseInput('invalidate', input);
  const chain = evidenceForTransition(review);
  const event = appendEvidenceEvent(chain, {
    kind: 'invalidated',
    at: input.now,
    invalidateReason: reason,
    ...(by !== undefined ? { invalidateBy: by } : {}),
  });
  return {
    ...cloneReview(review),
    status: 'invalidated',
    invalidatedAt: input.now,
    invalidateReason: reason,
    ...(by !== undefined ? { invalidatedBy: by } : {}),
    evidence: [...chain, event],
    updatedAt: input.now,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateEvidenceEvents(
  value: unknown,
  fail: (reason: string) => Error,
): ReviewEvidenceEvent[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw fail('evidence must be an array');
  return value.map((entry, index) => {
    const at = `evidence[${index}]`;
    if (!isRecord(entry)) throw fail(`${at} must be an object`);
    if (typeof entry.seq !== 'number' || !Number.isInteger(entry.seq) || entry.seq !== index) {
      throw fail(`${at}.seq must equal its index`);
    }
    if (typeof entry.kind !== 'string' || !REVIEW_EVIDENCE_KINDS.includes(entry.kind as ReviewEvidenceKind)) {
      throw fail(`${at}.kind is invalid`);
    }
    if (typeof entry.at !== 'string' || entry.at.length === 0) {
      throw fail(`${at}.at must be a non-empty string`);
    }
    if (typeof entry.prevHash !== 'string' || !SHA256_RE.test(entry.prevHash)) {
      throw fail(`${at}.prevHash must be a 64-character hex digest`);
    }
    if (typeof entry.hash !== 'string' || !SHA256_RE.test(entry.hash)) {
      throw fail(`${at}.hash must be a 64-character hex digest`);
    }
    if (
      entry.findingIndex !== undefined &&
      (typeof entry.findingIndex !== 'number' || !Number.isInteger(entry.findingIndex) || entry.findingIndex < 0)
    ) {
      throw fail(`${at}.findingIndex must be a non-negative integer`);
    }
    if (entry.lens !== undefined && (typeof entry.lens !== 'string' || !REVIEW_LENSES.includes(entry.lens as ReviewLens))) {
      throw fail(`${at}.lens is invalid`);
    }
    if (
      entry.severity !== undefined &&
      (typeof entry.severity !== 'string' || !FINDING_SEVERITIES.includes(entry.severity as FindingSeverity))
    ) {
      throw fail(`${at}.severity is invalid`);
    }
    if (entry.path !== undefined) {
      if (
        typeof entry.path !== 'string' ||
        entry.path.trim().length === 0 ||
        entry.path.startsWith('/') ||
        entry.path.includes('\\') ||
        entry.path.split('/').includes('..')
      ) {
        throw fail(`${at}.path must be a relative path with no leading /, no backslash and no .. segments`);
      }
    }
    if (entry.line !== undefined && (typeof entry.line !== 'number' || !Number.isInteger(entry.line) || entry.line < 1)) {
      throw fail(`${at}.line must be an integer >= 1`);
    }
    let message: string | undefined;
    if (entry.message !== undefined) {
      if (typeof entry.message !== 'string') throw fail(`${at}.message must be a string of 1..2000 trimmed characters`);
      message = entry.message.trim();
      if (message.length < 1 || message.length > 2000) {
        throw fail(`${at}.message must be a string of 1..2000 trimmed characters`);
      }
    }
    if (entry.verdict !== undefined && (typeof entry.verdict !== 'string' || !REVIEW_VERDICTS.includes(entry.verdict as ReviewVerdict))) {
      throw fail(`${at}.verdict is invalid`);
    }
    if (
      entry.findingsCount !== undefined &&
      (typeof entry.findingsCount !== 'number' || !Number.isInteger(entry.findingsCount) || entry.findingsCount < 0)
    ) {
      throw fail(`${at}.findingsCount must be a non-negative integer`);
    }
    if (entry.diffSha256 !== undefined && (typeof entry.diffSha256 !== 'string' || !SHA256_RE.test(entry.diffSha256))) {
      throw fail(`${at}.diffSha256 must be a 64-character hex digest`);
    }
    if (
      entry.addressedCount !== undefined &&
      (typeof entry.addressedCount !== 'number' || !Number.isInteger(entry.addressedCount) || entry.addressedCount < 0)
    ) {
      throw fail(`${at}.addressedCount must be a non-negative integer`);
    }
    if (entry.riskTier !== undefined && (typeof entry.riskTier !== 'string' || !RISK_TIERS.includes(entry.riskTier as RiskTier))) {
      throw fail(`${at}.riskTier is invalid`);
    }
    if (entry.selectedLenses !== undefined) {
      if (
        !Array.isArray(entry.selectedLenses) ||
        entry.selectedLenses.some((lens) => typeof lens !== 'string' || !REVIEW_LENSES.includes(lens as ReviewLens))
      ) {
        throw fail(`${at}.selectedLenses must be an array of valid lenses`);
      }
      const canonical = REVIEW_LENSES.filter((lens) => (entry.selectedLenses as string[]).includes(lens));
      if (
        canonical.length !== entry.selectedLenses.length ||
        canonical.some((lens, lensIndex) => lens !== (entry.selectedLenses as string[])[lensIndex])
      ) {
        throw fail(`${at}.selectedLenses must be in canonical order with no repeats`);
      }
    }
    if (
      entry.lensSelectionReason !== undefined &&
      (typeof entry.lensSelectionReason !== 'string' ||
        entry.lensSelectionReason.trim().length < 1 ||
        entry.lensSelectionReason.trim().length > LENS_SELECTION_REASON_MAX)
    ) {
      throw fail(`${at}.lensSelectionReason must be a string of 1..500 trimmed characters`);
    }
    for (const field of ['originalChangedLines', 'correctionBudget'] as const) {
      const fieldValue = entry[field];
      if (
        fieldValue !== undefined &&
        (typeof fieldValue !== 'number' || !Number.isInteger(fieldValue) || fieldValue < 0)
      ) {
        throw fail(`${at}.${field} must be a non-negative integer`);
      }
    }
    if (entry.correctionBudgetPolicy !== undefined && entry.correctionBudgetPolicy !== CORRECTION_BUDGET_POLICY) {
      throw fail(`${at}.correctionBudgetPolicy must be "${CORRECTION_BUDGET_POLICY}"`);
    }
    for (const field of ['artifactDigest', 'refutationDigest'] as const) {
      const fieldValue = entry[field];
      if (fieldValue !== undefined && (typeof fieldValue !== 'string' || !/^[0-9a-f]{64}$/.test(fieldValue))) {
        throw fail(`${at}.${field} must be a 64-character hex digest`);
      }
    }
    for (const field of ['attestedBy', 'ackBy', 'abandonBy', 'invalidateBy'] as const) {
      const fieldValue = entry[field];
      if (fieldValue !== undefined && (typeof fieldValue !== 'string' || fieldValue.trim().length > 200)) {
        throw fail(`${at}.${field} must be at most 200 characters`);
      }
    }
    for (const field of ['abandonReason', 'invalidateReason'] as const) {
      const fieldValue = entry[field];
      if (
        fieldValue !== undefined &&
        (typeof fieldValue !== 'string' || fieldValue.trim().length < 1 || fieldValue.trim().length > 2000)
      ) {
        throw fail(`${at}.${field} must be a string of 1..2000 trimmed characters`);
      }
    }
    // Recovery lives only on the started event; its own-lineage/budget binding
    // is checked by validateReviewShape once the budget is parsed, so here
    // only the shape and internal accounting rules apply.
    let recovery: RecoveryProvenance | undefined;
    if (entry.recovery !== undefined) {
      if (entry.kind !== 'started') throw fail(`${at}.recovery is only valid on the started event`);
      recovery = normalizeRecoveryProvenance(entry.recovery, null, null, (reason) => fail(`${at}.${reason}`));
    }
    // The frozen policy binding (ADR 0028) lives only on the started event;
    // content without its hash is a shape error, and a hash alone is the
    // readable historical shape.
    if (
      entry.policyHash !== undefined &&
      (typeof entry.policyHash !== 'string' || !POLICY_HASH_RE.test(entry.policyHash))
    ) {
      throw fail(`${at}.policyHash must be a 64-character lowercase hex digest`);
    }
    if (
      entry.frozenPolicyContent !== undefined &&
      (typeof entry.frozenPolicyContent !== 'string' || entry.frozenPolicyContent.length > FROZEN_POLICY_CONTENT_MAX_CHARS)
    ) {
      throw fail(`${at}.frozenPolicyContent must be a string of at most ${FROZEN_POLICY_CONTENT_MAX_CHARS} characters`);
    }
    if (entry.frozenPolicyContent !== undefined && entry.policyHash === undefined) {
      throw fail(`${at}.frozenPolicyContent requires policyHash`);
    }
    if (
      (entry.policyHash !== undefined || entry.frozenPolicyContent !== undefined) &&
      entry.kind !== 'started'
    ) {
      throw fail(`${at}.policyHash and frozenPolicyContent are only valid on the started event`);
    }
    // The lineage generation (ADR 0030) lives only on the started event and
    // must be a positive integer when present.
    if (
      entry.generation !== undefined &&
      (typeof entry.generation !== 'number' || !Number.isInteger(entry.generation) || entry.generation < 1)
    ) {
      throw fail(`${at}.generation must be a positive integer`);
    }
    if (entry.generation !== undefined && entry.kind !== 'started') {
      throw fail(`${at}.generation is only valid on the started event`);
    }
    return {
      seq: entry.seq,
      kind: entry.kind as ReviewEvidenceKind,
      at: entry.at,
      prevHash: entry.prevHash,
      ...(entry.findingIndex !== undefined ? { findingIndex: entry.findingIndex as number } : {}),
      ...(entry.lens !== undefined ? { lens: entry.lens as ReviewLens } : {}),
      ...(entry.severity !== undefined ? { severity: entry.severity as FindingSeverity } : {}),
      ...(entry.path !== undefined ? { path: entry.path as string } : {}),
      ...(entry.line !== undefined ? { line: entry.line as number } : {}),
      ...(entry.attestedBy !== undefined ? { attestedBy: entry.attestedBy as string } : {}),
      ...(message !== undefined ? { message } : {}),
      ...(entry.verdict !== undefined ? { verdict: entry.verdict as ReviewVerdict } : {}),
      ...(entry.findingsCount !== undefined ? { findingsCount: entry.findingsCount as number } : {}),
      ...(entry.diffSha256 !== undefined ? { diffSha256: entry.diffSha256 as string } : {}),
      ...(entry.ackBy !== undefined ? { ackBy: entry.ackBy as string } : {}),
      ...(entry.abandonBy !== undefined ? { abandonBy: entry.abandonBy as string } : {}),
      ...(entry.abandonReason !== undefined ? { abandonReason: (entry.abandonReason as string).trim() } : {}),
      ...(entry.invalidateBy !== undefined ? { invalidateBy: entry.invalidateBy as string } : {}),
      ...(entry.invalidateReason !== undefined ? { invalidateReason: (entry.invalidateReason as string).trim() } : {}),
      ...(entry.addressedCount !== undefined ? { addressedCount: entry.addressedCount as number } : {}),
      ...(entry.riskTier !== undefined ? { riskTier: entry.riskTier as RiskTier } : {}),
      ...(entry.selectedLenses !== undefined ? { selectedLenses: [...(entry.selectedLenses as ReviewLens[])] } : {}),
      ...(entry.lensSelectionReason !== undefined
        ? { lensSelectionReason: (entry.lensSelectionReason as string).trim() }
        : {}),
      ...(entry.agentEscalation !== undefined
        ? {
            agentEscalation: normalizeAgentEscalation(
              entry.agentEscalation as AgentEscalation,
              (reason) => fail(`${at}.${reason}`),
            ),
          }
        : {}),
      ...(entry.originalChangedLines !== undefined ? { originalChangedLines: entry.originalChangedLines as number } : {}),
      ...(entry.correctionBudget !== undefined ? { correctionBudget: entry.correctionBudget as number } : {}),
      ...(entry.correctionBudgetPolicy !== undefined
        ? { correctionBudgetPolicy: entry.correctionBudgetPolicy as string }
        : {}),
      ...(entry.artifactDigest !== undefined ? { artifactDigest: entry.artifactDigest as string } : {}),
      ...(entry.refutationDigest !== undefined ? { refutationDigest: entry.refutationDigest as string } : {}),
      ...(recovery !== undefined ? { recovery } : {}),
      ...(entry.policyHash !== undefined ? { policyHash: entry.policyHash as string } : {}),
      ...(entry.frozenPolicyContent !== undefined
        ? { frozenPolicyContent: entry.frozenPolicyContent as string }
        : {}),
      ...(entry.generation !== undefined ? { generation: entry.generation as number } : {}),
      hash: entry.hash,
    };
  });
}

function validateRisk(value: unknown, fail: (reason: string) => Error): ReviewRisk | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw fail('risk must be an object');
  if (typeof value.tier !== 'string' || !RISK_TIERS.includes(value.tier as RiskTier)) throw fail('risk.tier is invalid');
  const tier = value.tier as RiskTier;
  if (!Array.isArray(value.reasons) || value.reasons.some((reason) => typeof reason !== 'string' || reason.trim().length === 0)) {
    throw fail('risk.reasons must be an array of non-empty strings');
  }
  const reasons = value.reasons as string[];
  const canonicalReasons = [...new Set(reasons)].sort();
  if (reasons.length !== canonicalReasons.length || reasons.some((reason, index) => reason !== canonicalReasons[index])) {
    throw fail('risk.reasons must be sorted and unique');
  }
  if (
    !Array.isArray(value.requiredLenses) ||
    value.requiredLenses.some((lens) => typeof lens !== 'string' || !REVIEW_LENSES.includes(lens as ReviewLens))
  ) {
    throw fail('risk.requiredLenses must be an array of valid lenses');
  }
  const requiredLenses = value.requiredLenses as ReviewLens[];
  const expected = requiredLensesForTier(tier);
  // A medium review frozen before the default focus changed carries the
  // historical ['risk'] plan: it stays valid and is preserved verbatim.
  const legacyMedium = tier === 'medium' && requiredLenses.length === 1 && requiredLenses[0] === 'risk';
  if (
    !legacyMedium &&
    (requiredLenses.length !== expected.length || requiredLenses.some((lens, index) => lens !== expected[index]))
  ) {
    throw fail('risk.requiredLenses does not match the tier');
  }
  return { tier, reasons: [...reasons], requiredLenses: [...requiredLenses] };
}

function validateReceipt(value: unknown, fail: (reason: string) => Error): ReviewReceipt | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw fail('receipt must be an object');
  if (typeof value.id !== 'string' || !SHA256_RE.test(value.id)) throw fail('receipt.id must be a 64-character hex digest');
  if (typeof value.verdict !== 'string' || !REVIEW_VERDICTS.includes(value.verdict as ReviewVerdict)) {
    throw fail('receipt.verdict is invalid');
  }
  if (typeof value.acknowledgedAt !== 'string' || value.acknowledgedAt.length === 0) {
    throw fail('receipt.acknowledgedAt must be a non-empty string');
  }
  if (typeof value.diffSha256 !== 'string' || !SHA256_RE.test(value.diffSha256)) {
    throw fail('receipt.diffSha256 must be a 64-character hex digest');
  }
  if (typeof value.lineageId !== 'string' || value.lineageId.trim().length === 0) {
    throw fail('receipt.lineageId must be a non-empty string');
  }
  return {
    id: value.id,
    verdict: value.verdict as ReviewVerdict,
    acknowledgedAt: value.acknowledgedAt,
    diffSha256: value.diffSha256,
    lineageId: value.lineageId,
  };
}

/**
 * Validate a persisted review shape (narrow: field types, enums and the
 * finding rules only — transition rules live in the functions above) and
 * return a normalized clone, or throw `invalid review shape: ...`.
 * project-state.ts duplicates these narrow checks in its parser rather than
 * importing this validator, because Node type-stripping cannot runtime-
 * resolve `./review.js` from `src/` tests; both sides are pinned by tests
 * so the duplicated rules cannot drift apart silently.
 */
export function validateReviewShape(value: unknown): Review {
  const fail = (reason: string): Error => new Error(`invalid review shape: ${reason}`);
  if (!isRecord(value)) throw fail('review must be an object');
  if (typeof value.id !== 'string' || value.id.trim().length === 0) throw fail('id must be a non-empty string');
  if (value.taskId !== undefined && (typeof value.taskId !== 'string' || value.taskId.trim().length === 0)) {
    throw fail('taskId must be a non-empty string');
  }
  if (value.lineageId !== undefined && (typeof value.lineageId !== 'string' || value.lineageId.trim().length === 0)) {
    throw fail('lineageId must be a non-empty string');
  }
  if (value.supersedes !== undefined && (typeof value.supersedes !== 'string' || value.supersedes.trim().length === 0)) {
    throw fail('supersedes must be a non-empty string');
  }
  if (typeof value.baseRef !== 'string' || (value.baseRef.trim().length === 0 && value.baseRef !== '')) throw fail('baseRef must be a string');
  if (typeof value.diffSha256 !== 'string' || !SHA256_RE.test(value.diffSha256)) {
    throw fail('diffSha256 must be a 64-character hex digest');
  }
  if (!Array.isArray(value.filesChanged) || value.filesChanged.some((file) => typeof file !== 'string')) {
    throw fail('filesChanged must be an array of strings');
  }
  const frozenFiles = validateFrozenFiles((value.frozenFiles ?? []) as FrozenFile[], fail);
  const risk = validateRisk(value.risk, fail);
  if (typeof value.status !== 'string' || !REVIEW_STATUSES.includes(value.status as ReviewStatus)) {
    throw fail('status is invalid');
  }
  if (value.verdict !== undefined && (typeof value.verdict !== 'string' || !REVIEW_VERDICTS.includes(value.verdict as ReviewVerdict))) {
    throw fail('verdict is invalid');
  }
  if (typeof value.createdAt !== 'string' || value.createdAt.length === 0) throw fail('createdAt must be a non-empty string');
  if (typeof value.updatedAt !== 'string' || value.updatedAt.length === 0) throw fail('updatedAt must be a non-empty string');
  if (value.acknowledgedAt !== undefined && typeof value.acknowledgedAt !== 'string') throw fail('acknowledgedAt must be a string');
  if (value.ackBy !== undefined && (typeof value.ackBy !== 'string' || value.ackBy.length > 200)) {
    throw fail('ackBy must be a string of at most 200 characters');
  }
  if (value.abandonedAt !== undefined && typeof value.abandonedAt !== 'string') throw fail('abandonedAt must be a string');
  if (value.abandonedBy !== undefined && (typeof value.abandonedBy !== 'string' || value.abandonedBy.length > 200)) {
    throw fail('abandonedBy must be a string of at most 200 characters');
  }
  if (
    value.abandonReason !== undefined &&
    (typeof value.abandonReason !== 'string' || value.abandonReason.trim().length < 1 || value.abandonReason.trim().length > 2000)
  ) {
    throw fail('abandonReason must be a string of 1..2000 trimmed characters');
  }
  if (value.invalidatedAt !== undefined && typeof value.invalidatedAt !== 'string') throw fail('invalidatedAt must be a string');
  if (value.invalidatedBy !== undefined && (typeof value.invalidatedBy !== 'string' || value.invalidatedBy.length > 200)) {
    throw fail('invalidatedBy must be a string of at most 200 characters');
  }
  if (
    value.invalidateReason !== undefined &&
    (typeof value.invalidateReason !== 'string' ||
      value.invalidateReason.trim().length < 1 ||
      value.invalidateReason.trim().length > 2000)
  ) {
    throw fail('invalidateReason must be a string of 1..2000 trimmed characters');
  }
  if (!Array.isArray(value.findings)) throw fail('findings must be an array');
  const findings = value.findings.map((entry, index) => {
    if (!isRecord(entry)) throw fail(`findings[${index}] must be an object`);
    for (const field of ['artifactDigest', 'refutationDigest'] as const) {
      const fieldValue = entry[field];
      if (fieldValue !== undefined && (typeof fieldValue !== 'string' || !/^[0-9a-f]{64}$/.test(fieldValue))) {
        throw fail(`findings[${index}].${field} must be a 64-character hex digest`);
      }
    }
    const finding: Finding = {
      lens: entry.lens as ReviewLens,
      severity: entry.severity as FindingSeverity,
      ...(entry.path !== undefined ? { path: entry.path as string } : {}),
      ...(entry.line !== undefined ? { line: entry.line as number } : {}),
      ...(entry.attestedBy !== undefined ? { attestedBy: entry.attestedBy as string } : {}),
      ...(entry.artifactDigest !== undefined ? { artifactDigest: entry.artifactDigest as string } : {}),
      ...(entry.addressedAt !== undefined ? { addressedAt: entry.addressedAt as string } : {}),
      ...(entry.addressedBy !== undefined ? { addressedBy: entry.addressedBy as string } : {}),
      ...(entry.refutedAt !== undefined ? { refutedAt: entry.refutedAt as string } : {}),
      ...(entry.refutedBy !== undefined ? { refutedBy: entry.refutedBy as string } : {}),
      ...(entry.refutedReason !== undefined ? { refutedReason: entry.refutedReason as string } : {}),
      ...(entry.refutedPath !== undefined ? { refutedPath: entry.refutedPath as string } : {}),
      ...(entry.refutedLine !== undefined ? { refutedLine: entry.refutedLine as number } : {}),
      ...(entry.refutationDigest !== undefined ? { refutationDigest: entry.refutationDigest as string } : {}),
      message: entry.message as string,
      recordedAt: entry.recordedAt as string,
    };
    const { message } = validateFindingFields(finding, (reason) => fail(`findings[${index}]: ${reason}`));
    return { ...finding, message };
  });
  const evidence = validateEvidenceEvents(value.evidence, fail);
  // Risk is minted with its started event: an empty chain beside a stored tier
  // is a hand-edited state, and verification would otherwise rebuild the event
  // from that same tier and agree with itself. Legacy reviews carry neither.
  if (risk !== undefined && evidence.length === 0) throw fail('risk requires an evidence chain');
  // The frozen correction budget triple (ADR 0024), duplicated in
  // project-state.ts and pinned by tests on both sides: a present budget
  // requires its original line count, the floor_two policy, and the exact
  // re-derived value.
  let originalChangedLines: number | undefined;
  if (value.originalChangedLines !== undefined) {
    if (
      typeof value.originalChangedLines !== 'number' ||
      !Number.isInteger(value.originalChangedLines) ||
      value.originalChangedLines < 0
    ) {
      throw fail('originalChangedLines must be a non-negative integer');
    }
    originalChangedLines = value.originalChangedLines;
  }
  let correctionBudget: number | undefined;
  if (value.correctionBudget !== undefined) {
    if (typeof value.correctionBudget !== 'number' || !Number.isInteger(value.correctionBudget) || value.correctionBudget < 0) {
      throw fail('correctionBudget must be a non-negative integer');
    }
    correctionBudget = value.correctionBudget;
  }
  let correctionBudgetPolicy: string | undefined;
  if (value.correctionBudgetPolicy !== undefined) {
    if (value.correctionBudgetPolicy !== CORRECTION_BUDGET_POLICY) {
      throw fail(`correctionBudgetPolicy must be "${CORRECTION_BUDGET_POLICY}"`);
    }
    correctionBudgetPolicy = value.correctionBudgetPolicy as string;
  }
  if (correctionBudget !== undefined) {
    if (originalChangedLines === undefined) throw fail('correctionBudget requires originalChangedLines');
    if (correctionBudgetPolicy !== CORRECTION_BUDGET_POLICY) {
      throw fail(`correctionBudgetPolicy must be "${CORRECTION_BUDGET_POLICY}"`);
    }
    if (correctionBudget !== correctionBudgetFor(originalChangedLines)) {
      throw fail(`correctionBudget must equal the ${CORRECTION_BUDGET_POLICY} correction budget for originalChangedLines`);
    }
    if (evidence.length === 0) throw fail('correctionBudget requires an evidence chain');
  }
  // Frozen recovery provenance (ADR 0027), duplicated in project-state.ts:
  // present only beside a frozen correction budget and an evidence chain, and
  // the stored copy must agree with the started event in both directions.
  let recovery: RecoveryProvenance | undefined;
  if (value.recovery !== undefined) {
    if (correctionBudget === undefined) throw fail('recovery requires correctionBudget');
    if (evidence.length === 0) throw fail('recovery requires an evidence chain');
    recovery = normalizeRecoveryProvenance(value.recovery, value.id as string, correctionBudget, (reason) =>
      fail(reason),
    );
    const startedRecovery = evidence[0].recovery;
    if (
      startedRecovery === undefined ||
      JSON.stringify(cloneRecovery(startedRecovery)) !== JSON.stringify(cloneRecovery(recovery))
    ) {
      throw fail('recovery must agree with the started evidence event');
    }
  } else if (evidence[0]?.recovery !== undefined) {
    throw fail('recovery must agree with the started evidence event');
  }
  // The frozen policy binding (ADR 0028), duplicated in project-state.ts:
  // a lowercase 64-hex hash and content of at most 65536 characters; content
  // without its hash is invalid, a hash alone is the historical shape.
  let policyHash: string | undefined;
  if (value.policyHash !== undefined) {
    if (typeof value.policyHash !== 'string' || !POLICY_HASH_RE.test(value.policyHash)) {
      throw fail('policyHash must be a 64-character lowercase hex digest');
    }
    policyHash = value.policyHash;
  }
  let frozenPolicyContent: string | undefined;
  if (value.frozenPolicyContent !== undefined) {
    if (typeof value.frozenPolicyContent !== 'string' || value.frozenPolicyContent.length > FROZEN_POLICY_CONTENT_MAX_CHARS) {
      throw fail(`frozenPolicyContent must be a string of at most ${FROZEN_POLICY_CONTENT_MAX_CHARS} characters`);
    }
    frozenPolicyContent = value.frozenPolicyContent;
  }
  if (frozenPolicyContent !== undefined && policyHash === undefined) {
    throw fail('frozenPolicyContent requires policyHash');
  }
  // The lineage generation (ADR 0030), duplicated in project-state.ts: a
  // positive integer when present; absent on a legacy review.
  let generation: number | undefined;
  if (value.generation !== undefined) {
    if (typeof value.generation !== 'number' || !Number.isInteger(value.generation) || value.generation < 1) {
      throw fail('generation must be a positive integer');
    }
    generation = value.generation;
  }
  let correctionBaseline: Record<string, string> | undefined;
  if (value.correctionBaseline !== undefined) {
    if (!isRecord(value.correctionBaseline)) throw fail('correctionBaseline must be a record of string to string');
    for (const [path, blob] of Object.entries(value.correctionBaseline)) {
      if (path.length === 0 || path.startsWith('/') || path.split('/').includes('..')) {
        throw fail('correctionBaseline keys must be relative paths with no leading / and no .. segments');
      }
      if (typeof blob !== 'string') throw fail('correctionBaseline must be a record of string to string');
    }
    correctionBaseline = { ...(value.correctionBaseline as Record<string, string>) };
  }
  let correctionActualLines: number | undefined;
  if (value.correctionActualLines !== undefined) {
    if (
      typeof value.correctionActualLines !== 'number' ||
      !Number.isInteger(value.correctionActualLines) ||
      value.correctionActualLines < 0
    ) {
      throw fail('correctionActualLines must be a non-negative integer');
    }
    correctionActualLines = value.correctionActualLines;
  }
  let selectedLenses: ReviewLens[] | undefined;
  if (value.selectedLenses !== undefined) {
    if (
      !Array.isArray(value.selectedLenses) ||
      value.selectedLenses.some((lens) => typeof lens !== 'string' || !REVIEW_LENSES.includes(lens as ReviewLens))
    ) {
      throw fail('selectedLenses must be an array of valid lenses');
    }
    const canonical = REVIEW_LENSES.filter((lens) => (value.selectedLenses as string[]).includes(lens));
    if (
      canonical.length !== value.selectedLenses.length ||
      canonical.some((lens, lensIndex) => lens !== (value.selectedLenses as string[])[lensIndex])
    ) {
      throw fail('selectedLenses must be in canonical order with no repeats');
    }
    selectedLenses = [...(value.selectedLenses as ReviewLens[])];
  }
  let lensSelectionReason: string | undefined;
  if (value.lensSelectionReason !== undefined) {
    if (selectedLenses === undefined) throw fail('lensSelectionReason requires selectedLenses');
    if (
      typeof value.lensSelectionReason !== 'string' ||
      value.lensSelectionReason.trim().length < 1 ||
      value.lensSelectionReason.trim().length > LENS_SELECTION_REASON_MAX
    ) {
      throw fail('lensSelectionReason must be a string of 1..500 trimmed characters');
    }
    lensSelectionReason = value.lensSelectionReason.trim();
  }
  let agentEscalation: AgentEscalation | undefined;
  if (value.agentEscalation !== undefined) {
    agentEscalation = normalizeAgentEscalation(value.agentEscalation as AgentEscalation, (reason) => fail(reason));
    if (risk?.tier !== 'high') {
      throw fail('agentEscalation requires a high risk tier');
    }
    if (evidence.length === 0) throw fail('agentEscalation requires an evidence chain');
  }
  if (selectedLenses !== undefined) {
    const tier = risk?.tier;
    if (tier === 'passive' && selectedLenses.length !== 0) {
      throw fail('selectedLenses must be empty for a passive review');
    }
    if (tier === 'medium' && lensSelectionReason === undefined && selectedLenses.length !== 1) {
      throw fail('selectedLenses must name exactly one lens for a medium review without a reason');
    }
    if (tier === 'high' && lensSelectionReason === undefined && selectedLenses.length !== 4) {
      throw fail('selectedLenses must name all four lenses for a high review without a reason');
    }
    if (tier !== 'passive' && selectedLenses.length === 0) {
      throw fail('selectedLenses must name at least one lens');
    }
    if (evidence.length === 0) throw fail('selectedLenses requires an evidence chain');
  }
  const status = value.status as ReviewStatus;
  if ((status === 'verdict_ready' || status === 'acknowledged') && value.verdict === undefined) {
    throw fail('verdict is required once a review is sealed');
  }
  if (status === 'correcting' && value.verdict !== 'changes_requested') {
    throw fail('correcting review must carry the changes_requested verdict');
  }
  if (status === 'acknowledged' && typeof value.acknowledgedAt !== 'string') {
    throw fail('acknowledgedAt is required once a review is acknowledged');
  }
  if (status === 'abandoned' && typeof value.abandonedAt !== 'string') {
    throw fail('abandonedAt is required once a review is abandoned');
  }
  if (status === 'abandoned' && (typeof value.abandonReason !== 'string' || value.abandonReason.trim().length === 0)) {
    throw fail('abandonReason is required once a review is abandoned');
  }
  if (status === 'invalidated' && typeof value.invalidatedAt !== 'string') {
    throw fail('invalidatedAt is required once a review is invalidated');
  }
  if (status === 'invalidated' && (typeof value.invalidateReason !== 'string' || value.invalidateReason.trim().length === 0)) {
    throw fail('invalidateReason is required once a review is invalidated');
  }
  const receipt = validateReceipt(value.receipt, fail);
  if (receipt !== undefined && status !== 'acknowledged') {
    throw fail('receipt is only valid on an acknowledged review');
  }
  return {
    id: value.id,
    ...(value.taskId !== undefined ? { taskId: value.taskId as string } : {}),
    ...(value.lineageId !== undefined ? { lineageId: value.lineageId as string } : {}),
    ...(value.supersedes !== undefined ? { supersedes: value.supersedes as string } : {}),
    baseRef: value.baseRef,
    diffSha256: value.diffSha256,
    filesChanged: [...(value.filesChanged as string[])],
    frozenFiles,
    findings,
    evidence,
    status,
    ...(value.verdict !== undefined ? { verdict: value.verdict as ReviewVerdict } : {}),
    ...(risk !== undefined ? { risk } : {}),
    ...(selectedLenses !== undefined ? { selectedLenses } : {}),
    ...(lensSelectionReason !== undefined ? { lensSelectionReason } : {}),
    ...(agentEscalation !== undefined ? { agentEscalation } : {}),
    ...(originalChangedLines !== undefined ? { originalChangedLines } : {}),
    ...(correctionBudget !== undefined ? { correctionBudget } : {}),
    ...(correctionBudgetPolicy !== undefined ? { correctionBudgetPolicy } : {}),
    ...(recovery !== undefined ? { recovery } : {}),
    ...(policyHash !== undefined ? { policyHash } : {}),
    ...(frozenPolicyContent !== undefined ? { frozenPolicyContent } : {}),
    ...(generation !== undefined ? { generation } : {}),
    ...(correctionBaseline !== undefined ? { correctionBaseline } : {}),
    ...(correctionActualLines !== undefined ? { correctionActualLines } : {}),
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
    ...(value.acknowledgedAt !== undefined ? { acknowledgedAt: value.acknowledgedAt as string } : {}),
    ...(value.ackBy !== undefined ? { ackBy: value.ackBy as string } : {}),
    ...(value.abandonedAt !== undefined ? { abandonedAt: value.abandonedAt as string } : {}),
    ...(value.abandonedBy !== undefined ? { abandonedBy: value.abandonedBy as string } : {}),
    ...(value.abandonReason !== undefined ? { abandonReason: (value.abandonReason as string).trim() } : {}),
    ...(value.invalidatedAt !== undefined ? { invalidatedAt: value.invalidatedAt as string } : {}),
    ...(value.invalidatedBy !== undefined ? { invalidatedBy: value.invalidatedBy as string } : {}),
    ...(value.invalidateReason !== undefined ? { invalidateReason: (value.invalidateReason as string).trim() } : {}),
    ...(receipt !== undefined ? { receipt } : {}),
  };
}
