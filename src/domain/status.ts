import { createHash } from 'node:crypto';

import type { ReviewModeStatus } from './review-mode.js';
import type {
  Finding,
  FrozenFile,
  Review,
  ReviewEvidenceEvent,
  ReviewLens,
} from './review.js';

/**
 * Review STATUS negotiation (ADR 0025), porting the routing principle of
 * gentle-ai's `ReviewNextTransition` (`internal/cli/review_next_transition.go`):
 * the next transition is the sole negotiated routing decision, derived purely
 * from the current state — execute (the caller runs one complete operation,
 * bound to the current revision), collect (the caller must supply the named
 * inputs), or stop (no command is derived; only, for the correction-budget
 * stops, a continuation naming the release). Their transaction store, CAS
 * token format and provider transports are deliberately not ported.
 *
 * Domain purity: this module imports sibling TYPES only. A runtime sibling
 * import cannot be resolved by Node's type stripping when the src-level tests
 * load this file directly, so the pure helpers it needs from review.ts
 * (`verifyReviewEvidence`, `lensPlanFor`, `capturedLenses`, `revisionFor`)
 * are duplicated below with identical semantics and pinned to the originals
 * by tests/domain/status.test.ts — the same duplication pattern review.ts
 * itself uses for risk.ts.
 */

export type NextTransitionKind = 'execute' | 'collect' | 'stop';

export interface NextTransitionBinding {
  reviewId?: string;
  lineageId?: string;
  diffSha256: string;
  revision: number;
}

export interface NextTransition {
  kind: NextTransitionKind;
  reasonCode: string;
  execute?: { operation: string; binding: NextTransitionBinding };
  collect?: { inputs: { name: string; operation: string; lens?: ReviewLens }[] };
  continuation?: string;
}

export interface TransitionForecastStep {
  operation: string;
  reasonCode: string;
}

export interface ReviewStatusView {
  transition: NextTransition;
  revision: number;
  forecast: { horizon: 'partial' | 'terminal'; steps: TransitionForecastStep[] };
}

export interface NextTransitionInput {
  mode: ReviewModeStatus;
  review?: Review;
  fresh?: { diffSha256: string; filesChangedCount: number };
  correctionBudgetExceeded?: boolean;
  correctionContextExceeded?: boolean;
}

// ---------------------------------------------------------------------------
// Duplicated pure helpers from review.ts (see the purity note above). Keep in
// lockstep with review.ts: canonicalEvidenceHash, correctionBudgetFor,
// canonicalFrozenManifest, artifactSubjectFor, captureArtifactDigest,
// refutationArtifactDigest, lensPlanFor, capturedLenses, revisionFor and
// verifyReviewEvidence.
// ---------------------------------------------------------------------------

const ALL_LENSES: readonly ReviewLens[] = ['risk', 'readability', 'reliability', 'resilience'];
const EVIDENCE_GENESIS = '0'.repeat(64);

function revisionOf(review: Review): number {
  return (review.evidence ?? []).length;
}

function lensPlanOf(review: Review): readonly ReviewLens[] {
  return review.selectedLenses ?? review.risk?.requiredLenses ?? ALL_LENSES;
}

function capturedLensSet(review: Review): Set<ReviewLens> {
  return new Set(review.findings.map((finding) => finding.lens));
}

function correctionBudgetOf(originalChangedLines: number): number {
  const legacy = Math.min(200, Math.ceil(originalChangedLines / 2));
  return originalChangedLines > 0 && legacy < 2 ? 2 : legacy;
}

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
  if (event.recovery !== undefined) {
    payload.recovery = {
      predecessorLineageId: event.recovery.predecessorLineageId,
      predecessorRevision: event.recovery.predecessorRevision,
      disposition: event.recovery.disposition,
      reason: event.recovery.reason,
      actor: event.recovery.actor,
      ...(event.recovery.maintainerAuthorization !== undefined
        ? { maintainerAuthorization: event.recovery.maintainerAuthorization }
        : {}),
      consumedCorrectionAttempts: event.recovery.consumedCorrectionAttempts,
      consumedCorrectionLines: event.recovery.consumedCorrectionLines,
      ...(event.recovery.evidenceRefs !== undefined ? { evidenceRefs: [...event.recovery.evidenceRefs] } : {}),
    };
  }
  if (event.policyHash !== undefined) payload.policyHash = event.policyHash;
  if (event.frozenPolicyContent !== undefined) payload.frozenPolicyContent = event.frozenPolicyContent;
  if (event.generation !== undefined) payload.generation = event.generation;
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

/**
 * The STATUS copy of review.ts `hashEvidenceEvent` (see the purity note
 * above): the canonical evidence hash over the named payload fields,
 * ignoring the stored `.hash`. Duplicated because a runtime sibling import
 * cannot be resolved by Node's type stripping in the src-level tests;
 * tests/domain/verifier-parity.test.ts pins this copy to the original.
 */
export function hashStatusEvidenceEvent(event: ReviewEvidenceEvent): string {
  return canonicalEvidenceHash(event);
}

function canonicalFrozenManifest(files: readonly FrozenFile[]): string {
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

type ArtifactRole = 'capture' | 'refute';

function artifactSubjectOf(review: Review, lens: ReviewLens, role: ArtifactRole): string {
  const payload: Record<string, unknown> = {
    reviewId: review.id,
    diffSha256: review.diffSha256,
    manifest: canonicalFrozenManifest(review.frozenFiles ?? []),
    lens,
    role,
  };
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

function captureArtifactDigestOf(review: Review, finding: Finding): string {
  const payload: Record<string, unknown> = {
    subject: artifactSubjectOf(review, finding.lens, 'capture'),
    lens: finding.lens,
    severity: finding.severity,
    ...(finding.path !== undefined ? { path: finding.path } : {}),
    ...(finding.line !== undefined ? { line: finding.line } : {}),
    message: typeof finding.message === 'string' ? finding.message.trim() : finding.message,
    ...(finding.attestedBy !== undefined ? { attestedBy: finding.attestedBy } : {}),
  };
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

function refutationArtifactDigestOf(
  review: Review,
  findingIndex: number,
  input: { by: string; reason: string; path?: string; line?: number },
): string {
  const finding = review.findings[findingIndex];
  const payload: Record<string, unknown> = {
    subject: artifactSubjectOf(review, finding.lens, 'refute'),
    findingIndex,
    by: typeof input.by === 'string' ? input.by.trim() : input.by,
    reason: typeof input.reason === 'string' ? input.reason.trim() : input.reason,
    ...(input.path !== undefined ? { path: input.path } : {}),
    ...(input.line !== undefined ? { line: input.line } : {}),
  };
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

/** Deep copy of recovery provenance in fixed key order, mirroring review.ts cloneRecovery. */
function cloneRecoveryOf(recovery: Review['recovery']): NonNullable<Review['recovery']> {
  const value = recovery!;
  return {
    predecessorLineageId: value.predecessorLineageId,
    predecessorRevision: value.predecessorRevision,
    disposition: value.disposition,
    reason: value.reason,
    actor: value.actor,
    ...(value.maintainerAuthorization !== undefined
      ? { maintainerAuthorization: value.maintainerAuthorization }
      : {}),
    consumedCorrectionAttempts: value.consumedCorrectionAttempts,
    consumedCorrectionLines: value.consumedCorrectionLines,
    ...(value.evidenceRefs !== undefined ? { evidenceRefs: [...value.evidenceRefs] } : {}),
  };
}

/**
 * Recovery provenance shape, mirroring review.ts validateRecoveryProvenance
 * (ADR 0027): predecessor differs from the successor, bounded reason/actor,
 * escalated requires maintainer authorization, evidence refs escalated-only,
 * attempts 0..1 with lines bounded by the successor budget, zero attempts
 * spend zero lines, and only scope_changed preserves a consumed attempt.
 */
function recoveryIsValid(
  recovery: NonNullable<Review['recovery']>,
  ownId: string,
  successorBudget: number,
): boolean {
  if (typeof recovery.predecessorLineageId !== 'string' || recovery.predecessorLineageId.trim().length === 0) {
    return false;
  }
  if (recovery.predecessorLineageId === ownId) return false;
  if (!Number.isInteger(recovery.predecessorRevision) || recovery.predecessorRevision < 0) return false;
  if (recovery.disposition !== 'scope_changed' && recovery.disposition !== 'invalidated' && recovery.disposition !== 'escalated') {
    return false;
  }
  const reason = typeof recovery.reason === 'string' ? recovery.reason.trim() : '';
  if (reason.length === 0 || new TextEncoder().encode(reason).length > 500) return false;
  const actor = typeof recovery.actor === 'string' ? recovery.actor.trim() : '';
  if (actor.length === 0 || actor.length > 200) return false;
  let maintainerAuthorization: string | undefined;
  if (recovery.maintainerAuthorization !== undefined) {
    const trimmed = typeof recovery.maintainerAuthorization === 'string' ? recovery.maintainerAuthorization.trim() : '';
    if (
      recovery.disposition !== 'escalated' ||
      trimmed.length === 0 ||
      new TextEncoder().encode(trimmed).length > 500
    ) {
      return false;
    }
    maintainerAuthorization = trimmed;
  }
  if (recovery.disposition === 'escalated' && maintainerAuthorization === undefined) return false;
  if (recovery.evidenceRefs !== undefined) {
    if (
      recovery.disposition !== 'escalated' ||
      !Array.isArray(recovery.evidenceRefs) ||
      recovery.evidenceRefs.length === 0 ||
      recovery.evidenceRefs.some((ref) => typeof ref !== 'string' || !/^[0-9a-f]{64}$/.test(ref))
    ) {
      return false;
    }
  }
  if (!Number.isInteger(recovery.consumedCorrectionAttempts) || recovery.consumedCorrectionAttempts < 0 || recovery.consumedCorrectionAttempts > 1) {
    return false;
  }
  if (!Number.isInteger(recovery.consumedCorrectionLines) || recovery.consumedCorrectionLines < 0 || recovery.consumedCorrectionLines > successorBudget) {
    return false;
  }
  if (recovery.consumedCorrectionAttempts === 0 && recovery.consumedCorrectionLines !== 0) return false;
  if (recovery.consumedCorrectionAttempts > 0 && recovery.disposition !== 'scope_changed') return false;
  return true;
}

/**
 * Evidence verification, duplicated from review.ts `verifyReviewEvidence`
 * (see the purity note above): hash-chain integrity plus agreement between
 * the chain and the stored fields, so a hand edit anywhere fails closed.
 */
function verifyEvidence(review: Review): boolean {
  const evidence = review.evidence ?? [];
  if (!Array.isArray(evidence) || evidence.length === 0) {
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
    const expectedPrevHash = index === 0 ? EVIDENCE_GENESIS : evidence[index - 1].hash;
    if (event.prevHash !== expectedPrevHash) return false;
    if (event.hash !== canonicalEvidenceHash(event)) return false;
  }
  if (evidence[0].kind !== 'started') return false;
  const startedEvent = evidence[0];
  if (startedEvent.at !== review.createdAt) return false;
  if (startedEvent.riskTier !== undefined) {
    if (review.risk === undefined || review.risk.tier !== startedEvent.riskTier) return false;
  }
  if (review.risk !== undefined && startedEvent.riskTier !== review.risk.tier) return false;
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
  if (review.correctionBudgetPolicy !== undefined && review.correctionBudgetPolicy !== 'floor_two') {
    return false;
  }
  if (review.correctionBudget !== undefined) {
    if (review.originalChangedLines === undefined) return false;
    if (review.correctionBudgetPolicy !== 'floor_two') return false;
    if (review.correctionBudget !== correctionBudgetOf(review.originalChangedLines)) return false;
  }
  // Recovery provenance (ADR 0027) and the frozen policy binding (ADR 0028),
  // duplicated from review.ts verifyReviewEvidence: both-directions agreement
  // with the started event, started-only placement, recovery revalidation
  // against the stored successor, and policy hash re-derivation from content.
  if (evidence.slice(1).some((event) => event.recovery !== undefined)) return false;
  if (startedEvent.recovery !== undefined || review.recovery !== undefined) {
    if (startedEvent.recovery === undefined || review.recovery === undefined) return false;
    if (JSON.stringify(cloneRecoveryOf(startedEvent.recovery)) !== JSON.stringify(cloneRecoveryOf(review.recovery))) {
      return false;
    }
    if (review.correctionBudget === undefined) return false;
    if (!recoveryIsValid(review.recovery, review.id, review.correctionBudget)) return false;
  }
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
    if (createHash('sha256').update(review.frozenPolicyContent).digest('hex') !== review.policyHash) return false;
  }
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
    if ((finding.artifactDigest === undefined) !== (event.artifactDigest === undefined)) return false;
    if (finding.artifactDigest !== undefined) {
      if (finding.artifactDigest !== event.artifactDigest) return false;
      if (recomputeArtifactBinding) {
        const { artifactDigest: _findingDigest, refutationDigest: _findingRefutationDigest, ...withoutDigests } = finding;
        if (finding.artifactDigest !== captureArtifactDigestOf(review, withoutDigests)) return false;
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
  for (let index = 0; index < findings.length; index += 1) {
    const finding = findings[index];
    const refutedEvent = refutedEvents.find((candidate) => candidate.findingIndex === index);
    if ((finding.refutationDigest === undefined) !== (refutedEvent?.refutationDigest === undefined)) return false;
    if (finding.refutationDigest !== undefined) {
      if (finding.refutationDigest !== refutedEvent?.refutationDigest) return false;
      if (recomputeArtifactBinding) {
        if (finding.refutedBy === undefined || finding.refutedReason === undefined) return false;
        const expected = refutationArtifactDigestOf(review, index, {
          by: finding.refutedBy,
          reason: finding.refutedReason,
          ...(finding.refutedPath !== undefined ? { path: finding.refutedPath } : {}),
          ...(finding.refutedLine !== undefined ? { line: finding.refutedLine } : {}),
        });
        if (finding.refutationDigest !== expected) return false;
      }
    }
  }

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
    if (sealedEvent || correctionStartedEvent || findingEvents.length > 0) return false;
    if (invalidatedEvent.invalidateBy !== review.invalidatedBy) return false;
    if (invalidatedEvent.invalidateReason !== review.invalidateReason) return false;
    if (invalidatedEvent.at !== review.invalidatedAt) return false;
  }
  if (review.status === 'invalidated' && !invalidatedEvent) return false;
  return true;
}

// ---------------------------------------------------------------------------
// The negotiation itself.
// ---------------------------------------------------------------------------

function bindingFor(review: Review): NextTransitionBinding {
  return {
    reviewId: review.id,
    lineageId: review.lineageId ?? review.supersedes ?? review.id,
    diffSha256: review.diffSha256,
    revision: revisionOf(review),
  };
}

function executeTransition(
  reasonCode: string,
  operation: string,
  binding: NextTransitionBinding,
): NextTransition {
  return { kind: 'execute', reasonCode, execute: { operation, binding } };
}

function stopTransition(reasonCode: string, continuation?: string): NextTransition {
  return continuation === undefined
    ? { kind: 'stop', reasonCode }
    : { kind: 'stop', reasonCode, continuation };
}

function hasUnaddressedBlocker(review: Review): boolean {
  return review.findings.some(
    (finding) =>
      finding.severity === 'blocker' && finding.refutedBy === undefined && finding.addressedBy === undefined,
  );
}

const CORRECTION_RELEASE =
  'abandon this review with review_abandon and review the change as smaller candidates';

/**
 * Derive the sole next transition from the current state. Rules run in order;
 * for an existing review the evidence gate runs first (mirroring gentle-ai's
 * `captured_artifacts_unverifiable`), and the review mode switch never stops
 * derivation for an in-flight review — it only blocks fresh starts (ADR 0016).
 */
export function nextTransitionFor(input: NextTransitionInput): NextTransition {
  const { review } = input;
  if (review !== undefined) {
    if (!verifyEvidence(review)) return stopTransition('captured_artifacts_unverifiable');
    switch (review.status) {
      case 'abandoned':
        return stopTransition('review_abandoned');
      case 'invalidated':
        return stopTransition('review_invalidated');
      case 'acknowledged':
        return stopTransition('target_already_acknowledged');
      case 'capturing': {
        const captured = capturedLensSet(review);
        const missing = lensPlanOf(review).filter((lens) => !captured.has(lens));
        if (missing.length > 0) {
          return {
            kind: 'collect',
            reasonCode: 'lens_capture_required',
            collect: {
              inputs: missing.map((lens) => ({
                name: `capture_${lens}`,
                operation: 'review.capture',
                lens,
              })),
            },
          };
        }
        return executeTransition('capture_complete_seal_required', 'review.seal', bindingFor(review));
      }
      case 'verdict_ready':
        if (review.verdict === 'approved') {
          return executeTransition('approved_acknowledgement_required', 'review.ack', bindingFor(review));
        }
        return executeTransition('correction_required', 'review.correction_start', bindingFor(review));
      case 'correcting': {
        if (hasUnaddressedBlocker(review)) {
          return executeTransition('correction_addressing_required', 'review.finding_addressed', bindingFor(review));
        }
        if (input.correctionBudgetExceeded === true) {
          return stopTransition('correction_budget_exceeded', CORRECTION_RELEASE);
        }
        if (input.correctionContextExceeded === true) {
          return stopTransition('correction_context_budget_exceeded', CORRECTION_RELEASE);
        }
        return executeTransition('correction_validation_required', 'review.correction_validate', bindingFor(review));
      }
    }
  }

  // No existing review: a fresh candidate. Mode off stops derivation here and
  // only here — starting is the one act the switch gates.
  if (input.mode.effective === 'off') {
    return stopTransition(
      'review_mode_disabled',
      'run `gentle-mcp review-mode enable` to re-enable review before starting',
    );
  }
  if (input.fresh === undefined || input.fresh.filesChangedCount === 0) {
    return stopTransition('empty_candidate_scope');
  }
  return executeTransition('fresh_target_ready', 'review.start', {
    diffSha256: input.fresh.diffSha256,
    revision: 0,
  });
}

/**
 * The happy-path remaining steps from the same state machine — a derivation,
 * not a simulation: no future captures are predicted, each step is the
 * transition this machine would derive once the current one completes on the
 * approved path. A stop forecasts nothing; the horizon is terminal for a stop
 * or when the last remaining step is the acknowledgement that burns authority.
 */
export function forecastFor(
  transition: NextTransition,
  review?: Review,
): { horizon: 'partial' | 'terminal'; steps: TransitionForecastStep[] } {
  if (transition.kind === 'stop') return { horizon: 'terminal', steps: [] };

  let steps: TransitionForecastStep[];
  if (review === undefined) {
    steps =
      transition.execute?.operation === 'review.start'
        ? [{ operation: 'review.start', reasonCode: 'fresh_target_ready' }]
        : [{ operation: transition.execute?.operation ?? '', reasonCode: transition.reasonCode }];
  } else if (review.status === 'capturing') {
    steps = [
      ...(transition.kind === 'collect'
        ? [{ operation: 'review.capture', reasonCode: 'lens_capture_required' }]
        : []),
      { operation: 'review.seal', reasonCode: 'capture_complete_seal_required' },
      { operation: 'review.ack', reasonCode: 'approved_acknowledgement_required' },
    ];
  } else if (review.status === 'verdict_ready' && review.verdict === 'approved') {
    steps = [{ operation: 'review.ack', reasonCode: 'approved_acknowledgement_required' }];
  } else if (review.status === 'verdict_ready') {
    steps = [
      { operation: 'review.correction_start', reasonCode: 'correction_required' },
      { operation: 'review.finding_addressed', reasonCode: 'correction_addressing_required' },
      { operation: 'review.correction_validate', reasonCode: 'correction_validation_required' },
      { operation: 'review.ack', reasonCode: 'approved_acknowledgement_required' },
    ];
  } else if (review.status === 'correcting') {
    steps = [
      ...(hasUnaddressedBlocker(review)
        ? [{ operation: 'review.finding_addressed', reasonCode: 'correction_addressing_required' }]
        : []),
      { operation: 'review.correction_validate', reasonCode: 'correction_validation_required' },
      { operation: 'review.ack', reasonCode: 'approved_acknowledgement_required' },
    ];
  } else {
    steps = [];
  }

  const last = steps[steps.length - 1];
  return {
    horizon: last?.operation === 'review.ack' ? 'terminal' : 'partial',
    steps,
  };
}

/** Combine the derived transition, the revision and the forecast into one status view. */
export function reviewStatusFor(input: NextTransitionInput): ReviewStatusView {
  const transition = nextTransitionFor(input);
  return {
    transition,
    revision: input.review !== undefined ? revisionOf(input.review) : 0,
    forecast: forecastFor(transition, input.review),
  };
}
