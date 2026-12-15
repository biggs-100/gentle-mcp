import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';

import type { ReviewModeStatus } from '../../src/domain/review-mode.ts';
import { assessRisk, escalateAssessment } from '../../src/domain/risk.ts';
import {
  EVIDENCE_CANONICAL_FIELDS,
  REVIEW_EVIDENCE_GENESIS,
  abandonReview,
  acknowledgeReview,
  captureFinding,
  createReview,
  hashEvidenceEvent,
  invalidateReview,
  markFindingAddressed,
  sealReview,
  startCorrection,
  validateCorrection,
  verifyReviewEvidence,
  type Finding,
  type RecoveryProvenance,
  type Review,
  type ReviewEvidenceEvent,
  type ReviewLens,
} from '../../src/domain/review.ts';
import { hashStatusEvidenceEvent, nextTransitionFor } from '../../src/domain/status.ts';

// ADR 0029: review.ts owns the evidence verifier and status.ts duplicates it
// (a runtime sibling import cannot be resolved by Node's type stripping when
// the src-level tests load the domain files directly), and the copies already
// drifted twice in production (0044 recovery, 0045 policy). This file pins
// both verifiers to one shared corpus: hash equality on every event of every
// corpus review, verdict agreement between verifyReviewEvidence and the
// STATUS derivation, a tamper sweep both verifiers must reject, and a field
// inventory guard over both sources.

const NOW = '2026-01-01T00:00:00.000Z';
const LATER = '2026-01-01T01:00:00.000Z';
const EVEN_LATER = '2026-01-01T02:00:00.000Z';
const T3 = '2026-01-01T03:00:00.000Z';
const T4 = '2026-01-01T04:00:00.000Z';
const T5 = '2026-01-01T05:00:00.000Z';
const T6 = '2026-01-01T06:00:00.000Z';
const SHA = 'a'.repeat(64);
const NEW_SHA = 'c'.repeat(64);
const APP_FROZEN = { path: 'src/app.ts', sha256: 'b'.repeat(64), size: 100, lineCount: 20 };
const APP_FIXED = { path: 'src/app.ts', sha256: 'e'.repeat(64), size: 102, lineCount: 21 };

const ON_MODE: ReviewModeStatus = { effective: 'on', source: 'default', global: 'unset', clone: 'unset' };

function finding(lens: ReviewLens, overrides: Partial<Finding> = {}): Finding {
  return {
    lens,
    severity: 'warning',
    message: `${lens} pass`,
    recordedAt: LATER,
    ...overrides,
  };
}

// The rich review: every frozen commitment at once — a high tier raised by an
// agent escalation, an agent-selected lens plan with its reason, the
// correction budget triple, recovery provenance, frozen files (so findings
// carry artifact digests) and the default policy pair (ADR 0045/0028).
function richReview(id: string): Review {
  const passive = assessRisk([{ path: 'README.md', size: 1 }]);
  const escalation = { item: 6, reason: 'no test would catch a regression here' };
  return createReview({
    id,
    lineageId: 'r-predecessor',
    supersedes: 'r-predecessor',
    baseRef: 'HEAD',
    diffSha256: SHA,
    filesChanged: ['src/app.ts'],
    frozenFiles: [APP_FROZEN],
    risk: escalateAssessment(passive, escalation),
    selectedLenses: ['risk', 'reliability'],
    lensSelectionReason: 'only these lenses can regress here',
    agentEscalation: escalation,
    originalChangedLines: 10,
    correctionBudget: 5,
    correctionBudgetPolicy: 'floor_two',
    recovery: {
      predecessorLineageId: 'r-predecessor',
      predecessorRevision: 3,
      disposition: 'scope_changed',
      reason: 'scope moved',
      actor: 'maintainer',
      consumedCorrectionAttempts: 0,
      consumedCorrectionLines: 0,
    },
    now: NOW,
  });
}

function richSealed(id = 'r-parity-rich'): Review {
  let review = richReview(id);
  review = captureFinding(
    review,
    finding('risk', { severity: 'blocker', path: 'src/app.ts', line: 1, attestedBy: 'risk-lens' }),
    LATER,
  );
  review = captureFinding(
    review,
    finding('reliability', { path: 'src/app.ts', line: 2, attestedBy: 'reliability-lens' }),
    LATER,
  );
  return sealReview(review, EVEN_LATER);
}

function richValidated(): Review {
  const correcting = startCorrection(richSealed('r-parity-validated'), T3, { 'src/app.ts': 'blob-before' });
  const addressed = markFindingAddressed(correcting, 0, { by: 'fixer', now: T4 });
  return validateCorrection(
    addressed,
    { diffSha256: NEW_SHA, frozenFiles: [APP_FIXED] },
    T5,
    { 'src/app.ts': 3 },
  );
}

function sealedAllLenses(id: string): Review {
  let review = createReview({
    id,
    baseRef: 'HEAD',
    diffSha256: SHA,
    filesChanged: ['src/app.ts'],
    frozenFiles: [APP_FROZEN],
    now: NOW,
  });
  for (const lens of ['risk', 'readability', 'reliability', 'resilience'] as ReviewLens[]) {
    review = captureFinding(review, finding(lens, { attestedBy: `${lens}-lens` }), LATER);
  }
  return sealReview(review, EVEN_LATER);
}

function recoverySuccessor(): Review {
  const recovery: RecoveryProvenance = {
    predecessorLineageId: 'r-predecessor',
    predecessorRevision: 3,
    disposition: 'invalidated',
    reason: 'predecessor invalidated',
    actor: 'maintainer',
    consumedCorrectionAttempts: 0,
    consumedCorrectionLines: 0,
  };
  return createReview({
    id: 'r-parity-recovery',
    lineageId: 'r-predecessor',
    supersedes: 'r-predecessor',
    baseRef: 'HEAD',
    diffSha256: SHA,
    filesChanged: ['src/app.ts'],
    frozenFiles: [APP_FROZEN],
    originalChangedLines: 10,
    correctionBudget: 5,
    correctionBudgetPolicy: 'floor_two',
    recovery,
    now: NOW,
  });
}

function escalatedReview(): Review {
  const passive = assessRisk([{ path: 'README.md', size: 1 }]);
  const escalation = { item: 3, reason: 'data loss would ship silently' };
  return createReview({
    id: 'r-parity-escalated',
    baseRef: 'HEAD',
    diffSha256: SHA,
    filesChanged: ['README.md'],
    risk: escalateAssessment(passive, escalation),
    agentEscalation: escalation,
    now: NOW,
  });
}

function selectedLensesReview(): Review {
  const review = createReview({
    id: 'r-parity-selected',
    baseRef: 'HEAD',
    diffSha256: SHA,
    filesChanged: ['src/app.ts'],
    frozenFiles: [APP_FROZEN],
    risk: escalateAssessment(assessRisk([{ path: 'README.md', size: 1 }]), {
      item: 2,
      reason: 'the selected plan needs the high tier',
    }),
    selectedLenses: ['reliability'],
    lensSelectionReason: 'only reliability can regress here',
    now: NOW,
  });
  return sealReview(captureFinding(review, finding('reliability', { attestedBy: 'reliability-lens' }), LATER), EVEN_LATER);
}

function abandonedReview(): Review {
  const review = captureFinding(
    createReview({
      id: 'r-parity-abandoned',
      baseRef: 'HEAD',
      diffSha256: SHA,
      filesChanged: ['src/app.ts'],
      frozenFiles: [APP_FROZEN],
      now: NOW,
    }),
    finding('risk', { attestedBy: 'risk-lens' }),
    LATER,
  );
  return abandonReview(review, { reason: 'superseded by a smaller candidate', by: 'ada', now: EVEN_LATER });
}

function invalidatedReview(): Review {
  const review = createReview({
    id: 'r-parity-invalidated',
    baseRef: 'HEAD',
    diffSha256: SHA,
    filesChanged: ['src/app.ts'],
    now: NOW,
  });
  return invalidateReview(review, { reason: 'started against the wrong diff', by: 'ada', now: LATER });
}

// The shared corpus (case a..h from the task contract): one named valid
// review per lifecycle shape both verifiers must agree on.
function corpus(): { name: string; review: Review }[] {
  return [
    { name: 'sealed changes_requested (rich)', review: richSealed() },
    {
      name: 'acknowledged approved',
      review: acknowledgeReview(sealedAllLenses('r-parity-acked'), { now: T6, by: 'ada' }),
    },
    { name: 'abandoned', review: abandonedReview() },
    { name: 'invalidated', review: invalidatedReview() },
    { name: 'corrected and validated', review: richValidated() },
    { name: 'recovery successor', review: recoverySuccessor() },
    { name: 'escalated', review: escalatedReview() },
    { name: 'agent-selected lenses', review: selectedLensesReview() },
  ];
}

function cloneReview(review: Review): Review {
  return JSON.parse(JSON.stringify(review)) as Review;
}

function statusRejects(review: Review): boolean {
  return nextTransitionFor({ mode: ON_MODE, review }).reasonCode === 'captured_artifacts_unverifiable';
}

// Re-sequences and re-hashes the whole chain with the review.ts canonical
// hasher, so the chain is internally hash-consistent and only a stored-field
// cross-check can still fail verification.
function rechainEvidence(events: readonly ReviewEvidenceEvent[]): ReviewEvidenceEvent[] {
  let prevHash = REVIEW_EVIDENCE_GENESIS;
  return events.map((event, index) => {
    const candidate: ReviewEvidenceEvent = { ...event, seq: index, prevHash, hash: REVIEW_EVIDENCE_GENESIS };
    const hash = hashEvidenceEvent(candidate);
    const rechained: ReviewEvidenceEvent = { ...candidate, hash };
    prevHash = hash;
    return rechained;
  });
}

describe('verifier parity over the shared corpus', () => {
  test('every corpus review carries the default frozen policy pair (ADR 0028)', () => {
    for (const { name, review } of corpus()) {
      assert.match(review.policyHash ?? '', /^[0-9a-f]{64}$/, `${name}: policyHash is a lowercase sha256`);
      assert.equal(typeof review.frozenPolicyContent, 'string', `${name}: frozenPolicyContent is present`);
      assert.notEqual(review.frozenPolicyContent, '', `${name}: frozenPolicyContent is non-empty`);
      assert.equal(
        createHash('sha256').update(review.frozenPolicyContent!).digest('hex'),
        review.policyHash,
        `${name}: policyHash re-derives from the frozen content`,
      );
      assert.equal(review.evidence[0].policyHash, review.policyHash, `${name}: started event carries the hash`);
      assert.equal(
        review.evidence[0].frozenPolicyContent,
        review.frozenPolicyContent,
        `${name}: started event carries the content`,
      );
    }
  });

  test('both hashers agree on every event of every corpus review', () => {
    for (const { name, review } of corpus()) {
      assert.equal(verifyReviewEvidence(review), true, `${name}: corpus review is valid by construction`);
      for (const event of review.evidence) {
        assert.equal(
          hashStatusEvidenceEvent(event),
          hashEvidenceEvent(event),
          `${name}: event ${event.seq} (${event.kind}) hashes identically in both copies`,
        );
        assert.equal(event.hash, hashEvidenceEvent(event), `${name}: event ${event.seq} stored hash is canonical`);
      }
    }
  });

  test('verifyReviewEvidence and the STATUS derivation agree on every corpus review', () => {
    for (const { name, review } of corpus()) {
      assert.equal(
        verifyReviewEvidence(review),
        !statusRejects(review),
        `${name}: review verifier and STATUS verifier give the same verdict`,
      );
    }
  });

  test('the corpus covers every required lifecycle shape', () => {
    const cases = corpus();
    assert.equal(cases.length, 8);
    const byName = new Map(cases.map(({ name, review }) => [name, review]));
    assert.equal(byName.get('sealed changes_requested (rich)')?.verdict, 'changes_requested');
    assert.equal(byName.get('acknowledged approved')?.status, 'acknowledged');
    assert.equal(byName.get('abandoned')?.status, 'abandoned');
    assert.equal(byName.get('invalidated')?.status, 'invalidated');
    assert.equal(byName.get('corrected and validated')?.evidence.some((event) => event.kind === 'correction_validated'), true);
    assert.equal(byName.get('recovery successor')?.recovery?.disposition, 'invalidated');
    assert.equal(byName.get('escalated')?.agentEscalation?.item, 3);
    assert.deepEqual(byName.get('agent-selected lenses')?.selectedLenses, ['reliability']);
  });
});

describe('tamper sweep: both verifiers reject every mutation', () => {
  let tamperCount = 0;

  function assertBothReject(label: string, tampered: Review): void {
    tamperCount += 1;
    assert.equal(verifyReviewEvidence(tampered), false, `${label}: review verifier rejects`);
    assert.equal(statusRejects(tampered), true, `${label}: STATUS verifier rejects (captured_artifacts_unverifiable)`);
  }

  function withEvent(review: Review, index: number, mutate: (event: ReviewEvidenceEvent) => ReviewEvidenceEvent): Review {
    const clone = cloneReview(review);
    clone.evidence[index] = mutate(clone.evidence[index]);
    return clone;
  }

  function flippedHash(hash: string): string {
    return `${hash[0] === '0' ? '1' : '0'}${hash.slice(1)}`;
  }

  test('no-rehash mutations of events and stored fields are rejected by both verifiers', () => {
    const base = richSealed();
    assert.equal(verifyReviewEvidence(base), true, 'tamper base is valid before mutation');
    const findingCapturedIndex = base.evidence.findIndex((event) => event.kind === 'finding_captured');

    assertBothReject(
      'event hash flip',
      withEvent(base, 1, (event) => ({ ...event, hash: flippedHash(event.hash) })),
    );
    assertBothReject(
      'event seq change',
      withEvent(base, 1, (event) => ({ ...event, seq: event.seq + 10 })),
    );
    assertBothReject(
      'event prevHash change',
      withEvent(base, 1, (event) => ({ ...event, prevHash: flippedHash(event.prevHash) })),
    );
    assertBothReject(
      'started.riskTier change',
      withEvent(base, 0, (event) => ({ ...event, riskTier: event.riskTier === 'high' ? 'medium' : 'high' })),
    );
    assertBothReject(
      'started.selectedLenses append',
      withEvent(base, 0, (event) => ({ ...event, selectedLenses: [...(event.selectedLenses ?? []), 'resilience'] })),
    );
    assertBothReject(
      'started.generation-only change',
      withEvent(base, 0, (event) => ({ ...event, generation: 99 })),
    );

    const storedCases: { label: string; mutate: (review: Review) => void }[] = [
      { label: 'stored risk.tier downgrade', mutate: (review) => { review.risk = { ...review.risk!, tier: 'medium' }; } },
      {
        label: 'stored selectedLenses change',
        mutate: (review) => { review.selectedLenses = [...(review.selectedLenses ?? []), 'resilience']; },
      },
      { label: 'stored lensSelectionReason change', mutate: (review) => { review.lensSelectionReason = 'a different story'; } },
      {
        label: 'stored agentEscalation.item change',
        mutate: (review) => { review.agentEscalation = { ...review.agentEscalation!, item: 2 }; },
      },
      { label: 'stored originalChangedLines change', mutate: (review) => { review.originalChangedLines = 12; } },
      { label: 'stored correctionBudget change', mutate: (review) => { review.correctionBudget = 6; } },
      { label: 'stored correctionBudgetPolicy change', mutate: (review) => { review.correctionBudgetPolicy = 'other_policy'; } },
      {
        label: 'stored recovery.disposition change',
        mutate: (review) => { review.recovery = { ...review.recovery!, disposition: 'invalidated' }; },
      },
      { label: 'stored policyHash change', mutate: (review) => { review.policyHash = 'f'.repeat(64); } },
      {
        label: 'stored frozenPolicyContent change',
        mutate: (review) => { review.frozenPolicyContent = `${review.frozenPolicyContent} `; },
      },
      { label: 'stored generation change', mutate: (review) => { review.generation = 2; } },
      { label: 'finding message change', mutate: (review) => { review.findings[0] = { ...review.findings[0], message: 'tampered message' }; } },
      {
        label: 'finding artifactDigest change',
        mutate: (review) => { review.findings[0] = { ...review.findings[0], artifactDigest: 'f'.repeat(64) }; },
      },
    ];
    for (const { label, mutate } of storedCases) {
      const clone = cloneReview(base);
      mutate(clone);
      assertBothReject(label, clone);
    }

    assertBothReject(
      'finding_captured event message change',
      withEvent(base, findingCapturedIndex, (event) => ({ ...event, message: 'tampered event message' })),
    );
    assert.equal(tamperCount, 20, 'the no-rehash sweep covers 20 mutations');
  });

  test('stored-only mutations stay rejected after the whole chain is rehashed', () => {
    const base = richSealed();
    const before = tamperCount;
    const rehashedCases: { label: string; mutate: (review: Review) => void }[] = [
      { label: 'rehashed stored policyHash-only change', mutate: (review) => { review.policyHash = 'f'.repeat(64); } },
      {
        label: 'rehashed stored selectedLenses-only change',
        mutate: (review) => { review.selectedLenses = [...(review.selectedLenses ?? []), 'resilience']; },
      },
      {
        label: 'rehashed stored finding.message-only change',
        mutate: (review) => { review.findings[0] = { ...review.findings[0], message: 'tampered message' }; },
      },
      {
        label: 'rehashed stored recovery.reason-only change',
        mutate: (review) => { review.recovery = { ...review.recovery!, reason: 'rewritten after the fact' }; },
      },
      {
        label: 'rehashed stored generation-only change',
        mutate: (review) => { review.generation = 2; },
      },
      {
        label: 'rehashed started generation-only change',
        mutate: (review) => { review.evidence[0] = { ...review.evidence[0], generation: 99 }; },
      },
    ];
    for (const { label, mutate } of rehashedCases) {
      const clone = cloneReview(base);
      mutate(clone);
      clone.evidence = rechainEvidence(clone.evidence);
      // The chain is internally hash-consistent under BOTH hashers, so only
      // the stored-field cross-checks can reject these.
      for (const event of clone.evidence) {
        assert.equal(event.hash, hashEvidenceEvent(event), `${label}: rechained hash agrees with review.ts`);
        assert.equal(event.hash, hashStatusEvidenceEvent(event), `${label}: rechained hash agrees with status.ts`);
      }
      assertBothReject(label, clone);
    }
    assert.equal(tamperCount - before, 6, 'the rehashed sweep covers 6 mutations');
  });
});

describe('canonical field inventory', () => {
  test('EVIDENCE_CANONICAL_FIELDS pins the exact commitment order', () => {
    assert.deepEqual([...EVIDENCE_CANONICAL_FIELDS], [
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
    ]);
  });

  test('every canonical field name appears in both canonical payload copies', () => {
    const reviewSource = readFileSync(new URL('../../src/domain/review.ts', import.meta.url), 'utf8');
    const statusSource = readFileSync(new URL('../../src/domain/status.ts', import.meta.url), 'utf8');
    for (const name of EVIDENCE_CANONICAL_FIELDS) {
      for (const [copy, source] of [
        ['review.ts', reviewSource],
        ['status.ts', statusSource],
      ] as const) {
        assert.ok(
          source.includes(`payload.${name}`) || source.includes(`${name}:`),
          `${copy}: canonical field "${name}" must appear as payload.${name} or ${name}: in the base payload literal`,
        );
      }
    }
  });
});
