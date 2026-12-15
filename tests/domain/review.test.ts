import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, truncateSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { promisify } from 'node:util';

import { MAX_DIFF_BYTES, captureDiff, freezeFileEntry } from '../../src/adapters/git-diff.ts';
import { initialState, parseProjectState } from '../../src/domain/project-state.ts';
import { assessRisk, escalateAssessment, requiredLensesForTier as requiredLensesForTierFromRisk, reviewPolicyContent, reviewPolicyHash } from '../../src/domain/risk.ts';
import {
  ArtifactAdmissionError,
  CorrectionBudgetExceededError,
  CorrectionContextExceededError,
  MAX_CORRECTION_CONTEXT_LINES,
  REVIEW_EVIDENCE_GENESIS,
  abandonReview,
  acknowledgeReview,
  artifactSubjectFor,
  canonicalFrozenManifest,
  captureArtifactDigest,
  captureFinding,
  capturedLenses,
  createReview,
  frozenManifestMoved,
  generationOf,
  hashEvidenceEvent,
  invalidateReview,
  lensPlanFor,
  markFindingAddressed,
  receiptIdFor,
  refutationArtifactDigest,
  refuteFinding,
  requiredLensesForTier,
  resolveSupersession,
  sealReview,
  startCorrection,
  validateCorrection,
  validateRecoveryProvenance,
  validateReviewShape,
  verdictFor,
  verifyReviewEvidence,
  type Finding,
  type RecoveryProvenance,
  type Review,
  type ReviewEvidenceEvent,
  type ReviewLens,
} from '../../src/domain/review.ts';

const NOW = '2026-01-01T00:00:00.000Z';
const LATER = '2026-01-01T01:00:00.000Z';
const EVEN_LATER = '2026-01-01T02:00:00.000Z';
const SHA = 'a'.repeat(64);

// `recordedAt` here is only a placeholder: captureFinding overwrites it with
// the capture clock, so the stored finding and its `finding_captured` event
// always share one timestamp. Keep it valid, but do not rely on its value.
function finding(lens: ReviewLens, overrides: Partial<Finding> = {}): Finding {
  return {
    lens,
    severity: 'warning',
    message: `${lens} looks fine`,
    recordedAt: LATER,
    ...overrides,
  };
}

function baseReview(): Review {
  return createReview({
    id: 'r-1',
    taskId: 't-1',
    baseRef: 'HEAD',
    diffSha256: SHA,
    filesChanged: ['src/app.ts'],
    now: NOW,
  });
}

function reviewWithAllLenses(blockerLens?: ReviewLens): Review {
  let review = baseReview();
  for (const lens of ['risk', 'readability', 'reliability', 'resilience'] as ReviewLens[]) {
    review = captureFinding(
      review,
      finding(lens, lens === blockerLens ? { severity: 'blocker' } : {}),
      LATER,
    );
  }
  return review;
}

describe('review aggregate', () => {
  test('createReview defaults to capturing with no findings, verdict or ack fields', () => {
    const review = baseReview();
    assert.equal(review.status, 'capturing');
    assert.deepEqual(review.findings, []);
    assert.equal(review.verdict, undefined);
    assert.equal(review.acknowledgedAt, undefined);
    assert.equal(review.createdAt, NOW);
    assert.equal(review.updatedAt, NOW);
    assert.equal(review.taskId, 't-1');
    assert.deepEqual(review.filesChanged, ['src/app.ts']);
  });

  test('createReview defaults generation to 1 and freezes it in the started event', () => {
    const review = baseReview();
    assert.equal(review.generation, 1);
    assert.equal(review.evidence[0].generation, 1);
    assert.equal(verifyReviewEvidence(review), true);
    assert.deepEqual(validateReviewShape(review), review);
  });

  test('createReview stores an explicit generation on the review and the started event', () => {
    const review = createReview({
      id: 'r-gen-3',
      baseRef: 'HEAD',
      diffSha256: SHA,
      filesChanged: ['src/app.ts'],
      generation: 3,
      now: NOW,
    });
    assert.equal(review.generation, 3);
    assert.equal(review.evidence[0].generation, 3);
    assert.equal(verifyReviewEvidence(review), true);
  });

  test('createReview refuses generation 0 and 1.5', () => {
    for (const generation of [0, 1.5]) {
      assert.throws(
        () =>
          createReview({
            id: 'r-gen-bad',
            baseRef: 'HEAD',
            diffSha256: SHA,
            filesChanged: ['src/app.ts'],
            generation,
            now: NOW,
          }),
        /generation must be a positive integer/,
        `generation ${generation} must be refused`,
      );
    }
  });

  test('validateReviewShape refuses a non-positive generation when present', () => {
    assert.throws(() => validateReviewShape({ ...baseReview(), generation: 0 }), /generation/);
  });

  test('a tampered stored generation breaks verifyReviewEvidence', () => {
    assert.equal(verifyReviewEvidence({ ...baseReview(), generation: 2 }), false);
  });

  test('generationOf derives a legacy generation by walking supersedes links (a->b->c gives c=3)', () => {
    const legacy = (id: string, supersedes?: string): Review =>
      ({ id, ...(supersedes !== undefined ? { supersedes } : {}) }) as unknown as Review;
    const a = legacy('a');
    const b = legacy('b', 'a');
    const c = legacy('c', 'b');
    const byId = new Map<string, Review>([
      [a.id, a],
      [b.id, b],
      [c.id, c],
    ]);
    assert.equal(generationOf(a, byId), 1);
    assert.equal(generationOf(b, byId), 2);
    assert.equal(generationOf(c, byId), 3);
  });

  test('generationOf terminates on a supersedes cycle', () => {
    const legacy = (id: string, supersedes: string): Review =>
      ({ id, supersedes }) as unknown as Review;
    const a = legacy('a', 'b');
    const b = legacy('b', 'a');
    const byId = new Map<string, Review>([
      [a.id, a],
      [b.id, b],
    ]);
    assert.equal(generationOf(a, byId), 2);
    assert.equal(generationOf(b, byId), 2);
  });

  test('createReview accepts an empty baseRef for the unborn-HEAD index mode and it round-trips persisted shape', () => {
    const review = createReview({ id: 'r-unborn', baseRef: '', diffSha256: SHA, filesChanged: [], now: NOW });
    assert.equal(review.baseRef, '');
    assert.deepEqual(validateReviewShape(review), review);
    const persisted = parseProjectState({
      schemaVersion: 1,
      project: { rootPath: '/work/p', name: 'p' },
      createdAt: NOW,
      setups: {},
      tasks: [],
      reviews: [review],
    });
    assert.equal(persisted.reviews[0].baseRef, '');
  });

  test('captureFinding appends immutably and bumps updatedAt without mutating the source review', () => {
    const before = createReview({
      id: 'r-1',
      taskId: 't-1',
      baseRef: 'HEAD',
      diffSha256: SHA,
      filesChanged: ['src/app.ts'],
      frozenFiles: [{ path: 'src/app.ts', sha256: 'b'.repeat(64), size: 100, lineCount: 20 }],
      now: NOW,
    });
    const after = captureFinding(before, finding('risk', { path: 'src/app.ts', line: 12 }), LATER);
    assert.equal(before.findings.length, 0);
    assert.equal(before.updatedAt, NOW);
    assert.equal(after.findings.length, 1);
    assert.equal(after.findings[0].path, 'src/app.ts');
    assert.equal(after.findings[0].line, 12);
    assert.equal(after.updatedAt, LATER);
    assert.notEqual(after, before);
    assert.notEqual(after.findings, before.findings);
  });

  test('captureFinding stamps the stored finding with the capture clock, not a caller-supplied recordedAt', () => {
    // A caller with a different clock must not be able to mint a review whose
    // finding_captured event and stored recordedAt disagree, which would fail
    // verification on the next transition.
    const after = captureFinding(baseReview(), finding('risk', { recordedAt: NOW }), LATER);
    assert.equal(after.findings[0].recordedAt, LATER);
    assert.equal(after.evidence[1].at, LATER);
    assert.equal(verifyReviewEvidence(after), true);
  });

  test('capturedLenses returns the sorted unique lenses present in findings', () => {
    let review = baseReview();
    review = captureFinding(review, finding('risk'), LATER);
    review = captureFinding(review, finding('risk', { severity: 'suggestion' }), LATER);
    review = captureFinding(review, finding('readability'), LATER);
    assert.deepEqual(capturedLenses(review), ['readability', 'risk']);
  });

  test('captureFinding rejects findings on a sealed review', () => {
    const sealed = sealReview(reviewWithAllLenses(), LATER);
    assert.throws(() => captureFinding(sealed, finding('risk'), EVEN_LATER), /cannot capture findings on a verdict_ready review/);
  });

  test('captureFinding rejects findings on an acknowledged review', () => {
    const acked = acknowledgeReview(sealReview(reviewWithAllLenses(), LATER), { now: EVEN_LATER, by: 'ada' });
    assert.throws(() => captureFinding(acked, finding('risk'), EVEN_LATER), /cannot capture findings on a acknowledged review/);
  });

  test('verdictFor rejects an incomplete review listing every missing lens', () => {
    const partial = captureFinding(baseReview(), finding('risk'), LATER);
    assert.throws(
      () => verdictFor(partial),
      /review is incomplete: missing lenses: readability, reliability, resilience/,
    );
  });

  test('verdictFor is changes_requested when any lens recorded a blocker', () => {
    assert.equal(verdictFor(reviewWithAllLenses('reliability')), 'changes_requested');
  });

  test('verdictFor is approved when no blocker was recorded', () => {
    assert.equal(verdictFor(reviewWithAllLenses()), 'approved');
  });

  test('sealReview moves capturing to verdict_ready with the computed verdict', () => {
    const sealed = sealReview(reviewWithAllLenses('risk'), LATER);
    assert.equal(sealed.status, 'verdict_ready');
    assert.equal(sealed.verdict, 'changes_requested');
    assert.equal(sealed.updatedAt, LATER);
    assert.equal(sealed.findings.length, 4);
  });

  test('sealReview rejects a second seal', () => {
    const sealed = sealReview(reviewWithAllLenses(), LATER);
    assert.throws(() => sealReview(sealed, EVEN_LATER), /cannot seal a verdict_ready review/);
  });

  test('acknowledgeReview rejects a review that was never sealed', () => {
    assert.throws(
      () => acknowledgeReview(baseReview(), { now: LATER }),
      /cannot acknowledge a capturing review/,
    );
  });

  test('acknowledgeReview records ackBy and acknowledgedAt on a sealed review', () => {
    const acked = acknowledgeReview(sealReview(reviewWithAllLenses(), LATER), { now: EVEN_LATER, by: '  ada  ' });
    assert.equal(acked.status, 'acknowledged');
    assert.equal(acked.ackBy, 'ada');
    assert.equal(acked.acknowledgedAt, EVEN_LATER);
    assert.equal(acked.verdict, 'approved');
  });

  test('acknowledgeReview rejects a second acknowledgement', () => {
    const acked = acknowledgeReview(sealReview(reviewWithAllLenses(), LATER), { now: EVEN_LATER });
    assert.throws(() => acknowledgeReview(acked, { now: EVEN_LATER }), /cannot acknowledge a acknowledged review/);
  });

  test('createReview seeds a started evidence event chained from genesis that verifies', () => {
    const review = baseReview();
    assert.equal(review.evidence.length, 1);
    const started = review.evidence[0];
    assert.equal(started.seq, 0);
    assert.equal(started.kind, 'started');
    assert.equal(started.at, NOW);
    assert.equal(started.prevHash, REVIEW_EVIDENCE_GENESIS);
    assert.equal(REVIEW_EVIDENCE_GENESIS, '0'.repeat(64));
    assert.match(started.hash, /^[0-9a-f]{64}$/);
    assert.equal(started.diffSha256, SHA);
    assert.equal(verifyReviewEvidence(review), true);
  });

  test('captureFinding appends a finding_captured event linked to the previous hash', () => {
    const before = baseReview();
    const after = captureFinding(before, finding('risk', { message: '  risk noted  ' }), LATER);
    assert.equal(after.evidence.length, 2);
    const event = after.evidence[1];
    assert.equal(event.seq, 1);
    assert.equal(event.kind, 'finding_captured');
    assert.equal(event.at, LATER);
    assert.equal(event.prevHash, before.evidence[0].hash);
    assert.equal(event.findingIndex, 0);
    assert.equal(event.lens, 'risk');
    assert.equal(event.severity, 'warning');
    assert.equal(event.message, 'risk noted');
    assert.equal(before.evidence.length, 1, 'capture must not mutate the source evidence chain');
    assert.equal(verifyReviewEvidence(after), true);
  });

  test('tampering an evidence event breaks verification and blocks capture, seal and ack', () => {
    const tamper = (review: Review): Review => ({
      ...review,
      evidence: review.evidence.map((event, index) =>
        index === 1 ? { ...event, message: 'tampered message' } : event,
      ),
    });

    const capturing = tamper(captureFinding(baseReview(), finding('risk'), LATER));
    assert.equal(verifyReviewEvidence(capturing), false);
    assert.throws(() => captureFinding(capturing, finding('readability'), EVEN_LATER), /evidence chain is broken/);

    const complete = tamper(reviewWithAllLenses());
    assert.equal(verifyReviewEvidence(complete), false);
    assert.throws(() => sealReview(complete, EVEN_LATER), /evidence chain is broken/);

    const sealed = sealReview(reviewWithAllLenses(), LATER);
    const tamperedSealed: Review = {
      ...sealed,
      evidence: sealed.evidence.map((event, index) =>
        index === sealed.evidence.length - 1 ? { ...event, verdict: 'changes_requested' as const } : event,
      ),
    };
    assert.equal(verifyReviewEvidence(tamperedSealed), false);
    assert.throws(() => acknowledgeReview(tamperedSealed, { now: EVEN_LATER }), /evidence chain is broken/);
  });

  test('tampering stored findings or verdict breaks verification and blocks acknowledgement', () => {
    const sealed = sealReview(reviewWithAllLenses('risk'), LATER);
    assert.equal(sealed.verdict, 'changes_requested');
    assert.equal(verifyReviewEvidence(sealed), true);

    const severityTampered: Review = {
      ...sealed,
      findings: sealed.findings.map((finding, index) =>
        index === 0 ? { ...finding, severity: 'suggestion' as const } : finding,
      ),
    };
    assert.equal(verifyReviewEvidence(severityTampered), false);
    assert.throws(() => acknowledgeReview(severityTampered, { now: EVEN_LATER }), /evidence chain is broken/);

    const verdictTampered: Review = { ...sealed, verdict: 'approved' };
    assert.equal(verifyReviewEvidence(verdictTampered), false);
    assert.throws(() => acknowledgeReview(verdictTampered, { now: EVEN_LATER }), /evidence chain is broken/);
  });

  test('acknowledgeReview rejects a changes_requested review because only approved verdicts burn authority', () => {
    const sealed = sealReview(reviewWithAllLenses('risk'), LATER);
    assert.equal(sealed.verdict, 'changes_requested');
    assert.throws(
      () => acknowledgeReview(sealed, { now: EVEN_LATER }),
      /cannot acknowledge a changes_requested/,
    );
  });

  test('acknowledgeReview appends an acknowledged event to an approved review and the chain still verifies', () => {
    const sealed = sealReview(reviewWithAllLenses(), LATER);
    const acked = acknowledgeReview(sealed, { now: EVEN_LATER, by: 'ada' });
    const event = acked.evidence[acked.evidence.length - 1];
    assert.equal(event.kind, 'acknowledged');
    assert.equal(event.seq, sealed.evidence.length);
    assert.equal(event.prevHash, sealed.evidence[sealed.evidence.length - 1].hash);
    assert.equal(event.at, EVEN_LATER);
    assert.equal(event.ackBy, 'ada');
    assert.equal(event.verdict, 'approved');
    assert.equal(event.diffSha256, SHA);
    assert.equal(verifyReviewEvidence(acked), true);
    assert.equal(sealed.evidence[sealed.evidence.length - 1].kind, 'sealed', 'source chain must stay unmutated');
  });

  test('a legacy review without evidence rebuilds its chain on capture and the rebuilt chain verifies', () => {
    const withFinding = captureFinding(baseReview(), finding('risk'), LATER);
    const { evidence: _legacyEvidence, policyHash: _legacyPolicyHash, frozenPolicyContent: _legacyFrozenPolicyContent, generation: _legacyGeneration, ...rawLegacy } = withFinding;
    const legacy = validateReviewShape(rawLegacy);
    assert.deepEqual(legacy.evidence, []);
    const after = captureFinding(legacy, finding('readability'), EVEN_LATER);
    assert.deepEqual(
      after.evidence.map((event) => event.kind),
      ['started', 'finding_captured', 'finding_captured'],
    );
    assert.equal(after.evidence[1].findingIndex, 0);
    assert.equal(after.evidence[1].lens, 'risk');
    assert.equal(after.evidence[2].findingIndex, 1);
    assert.equal(after.evidence[2].lens, 'readability');
    assert.equal(after.evidence[0].at, NOW, 'rebuilt started event anchors at createdAt');
    assert.equal(verifyReviewEvidence(after), true);
  });

  test('a legacy review without evidence rebuilds its chain on seal and the rebuilt chain verifies', () => {
    const complete = reviewWithAllLenses();
    const { evidence: _legacyEvidence, policyHash: _legacyPolicyHash, frozenPolicyContent: _legacyFrozenPolicyContent, generation: _legacyGeneration, ...rawLegacy } = complete;
    const legacy = validateReviewShape(rawLegacy);
    assert.deepEqual(legacy.evidence, []);
    const sealed = sealReview(legacy, EVEN_LATER);
    assert.deepEqual(
      sealed.evidence.map((event) => event.kind),
      ['started', 'finding_captured', 'finding_captured', 'finding_captured', 'finding_captured', 'sealed'],
    );
    assert.equal(sealed.evidence[0].diffSha256, SHA);
    assert.equal(sealed.evidence[sealed.evidence.length - 1].verdict, 'approved');
    assert.equal(sealed.evidence[sealed.evidence.length - 1].findingsCount, 4);
    assert.equal(verifyReviewEvidence(sealed), true);
  });

  test('a legacy approved review without evidence rebuilds on ack and the rebuilt chain verifies', () => {
    const sealed = sealReview(reviewWithAllLenses(), LATER);
    const { evidence: _legacyEvidence, policyHash: _legacyPolicyHash, frozenPolicyContent: _legacyFrozenPolicyContent, generation: _legacyGeneration, ...rawLegacy } = sealed;
    const legacy = validateReviewShape(rawLegacy);
    assert.deepEqual(legacy.evidence, []);
    const acked = acknowledgeReview(legacy, { now: EVEN_LATER, by: 'ada' });
    assert.equal(verifyReviewEvidence(acked), true);
    assert.deepEqual(
      acked.evidence.map((event) => event.kind),
      ['started', ...acked.findings.map(() => 'finding_captured' as const), 'sealed', 'acknowledged'],
    );
    const sealedEvent = acked.evidence.find((event) => event.kind === 'sealed');
    assert.equal(sealedEvent?.verdict, 'approved');
  });

  test('tampering a finding recordedAt after capture breaks verification and blocks the next transition', () => {
    const source = captureFinding(baseReview(), finding('risk'), LATER);
    assert.equal(verifyReviewEvidence(source), true);
    const tampered: Review = {
      ...source,
      findings: source.findings.map((item) => ({ ...item, recordedAt: EVEN_LATER })),
    };
    assert.equal(verifyReviewEvidence(tampered), false);
    assert.throws(() => captureFinding(tampered, finding('readability'), EVEN_LATER), /evidence chain is broken/);
  });

  test('tampering acknowledgedAt after acknowledgement breaks verification', () => {
    const acked = acknowledgeReview(sealReview(reviewWithAllLenses(), LATER), { now: EVEN_LATER, by: 'ada' });
    assert.equal(verifyReviewEvidence(acked), true);
    assert.equal(verifyReviewEvidence({ ...acked, acknowledgedAt: NOW }), false);
  });

  test('tampering createdAt after sealing breaks verification and blocks acknowledgement', () => {
    // createdAt is not part of any hashed payload, so the hashes and linkage
    // stay internally valid; only the started-event cross-check catches it.
    const sealed = sealReview(reviewWithAllLenses(), LATER);
    assert.equal(sealed.verdict, 'approved');
    assert.equal(verifyReviewEvidence(sealed), true);
    const tampered: Review = { ...sealed, createdAt: EVEN_LATER };
    assert.equal(
      tampered.evidence.every((event) => event.hash === hashEvidenceEvent(event)),
      true,
      'the chain alone stays valid after the createdAt edit',
    );
    assert.equal(verifyReviewEvidence(tampered), false);
    assert.throws(() => acknowledgeReview(tampered, { now: EVEN_LATER }), /evidence chain is broken/);
  });

  test('a capturing review carrying a stored verdict gets no sealed event and the rebuilt chain verifies after the transition', () => {
    // Hand-construct the inconsistent legacy state: capturing, a verdict set,
    // no evidence at all. Rebuilding a sealed event here would contradict the
    // capturing status and persist a chain its own verifier rejects.
    const source = captureFinding(baseReview(), finding('risk'), LATER);
    const { evidence: _strippedEvidence, policyHash: _strippedPolicyHash, frozenPolicyContent: _strippedFrozenPolicyContent, generation: _strippedGeneration, ...rawWithoutEvidence } = source;
    const inconsistent = validateReviewShape({ ...rawWithoutEvidence, verdict: 'approved' });
    assert.equal(inconsistent.status, 'capturing');
    assert.equal(inconsistent.verdict, 'approved');
    assert.deepEqual(inconsistent.evidence, []);
    const after = captureFinding(inconsistent, finding('readability'), EVEN_LATER);
    assert.deepEqual(
      after.evidence.map((event) => event.kind),
      ['started', 'finding_captured', 'finding_captured'],
    );
    assert.equal(after.evidence.some((event) => event.kind === 'sealed'), false);
    assert.equal(verifyReviewEvidence(after), true);
  });

  test('validateReviewShape accepts missing evidence as [] and rejects malformed evidence', () => {
    const review = sealReview(reviewWithAllLenses(), LATER);
    const { evidence: _omitted, ...rawWithoutEvidence } = review;
    assert.deepEqual(validateReviewShape(rawWithoutEvidence).evidence, []);
    assert.deepEqual(validateReviewShape(review).evidence, review.evidence);

    const badHash = {
      ...review,
      evidence: review.evidence.map((event, index) => (index === 0 ? { ...event, hash: 'nope' } : event)),
    };
    assert.throws(() => validateReviewShape(badHash), /invalid review shape: evidence\[0\]\.hash/);

    const seqGap = {
      ...review,
      evidence: review.evidence.map((event, index) => (index === 1 ? { ...event, seq: 99 } : event)),
    };
    assert.throws(() => validateReviewShape(seqGap), /invalid review shape: evidence\[1\]\.seq/);

    const unknownKind = {
      ...review,
      evidence: review.evidence.map((event, index) => (index === 0 ? { ...event, kind: 'bogus' } : event)),
    };
    assert.throws(() => validateReviewShape(unknownKind), /invalid review shape: evidence\[0\]\.kind/);
  });

  test('captureFinding rejects traversal, absolute and backslash paths', () => {
    for (const path of ['../outside.ts', 'src/../../outside.ts', '/abs.ts', 'src\\win.ts']) {
      assert.throws(
        () => captureFinding(baseReview(), finding('risk', { path }), LATER),
        /invalid finding path/,
        `path ${path} must reject`,
      );
    }
  });

  test('captureFinding rejects line 0 and non-integer lines', () => {
    for (const line of [0, -1, 1.5]) {
      assert.throws(() => captureFinding(baseReview(), finding('risk', { line }), LATER), /invalid finding line/);
    }
  });

  test('captureFinding rejects empty, whitespace-only and overlong messages', () => {
    for (const message of ['', '   ', 'x'.repeat(2001)]) {
      assert.throws(() => captureFinding(baseReview(), finding('risk', { message }), LATER), /invalid finding message/);
    }
    const ok = captureFinding(baseReview(), finding('risk', { message: 'x'.repeat(2000) }), LATER);
    assert.equal(ok.findings[0].message.length, 2000);
  });

  test('validateReviewShape accepts a domain review and rejects a broken persisted shape', () => {
    const review = sealReview(reviewWithAllLenses(), LATER);
    assert.deepEqual(validateReviewShape(review), review);
    assert.throws(() => validateReviewShape({ ...review, status: 'bogus' }), /invalid review shape/);
    assert.throws(() => validateReviewShape({ ...review, diffSha256: 'nope' }), /invalid review shape/);
    assert.throws(
      () => validateReviewShape({ ...review, status: 'acknowledged' }),
      /invalid review shape/,
      'acknowledged without acknowledgedAt must reject',
    );
  });
});

describe('frozen candidate manifest', () => {
  const frozen = [
    { path: 'src/app.ts', sha256: 'b'.repeat(64), size: 12, lineCount: 3 },
    { path: 'src/gone.ts', sha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855', size: 0, lineCount: 0, deleted: true },
  ];

  function frozenReview(): Review {
    return createReview({
      id: 'r-frozen',
      baseRef: 'HEAD',
      diffSha256: SHA,
      filesChanged: ['src/app.ts', 'src/gone.ts'],
      frozenFiles: frozen,
      now: NOW,
    });
  }

  test('a finding citing a frozen path/line is accepted and attestation is recorded', () => {
    const updated = captureFinding(frozenReview(), finding('risk', { path: 'src/app.ts', line: 3, attestedBy: 'lens-session-1' }), LATER);
    assert.equal(updated.findings[0].path, 'src/app.ts');
    assert.equal(updated.findings[0].line, 3);
    assert.equal(updated.findings[0].attestedBy, 'lens-session-1');
  });

  test('a finding citing a path outside the frozen snapshot rejects', () => {
    assert.throws(
      () => captureFinding(frozenReview(), finding('risk', { path: 'src/other.ts', line: 1 }), LATER),
      /finding path is not in frozen candidate: src\/other\.ts/,
    );
  });

  test('a finding citing a line beyond the frozen file rejects, as does any line on a deleted file', () => {
    assert.throws(
      () => captureFinding(frozenReview(), finding('risk', { path: 'src/app.ts', line: 4 }), LATER),
      /finding line exceeds frozen candidate: src\/app\.ts:4/,
    );
    assert.throws(
      () => captureFinding(frozenReview(), finding('risk', { path: 'src/gone.ts', line: 1 }), LATER),
      /finding cites a deleted frozen file: src\/gone\.ts/,
    );
    assert.throws(
      () => captureFinding(frozenReview(), finding('risk', { path: 'src/gone.ts' }), LATER),
      /finding cites a deleted frozen file: src\/gone\.ts/,
    );
  });

  test('a path citation on an empty manifest rejects instead of skipping the snapshot check', () => {
    assert.throws(
      () => captureFinding(baseReview(), finding('risk', { path: 'src/app.ts', line: 1 }), LATER),
      /finding path is not in frozen candidate: src\/app\.ts/,
    );
  });

  test('a manifest path with a POSIX backslash is accepted (git emits it raw)', () => {
    const review = createReview({
      id: 'r-backslash',
      baseRef: 'HEAD',
      diffSha256: SHA,
      filesChanged: ['a\\b.txt'],
      frozenFiles: [{ path: 'a\\b.txt', sha256: 'c'.repeat(64), size: 3, lineCount: 1 }],
      now: NOW,
    });
    assert.equal(review.frozenFiles[0].path, 'a\\b.txt');
    assert.deepEqual(validateReviewShape(review).frozenFiles, review.frozenFiles);
  });

  test('an overlong attestedBy rejects', () => {
    assert.throws(
      () => captureFinding(frozenReview(), finding('risk', { attestedBy: 'x'.repeat(201) }), LATER),
      /attestedBy/,
    );
  });

  test('the frozen manifest roundtrips through validateReviewShape and rejects broken entries', () => {
    const review = frozenReview();
    assert.deepEqual(validateReviewShape(review).frozenFiles, frozen);
    assert.throws(
      () => validateReviewShape({ ...review, frozenFiles: [{ path: 'src/app.ts', sha256: 'short', size: 1, lineCount: 1 }] }),
      /invalid review shape: frozenFiles\[0\]\.sha256/,
    );
  });

  test('the canonical manifest projection ignores the binary flag', () => {
    const stored = [{ path: 'logo.png', sha256: SHA, size: 4, lineCount: 1 }];
    const withFlag = (binary: boolean) => [{ path: 'logo.png', sha256: SHA, size: 4, lineCount: 1, binary }];
    assert.equal(canonicalFrozenManifest(stored), canonicalFrozenManifest(withFlag(false)));
    assert.equal(canonicalFrozenManifest(stored), canonicalFrozenManifest(withFlag(true)));
  });

  test('a manifest persisted without binary flags is not stale against a fresh capture of the same bytes', () => {
    const stored = [{ path: 'logo.png', sha256: SHA, size: 4, lineCount: 1 }];
    // A binary file entry written by an older build has no flag; the recapture
    // of the same bytes sets binary:true. That is not a moved manifest.
    const recaptured = [{ path: 'logo.png', sha256: SHA, size: 4, lineCount: 1, binary: true }];
    assert.equal(frozenManifestMoved(stored, recaptured), false);
    assert.equal(frozenManifestMoved(recaptured, stored), false);
    assert.equal(frozenManifestMoved(stored, [{ ...stored[0], sha256: 'b'.repeat(64) }]), true);
    assert.equal(frozenManifestMoved(stored, [{ ...stored[0], size: 5 }]), true);
    assert.equal(frozenManifestMoved([], recaptured), false, 'a legacy empty manifest is governed by the diff hash alone');
  });
});

describe('correction round', () => {
  const T_CORRECTION = '2026-01-01T03:00:00.000Z';
  const T_ADDRESSED = '2026-01-01T04:00:00.000Z';
  const T_VALIDATED = '2026-01-01T05:00:00.000Z';
  const T_ACKED = '2026-01-01T06:00:00.000Z';
  const NEW_SHA = 'c'.repeat(64);
  const appFrozen = { path: 'src/app.ts', sha256: 'b'.repeat(64), size: 10, lineCount: 2 };
  const otherFrozen = { path: 'src/other.ts', sha256: 'd'.repeat(64), size: 5, lineCount: 1 };
  const appFixed = { path: 'src/app.ts', sha256: 'e'.repeat(64), size: 12, lineCount: 3 };
  const otherChanged = { path: 'src/other.ts', sha256: 'f'.repeat(64), size: 6, lineCount: 1 };

  function blockerSealed(): Review {
    let review = createReview({
      id: 'r-corr',
      baseRef: 'HEAD',
      diffSha256: SHA,
      filesChanged: ['src/app.ts', 'src/other.ts'],
      frozenFiles: [appFrozen, otherFrozen],
      now: NOW,
    });
    review = captureFinding(review, finding('risk', { severity: 'blocker', path: 'src/app.ts', line: 1 }), LATER);
    for (const lens of ['readability', 'reliability', 'resilience'] as ReviewLens[]) {
      review = captureFinding(review, finding(lens), LATER);
    }
    return sealReview(review, EVEN_LATER);
  }

  function correcting(): Review {
    return startCorrection(blockerSealed(), T_CORRECTION);
  }

  function addressed(): Review {
    return markFindingAddressed(correcting(), 0, { by: 'fixer', now: T_ADDRESSED });
  }

  function validated(): Review {
    return validateCorrection(addressed(), { diffSha256: NEW_SHA, frozenFiles: [appFixed, otherFrozen] }, T_VALIDATED);
  }

  const newFrozen = { path: 'src/new.ts', sha256: '9'.repeat(64), size: 4, lineCount: 1 };

  // Two blockers (indexes 0 and 1) citing the same frozen path.
  function twoBlockerSealed(): Review {
    let review = createReview({
      id: 'r-corr-two',
      baseRef: 'HEAD',
      diffSha256: SHA,
      filesChanged: ['src/app.ts', 'src/other.ts'],
      frozenFiles: [appFrozen, otherFrozen],
      now: NOW,
    });
    review = captureFinding(review, finding('risk', { severity: 'blocker', path: 'src/app.ts', line: 1 }), LATER);
    review = captureFinding(review, finding('readability', { severity: 'blocker', path: 'src/app.ts', line: 2 }), LATER);
    review = captureFinding(review, finding('reliability'), LATER);
    review = captureFinding(review, finding('resilience'), LATER);
    return sealReview(review, EVEN_LATER);
  }

  function twoBlockerAddressed(): Review {
    let review = startCorrection(twoBlockerSealed(), T_CORRECTION);
    review = markFindingAddressed(review, 0, { by: 'fixer', now: T_ADDRESSED });
    review = markFindingAddressed(review, 1, { by: 'fixer', now: T_ADDRESSED });
    return review;
  }

  // Re-sequences and re-hashes events with the exported canonical
  // `hashEvidenceEvent`, so the INTERNAL hash chain stays valid and only the
  // cross-check against the stored fields can fail.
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

  // Proves a rechained chain is internally hash-valid (implementation-agreeing),
  // so a later verify/transition rejection comes from the cross-check against
  // the stored fields — not from a hash mismatch.
  function assertHashesAgree(evidence: readonly ReviewEvidenceEvent[]): void {
    for (const event of evidence) {
      assert.equal(event.hash, hashEvidenceEvent(event), `event ${event.seq} (${event.kind}) hash must agree with hashEvidenceEvent`);
    }
  }

  test('startCorrection moves a changes_requested review to correcting and appends correction_started', () => {
    const review = correcting();
    assert.equal(review.status, 'correcting');
    assert.equal(review.verdict, 'changes_requested');
    const event = review.evidence[review.evidence.length - 1];
    assert.equal(event.kind, 'correction_started');
    assert.equal(event.at, T_CORRECTION);
    assert.equal(event.verdict, 'changes_requested');
    assert.equal(event.findingsCount, 4);
    assert.equal(verifyReviewEvidence(review), true);
  });

  test('startCorrection rejects a capturing review', () => {
    assert.throws(() => startCorrection(baseReview(), T_CORRECTION), /cannot start correction on a capturing review/);
  });

  test('startCorrection rejects an approved verdict', () => {
    const approved = sealReview(reviewWithAllLenses(), LATER);
    assert.throws(() => startCorrection(approved, T_CORRECTION), /only a changes_requested verdict can enter correction/);
  });

  test('startCorrection rejects a second correction round', () => {
    assert.throws(() => startCorrection(correcting(), T_VALIDATED), /correction round already applied to this review/);
    const validated = validateCorrection(addressed(), { diffSha256: NEW_SHA, frozenFiles: [appFixed, otherFrozen] }, T_VALIDATED);
    assert.throws(() => startCorrection(validated, T_ACKED), /correction round already applied to this review/);
  });

  test('markFindingAddressed stamps the blocker and appends finding_addressed', () => {
    const review = addressed();
    assert.equal(review.findings[0].addressedBy, 'fixer');
    assert.equal(review.findings[0].addressedAt, T_ADDRESSED);
    const event = review.evidence[review.evidence.length - 1];
    assert.equal(event.kind, 'finding_addressed');
    assert.equal(event.findingIndex, 0);
    assert.equal(event.attestedBy, 'fixer');
    assert.equal(event.at, T_ADDRESSED);
    assert.equal(verifyReviewEvidence(review), true);
  });

  test('markFindingAddressed rejects wrong status, bad index, non-blocker, blank by and double-address', () => {
    assert.throws(
      () => markFindingAddressed(blockerSealed(), 0, { by: 'fixer', now: T_ADDRESSED }),
      /cannot address findings on a verdict_ready review/,
    );
    assert.throws(() => markFindingAddressed(correcting(), 99, { by: 'fixer', now: T_ADDRESSED }), /finding index out of range: 99/);
    assert.throws(() => markFindingAddressed(correcting(), -1, { by: 'fixer', now: T_ADDRESSED }), /finding index out of range: -1/);
    assert.throws(() => markFindingAddressed(correcting(), 1, { by: 'fixer', now: T_ADDRESSED }), /only blocker findings can be addressed/);
    assert.throws(
      () => markFindingAddressed(correcting(), 0, { by: '   ', now: T_ADDRESSED }),
      /invalid finding addressedBy: must be at most 200 characters/,
    );
    assert.throws(
      () => markFindingAddressed(correcting(), 0, { by: 'x'.repeat(201), now: T_ADDRESSED }),
      /invalid finding addressedBy: must be at most 200 characters/,
    );
    assert.throws(() => markFindingAddressed(addressed(), 0, { by: 'fixer', now: T_ADDRESSED }), /finding already addressed: 0/);
  });

  test('validateCorrection rejects an unaddressed blocker', () => {
    assert.throws(
      () => validateCorrection(correcting(), { diffSha256: NEW_SHA, frozenFiles: [appFixed, otherFrozen] }, T_VALIDATED),
      /unaddressed blocker findings: 0/,
    );
  });

  test('startCorrection rejects a blocker that cites no frozen path without consuming the round', () => {
    let review = createReview({
      id: 'r-pathless',
      baseRef: 'HEAD',
      diffSha256: SHA,
      filesChanged: ['src/app.ts'],
      frozenFiles: [appFrozen],
      now: NOW,
    });
    review = captureFinding(review, finding('risk', { severity: 'blocker' }), LATER);
    for (const lens of ['readability', 'reliability', 'resilience'] as ReviewLens[]) {
      review = captureFinding(review, finding(lens), LATER);
    }
    const sealed = sealReview(review, EVEN_LATER);
    assert.equal(sealed.status, 'verdict_ready');
    assert.throws(
      () => startCorrection(sealed, T_CORRECTION),
      /blocker finding 0 cites no frozen path; correction scope cannot be derived/,
    );
    assert.equal(sealed.status, 'verdict_ready', 'a rejected start must not move the review to correcting');
    assert.equal(
      sealed.evidence.some((event) => event.kind === 'correction_started'),
      false,
      'a rejected start must not append correction_started or consume the round',
    );
    assert.equal(verifyReviewEvidence(sealed), true);
  });

  test('validateCorrection rejects a change outside the blocker-cited scope', () => {
    assert.throws(
      () => validateCorrection(addressed(), { diffSha256: NEW_SHA, frozenFiles: [appFrozen, otherChanged] }, T_VALIDATED),
      /correction changes a file outside the scope of blocker findings: src\/other\.ts/,
    );
  });

  test('validateCorrection rejects a cited file the correction left unchanged', () => {
    assert.throws(
      () => validateCorrection(addressed(), { diffSha256: NEW_SHA, frozenFiles: [appFrozen, otherFrozen] }, T_VALIDATED),
      /blocker-cited file unchanged by correction: src\/app\.ts/,
    );
  });

  test('validateCorrection rejects a recaptured manifest containing a new path outside the blocker scope', () => {
    assert.throws(
      () => validateCorrection(addressed(), { diffSha256: NEW_SHA, frozenFiles: [appFixed, otherFrozen, newFrozen] }, T_VALIDATED),
      /outside the scope of blocker findings: src\/new\.ts/,
    );
  });

  test('validateCorrection succeeds when a blocker-cited path drops out of the recaptured manifest', () => {
    const validated = validateCorrection(addressed(), { diffSha256: NEW_SHA, frozenFiles: [otherFrozen] }, T_VALIDATED);
    assert.equal(validated.status, 'verdict_ready');
    assert.equal(validated.verdict, 'approved');
    assert.deepEqual(validated.frozenFiles, [otherFrozen]);
    assert.equal(
      validated.frozenFiles.some((file) => file.path === 'src/app.ts'),
      false,
      'the adopted manifest must no longer contain the dropped cited path',
    );
    assert.deepEqual(validated.filesChanged, ['src/other.ts']);
    assert.equal(verifyReviewEvidence(validated), true);
  });

  test('validateCorrection rejects a deleted-flag flip on an uncited frozen entry', () => {
    assert.throws(
      () => validateCorrection(
        addressed(),
        { diffSha256: NEW_SHA, frozenFiles: [appFixed, { ...otherFrozen, deleted: true }] },
        T_VALIDATED,
      ),
      /outside the scope of blocker findings: src\/other\.ts/,
    );
  });

  test('validateCorrection ignores a binary flag a recapture adds to an entry an older build stored without it', () => {
    const binaryFrozen = { path: 'assets/logo.png', sha256: '8'.repeat(64), size: 40, lineCount: 1 };
    let review = createReview({
      id: 'r-corr-binary',
      baseRef: 'HEAD',
      diffSha256: SHA,
      filesChanged: ['src/app.ts', 'assets/logo.png'],
      frozenFiles: [appFrozen, binaryFrozen],
      now: NOW,
    });
    review = captureFinding(review, finding('risk', { severity: 'blocker', path: 'src/app.ts', line: 1 }), LATER);
    for (const lens of ['readability', 'reliability', 'resilience'] as ReviewLens[]) {
      review = captureFinding(review, finding(lens), LATER);
    }
    review = markFindingAddressed(startCorrection(sealReview(review, EVEN_LATER), T_CORRECTION), 0, {
      by: 'fixer',
      now: T_ADDRESSED,
    });
    // The uncited binary file is unchanged: the recapture only sets the flag the
    // older manifest never stored. A flag-only difference must not count as a
    // change outside the blocker scope.
    const validated = validateCorrection(
      review,
      { diffSha256: NEW_SHA, frozenFiles: [appFixed, { ...binaryFrozen, binary: true }] },
      T_VALIDATED,
    );
    assert.equal(validated.status, 'verdict_ready');
    assert.equal(validated.verdict, 'approved');
    // The cited file must still have changed for real: a flag-only difference on
    // it does not satisfy the "must have changed" rule.
    assert.throws(
      () => validateCorrection(
        addressed(),
        { diffSha256: NEW_SHA, frozenFiles: [{ ...appFrozen, binary: true }, otherFrozen] },
        T_VALIDATED,
      ),
      /blocker-cited file unchanged by correction: src\/app\.ts/,
    );
  });

  test('validateCorrection approves two blockers citing the same path and counts both addressed', () => {
    const validated = validateCorrection(
      twoBlockerAddressed(),
      { diffSha256: NEW_SHA, frozenFiles: [appFixed, otherFrozen] },
      T_VALIDATED,
    );
    assert.equal(validated.status, 'verdict_ready');
    assert.equal(validated.verdict, 'approved');
    const event = validated.evidence[validated.evidence.length - 1];
    assert.equal(event.kind, 'correction_validated');
    assert.equal(event.addressedCount, 2);
    assert.equal(verifyReviewEvidence(validated), true);
  });

  test('validateCorrection rejects when neither of two blockers is addressed, naming both indexes', () => {
    const correcting = startCorrection(twoBlockerSealed(), T_CORRECTION);
    assert.throws(
      () => validateCorrection(correcting, { diffSha256: NEW_SHA, frozenFiles: [appFixed, otherFrozen] }, T_VALIDATED),
      /unaddressed blocker findings: 0, 1/,
    );
  });

  // Two blockers, one per frozen path, so a correction can change both files.
  function twoPathBlockerSealed(): Review {
    let review = createReview({
      id: 'r-corr-two-path',
      baseRef: 'HEAD',
      diffSha256: SHA,
      filesChanged: ['src/app.ts', 'src/other.ts'],
      frozenFiles: [appFrozen, otherFrozen],
      now: NOW,
    });
    review = captureFinding(review, finding('risk', { severity: 'blocker', path: 'src/app.ts', line: 1 }), LATER);
    review = captureFinding(review, finding('readability', { severity: 'blocker', path: 'src/other.ts', line: 1 }), LATER);
    review = captureFinding(review, finding('reliability'), LATER);
    review = captureFinding(review, finding('resilience'), LATER);
    return sealReview(review, EVEN_LATER);
  }

  function twoPathAddressed(): Review {
    let review = startCorrection(twoPathBlockerSealed(), T_CORRECTION);
    review = markFindingAddressed(review, 0, { by: 'fixer', now: T_ADDRESSED });
    review = markFindingAddressed(review, 1, { by: 'fixer', now: T_ADDRESSED });
    return review;
  }

  test('validateCorrection refuses an over-budget correction with a message that names abandon', () => {
    const input = addressed();
    const before = JSON.parse(JSON.stringify(input)) as Review;
    const overBudget = { ...appFixed, lineCount: MAX_CORRECTION_CONTEXT_LINES + 1 };
    assert.throws(
      () => validateCorrection(input, { diffSha256: NEW_SHA, frozenFiles: [overBudget, otherFrozen] }, T_VALIDATED),
      (error: unknown) => {
        assert.ok(error instanceof CorrectionContextExceededError, `expected CorrectionContextExceededError, got: ${String(error)}`);
        assert.equal(error.name, 'CorrectionContextExceededError');
        assert.equal(error.lines, 20_001);
        assert.equal(error.limit, 20_000);
        assert.deepEqual(error.paths, ['src/app.ts']);
        assert.equal(
          error.message,
          'correction context exceeds the budget: 20001 lines across 1 changed file(s) (limit 20000) - ' +
            'the evidence is never truncated, so retrying cannot succeed: abandon this review (review_abandon) ' +
            'and review the change as smaller candidates',
        );
        return true;
      },
    );
    assert.deepEqual(input, before, 'a refused correction must not mutate the review it was given');
  });

  test('validateCorrection allows a correction exactly at the context budget', () => {
    const atLimit = { ...appFixed, lineCount: MAX_CORRECTION_CONTEXT_LINES };
    const validated = validateCorrection(
      addressed(),
      { diffSha256: NEW_SHA, frozenFiles: [atLimit, otherFrozen] },
      T_VALIDATED,
    );
    assert.equal(validated.status, 'verdict_ready');
    assert.equal(validated.verdict, 'approved');
    assert.deepEqual(validated.frozenFiles, [atLimit, otherFrozen]);
  });

  test('validateCorrection sums every changed blocker-cited file and names them all', () => {
    const app = { ...appFixed, lineCount: MAX_CORRECTION_CONTEXT_LINES };
    const other = { ...otherChanged, lineCount: 2 };
    assert.throws(
      () => validateCorrection(twoPathAddressed(), { diffSha256: NEW_SHA, frozenFiles: [app, other] }, T_VALIDATED),
      (error: unknown) => {
        assert.ok(error instanceof CorrectionContextExceededError, `expected CorrectionContextExceededError, got: ${String(error)}`);
        assert.equal(error.lines, MAX_CORRECTION_CONTEXT_LINES + 2);
        assert.deepEqual(error.paths, ['src/app.ts', 'src/other.ts']);
        assert.match(error.message, /20002 lines across 2 changed file\(s\)/);
        return true;
      },
    );
  });

  test('validateCorrection counts a deleted blocker-cited file as zero lines', () => {
    // app.ts drops out of the manifest (deleted) while other.ts sits exactly at
    // the budget: counting the deleted file's old lines would exceed it.
    const other = { ...otherChanged, lineCount: MAX_CORRECTION_CONTEXT_LINES };
    const validated = validateCorrection(twoPathAddressed(), { diffSha256: NEW_SHA, frozenFiles: [other] }, T_VALIDATED);
    assert.equal(validated.status, 'verdict_ready');
    assert.equal(validated.verdict, 'approved');
  });

  // A sealed blocker review carrying the frozen floor_two budget: 4 original
  // changed lines derive a budget of 2 (ADR 0024).
  function budgetBlockerSealed(): Review {
    let review = createReview({
      id: 'r-corr-budget',
      baseRef: 'HEAD',
      diffSha256: SHA,
      filesChanged: ['src/app.ts', 'src/other.ts'],
      frozenFiles: [appFrozen, otherFrozen],
      originalChangedLines: 4,
      correctionBudget: 2,
      correctionBudgetPolicy: 'floor_two',
      now: NOW,
    });
    review = captureFinding(review, finding('risk', { severity: 'blocker', path: 'src/app.ts', line: 1 }), LATER);
    for (const lens of ['readability', 'reliability', 'resilience'] as ReviewLens[]) {
      review = captureFinding(review, finding(lens), LATER);
    }
    return sealReview(review, EVEN_LATER);
  }

  function budgetAddressed(): Review {
    const correcting = startCorrection(budgetBlockerSealed(), T_CORRECTION, { 'src/app.ts': 'a'.repeat(40) });
    return markFindingAddressed(correcting, 0, { by: 'fixer', now: T_ADDRESSED });
  }

  test('createReview freezes the correction budget fields into the review and its started event', () => {
    const review = createReview({
      id: 'r-budget-create',
      baseRef: 'HEAD',
      diffSha256: SHA,
      filesChanged: ['src/app.ts'],
      originalChangedLines: 4,
      correctionBudget: 2,
      correctionBudgetPolicy: 'floor_two',
      now: NOW,
    });
    assert.equal(review.originalChangedLines, 4);
    assert.equal(review.correctionBudget, 2);
    assert.equal(review.correctionBudgetPolicy, 'floor_two');
    const started = review.evidence[0];
    assert.equal(started.kind, 'started');
    assert.equal(started.originalChangedLines, 4);
    assert.equal(started.correctionBudget, 2);
    assert.equal(started.correctionBudgetPolicy, 'floor_two');
    assert.equal(verifyReviewEvidence(review), true);
    assert.deepEqual(validateReviewShape(review), review);
    const persisted = parseProjectState({
      schemaVersion: 1,
      project: { rootPath: '/work/p', name: 'p' },
      createdAt: NOW,
      setups: {},
      tasks: [],
      reviews: [review],
    });
    assert.equal(persisted.reviews[0].originalChangedLines, 4);
    assert.equal(persisted.reviews[0].correctionBudget, 2);
    assert.equal(persisted.reviews[0].correctionBudgetPolicy, 'floor_two');
    assert.equal(persisted.reviews[0].evidence[0].correctionBudget, 2);
  });

  test('createReview refuses a budget that does not equal the floor_two derivation, and a wrong policy', () => {
    assert.throws(
      () =>
        createReview({
          id: 'r-budget-bad',
          baseRef: 'HEAD',
          diffSha256: SHA,
          filesChanged: ['src/app.ts'],
          originalChangedLines: 4,
          correctionBudget: 3,
          correctionBudgetPolicy: 'floor_two',
          now: NOW,
        }),
      /correctionBudget/,
    );
    assert.throws(
      () =>
        createReview({
          id: 'r-budget-bad-policy',
          baseRef: 'HEAD',
          diffSha256: SHA,
          filesChanged: ['src/app.ts'],
          originalChangedLines: 4,
          correctionBudget: 2,
          correctionBudgetPolicy: 'half',
          now: NOW,
        }),
      /floor_two/,
    );
  });

  test('tampering the stored correction budget breaks verification and shape validation', () => {
    const review = budgetBlockerSealed();
    assert.equal(verifyReviewEvidence(review), true);
    assert.equal(verifyReviewEvidence({ ...review, correctionBudget: 99 }), false);
    assert.equal(verifyReviewEvidence({ ...review, correctionBudgetPolicy: 'half' }), false);
    assert.equal(verifyReviewEvidence({ ...review, originalChangedLines: 100 }), false);
    assert.throws(() => validateReviewShape({ ...review, correctionBudget: 99 }), /correctionBudget/);
    assert.throws(() => validateReviewShape({ ...review, correctionBudgetPolicy: 'half' }), /floor_two/);
  });

  test('a stored budget without originalChangedLines fails verification and shape validation', () => {
    const review = budgetBlockerSealed();
    const stripped: Review = { ...review, originalChangedLines: undefined };
    assert.equal(verifyReviewEvidence(stripped), false);
    assert.throws(() => validateReviewShape(stripped), /originalChangedLines/);
    assert.throws(
      () =>
        parseProjectState({
          schemaVersion: 1,
          project: { rootPath: '/work/p', name: 'p' },
          createdAt: NOW,
          setups: {},
          tasks: [],
          reviews: [stripped],
        }),
      /originalChangedLines/,
    );
  });

  test('startCorrection stores the snapshot baseline on the correcting review', () => {
    const review = budgetAddressed();
    assert.deepEqual(review.correctionBaseline, { 'src/app.ts': 'a'.repeat(40) });
    assert.equal(verifyReviewEvidence(review), true);
    assert.deepEqual(validateReviewShape(review), review);
  });

  test('validateCorrection refuses actual lines over the frozen budget naming abandon, leaving the review unchanged', () => {
    const input = budgetAddressed();
    const before = JSON.parse(JSON.stringify(input)) as Review;
    assert.throws(
      () =>
        validateCorrection(
          input,
          { diffSha256: NEW_SHA, frozenFiles: [appFixed, otherFrozen] },
          T_VALIDATED,
          { 'src/app.ts': 3 },
        ),
      (error: unknown) => {
        assert.ok(error instanceof CorrectionBudgetExceededError, `expected CorrectionBudgetExceededError, got: ${String(error)}`);
        assert.equal(error.name, 'CorrectionBudgetExceededError');
        assert.equal(error.actualLines, 3);
        assert.equal(error.budget, 2);
        assert.deepEqual(error.paths, ['src/app.ts']);
        assert.equal(
          error.message,
          'correction exceeds its budget: 3 changed line(s) across 1 file(s) (budget 2) - ' +
            'abandon this review (review_abandon) and review the change as smaller candidates',
        );
        return true;
      },
    );
    assert.deepEqual(input, before, 'a budget refusal must not mutate the review it was given');
  });

  test('validateCorrection refuses a changed path with no actual-lines measurement instead of counting it as zero', () => {
    const input = budgetAddressed();
    const before = JSON.parse(JSON.stringify(input)) as Review;
    assert.throws(
      () =>
        validateCorrection(
          input,
          { diffSha256: NEW_SHA, frozenFiles: [appFixed, otherFrozen] },
          T_VALIDATED,
          {},
        ),
      /not measured/,
    );
    assert.throws(
      () =>
        validateCorrection(input, { diffSha256: NEW_SHA, frozenFiles: [appFixed, otherFrozen] }, T_VALIDATED),
      /not measured/,
    );
    assert.deepEqual(input, before, 'an unmeasured refusal must not mutate the review it was given');
  });

  test('startCorrection on a budgeted review requires a complete baseline for blocker-cited paths', () => {
    assert.throws(() => startCorrection(budgetBlockerSealed(), T_CORRECTION, {}), /baseline/);
    assert.throws(() => startCorrection(budgetBlockerSealed(), T_CORRECTION), /baseline/);
  });

  test('validateCorrection at exactly the frozen budget passes and records correctionActualLines', () => {
    const validated = validateCorrection(
      budgetAddressed(),
      { diffSha256: NEW_SHA, frozenFiles: [appFixed, otherFrozen] },
      T_VALIDATED,
      { 'src/app.ts': 2 },
    );
    assert.equal(validated.status, 'verdict_ready');
    assert.equal(validated.verdict, 'approved');
    assert.equal(validated.correctionActualLines, 2);
    assert.equal(verifyReviewEvidence(validated), true);
  });

  test('a legacy review without a frozen budget ignores correction line counts (context guard only)', () => {
    const validated = validateCorrection(
      addressed(),
      { diffSha256: NEW_SHA, frozenFiles: [appFixed, otherFrozen] },
      T_VALIDATED,
      { 'src/app.ts': 999_999 },
    );
    assert.equal(validated.status, 'verdict_ready');
    assert.equal(validated.verdict, 'approved');
    assert.equal(validated.correctionActualLines, undefined);
  });

  test('validateCorrection rejects a malformed recaptured manifest', () => {
    assert.throws(
      () => validateCorrection(addressed(), { diffSha256: NEW_SHA, frozenFiles: [{ path: 'src/app.ts', sha256: 'short', size: 1, lineCount: 1 }] }, T_VALIDATED),
      /invalid correction manifest/,
    );
  });

  test('validateCorrection approves when only blocker-cited files changed and every blocker is addressed', () => {
    const validated = validateCorrection(addressed(), { diffSha256: NEW_SHA, frozenFiles: [appFixed, otherFrozen] }, T_VALIDATED);
    assert.equal(validated.status, 'verdict_ready');
    assert.equal(validated.verdict, 'approved');
    assert.equal(validated.diffSha256, NEW_SHA);
    assert.deepEqual(validated.frozenFiles, [appFixed, otherFrozen]);
    assert.deepEqual(validated.filesChanged, ['src/app.ts', 'src/other.ts']);
    assert.equal(validated.updatedAt, T_VALIDATED);
    assert.deepEqual(
      validated.evidence.map((event) => event.kind),
      ['started', 'finding_captured', 'finding_captured', 'finding_captured', 'finding_captured', 'sealed', 'correction_started', 'finding_addressed', 'correction_validated'],
    );
    const event = validated.evidence[validated.evidence.length - 1];
    assert.equal(event.verdict, 'approved');
    assert.equal(event.findingsCount, 4);
    assert.equal(event.diffSha256, NEW_SHA);
    assert.equal(event.addressedCount, 1);
    assert.equal(verifyReviewEvidence(validated), true);
    const acked = acknowledgeReview(validated, { now: T_ACKED, by: 'ada' });
    assert.equal(acked.status, 'acknowledged');
    assert.equal(verifyReviewEvidence(acked), true);
  });

  test('tampering the corrected verdict or addressedBy breaks verification', () => {
    const validated = validateCorrection(addressed(), { diffSha256: NEW_SHA, frozenFiles: [appFixed, otherFrozen] }, T_VALIDATED);
    assert.equal(verifyReviewEvidence({ ...validated, verdict: 'changes_requested' }), false);
    const byTampered: Review = {
      ...validated,
      findings: validated.findings.map((finding, index) => (index === 0 ? { ...finding, addressedBy: 'mallory' } : finding)),
    };
    assert.equal(verifyReviewEvidence(byTampered), false);
  });

  test('tampering a correcting review status to verdict_ready mid-round breaks verification', () => {
    const mid: Review = { ...addressed(), status: 'verdict_ready' };
    assert.equal(verifyReviewEvidence(mid), false);
  });

  test('changing stored addressedBy after validation breaks verification and blocks acknowledgement', () => {
    const tampered: Review = {
      ...validated(),
      findings: validated().findings.map((finding, index) =>
        index === 0 ? { ...finding, addressedBy: 'mallory' } : finding),
    };
    assert.equal(verifyReviewEvidence(tampered), false);
    assert.throws(() => acknowledgeReview(tampered, { now: T_ACKED, by: 'ada' }), /evidence chain is broken/);
  });

  test('a duplicate finding_addressed event rechained internally still fails the cross-check and blocks validation', () => {
    const source = addressed();
    const duplicated = source.evidence.filter((event) => event.kind === 'finding_addressed')[0];
    const evidence = rechainEvidence([...source.evidence, { ...duplicated }]);
    // The internal chain stays valid: only the duplicate cross-check can fail.
    assertHashesAgree(evidence);
    assert.equal(evidence[evidence.length - 1].kind, 'finding_addressed');
    const tampered: Review = { ...source, evidence };
    assert.equal(verifyReviewEvidence(tampered), false);
    assert.throws(
      () => validateCorrection(tampered, { diffSha256: NEW_SHA, frozenFiles: [appFixed, otherFrozen] }, T_VALIDATED),
      /evidence chain is broken/,
    );
  });

  test('an incremented correction_validated addressedCount rechained internally fails verification and blocks acknowledgement', () => {
    const source = validated();
    const evidence = rechainEvidence(source.evidence.map((event) =>
      event.kind === 'correction_validated' ? { ...event, addressedCount: (event.addressedCount ?? 0) + 1 } : event));
    assertHashesAgree(evidence);
    const tampered: Review = { ...source, evidence };
    assert.equal(verifyReviewEvidence(tampered), false);
    assert.throws(() => acknowledgeReview(tampered, { now: T_ACKED, by: 'ada' }), /evidence chain is broken/);
  });

  test('a sealed changes_requested review forced to correcting without correction_started fails verification and blocks addressing', () => {
    const forced: Review = { ...blockerSealed(), status: 'correcting' };
    assert.equal(forced.evidence.some((event) => event.kind === 'correction_started'), false);
    assert.equal(verifyReviewEvidence(forced), false);
    assert.throws(() => markFindingAddressed(forced, 0, { by: 'fixer', now: T_ADDRESSED }), /evidence chain is broken/);
  });

  test('a correcting review with an empty evidence chain fails verification and blocks addressing and validation', () => {
    const correctingReview = correcting();
    const { evidence: _strippedEvidence, ...rawWithoutEvidence } = correctingReview;
    const stripped = validateReviewShape(rawWithoutEvidence);
    assert.equal(stripped.status, 'correcting');
    assert.deepEqual(stripped.evidence, []);
    assert.equal(verifyReviewEvidence(stripped), false);
    assert.throws(() => markFindingAddressed(stripped, 0, { by: 'fixer', now: T_ADDRESSED }), /evidence chain is broken/);
    assert.throws(
      () => validateCorrection(stripped, { diffSha256: NEW_SHA, frozenFiles: [appFixed, otherFrozen] }, T_VALIDATED),
      /evidence chain is broken/,
    );
  });

  test('a correction-completed review stripped of evidence rebuilds a chain that fails verification and blocks the next transition', () => {
    // The stored review still carries the correction marks and a sealed
    // approved verdict, but rebuildEvidence can only reproduce capture and
    // sealed events: the rebuilt chain omits correction_started,
    // finding_addressed and correction_validated, so verification fails and
    // the transition must fail closed instead of minting that chain.
    const source = validated();
    assert.equal(source.verdict, 'approved');
    assert.equal(source.findings.some((finding) => finding.addressedBy !== undefined), true);
    const { evidence: _strippedEvidence, policyHash: _strippedPolicyHash, frozenPolicyContent: _strippedFrozenPolicyContent, generation: _strippedGeneration, ...rawWithoutEvidence } = source;
    const stripped = validateReviewShape(rawWithoutEvidence);
    assert.deepEqual(stripped.evidence, []);
    assert.equal(verifyReviewEvidence(stripped), true, 'an empty chain alone verifies trivially');
    assert.throws(() => acknowledgeReview(stripped, { now: T_ACKED, by: 'ada' }), /evidence chain is broken/);
    const { verdict: _strippedVerdict, status: _strippedStatus, ...rawCapturing } = rawWithoutEvidence;
    const recapturing = validateReviewShape({ ...rawCapturing, status: 'capturing' });
    assert.throws(() => captureFinding(recapturing, finding('readability'), T_ACKED), /evidence chain is broken/);
  });

  test('a legacy verdict_ready review without evidence starts correction, addresses and validates with a rebuilt chain', () => {
    const sealed = blockerSealed();
    const { evidence: _strippedEvidence, policyHash: _strippedPolicyHash, frozenPolicyContent: _strippedFrozenPolicyContent, generation: _strippedGeneration, ...rawWithoutEvidence } = sealed;
    const legacy = validateReviewShape(rawWithoutEvidence);
    assert.equal(legacy.status, 'verdict_ready');
    assert.deepEqual(legacy.evidence, []);
    assert.equal(verifyReviewEvidence(legacy), true);
    const correctingReview = startCorrection(legacy, T_CORRECTION);
    assert.equal(correctingReview.status, 'correcting');
    assert.equal(verifyReviewEvidence(correctingReview), true);
    const addressedReview = markFindingAddressed(correctingReview, 0, { by: 'fixer', now: T_ADDRESSED });
    const validated = validateCorrection(addressedReview, { diffSha256: NEW_SHA, frozenFiles: [appFixed, otherFrozen] }, T_VALIDATED);
    assert.equal(validated.status, 'verdict_ready');
    assert.equal(validated.verdict, 'approved');
    assert.equal(verifyReviewEvidence(validated), true);
    assert.deepEqual(
      validated.evidence.map((event) => event.kind),
      ['started', 'finding_captured', 'finding_captured', 'finding_captured', 'finding_captured', 'sealed', 'correction_started', 'finding_addressed', 'correction_validated'],
    );
  });

  test('an acknowledged event after correction_started without correction_validated fails verification', () => {
    const source = addressed();
    const acknowledgedEvent: ReviewEvidenceEvent = {
      seq: source.evidence.length,
      kind: 'acknowledged',
      at: T_ACKED,
      prevHash: REVIEW_EVIDENCE_GENESIS,
      hash: REVIEW_EVIDENCE_GENESIS,
      ackBy: 'ada',
      verdict: 'approved',
      diffSha256: source.diffSha256,
    };
    const tampered: Review = {
      ...source,
      status: 'acknowledged',
      verdict: 'approved',
      acknowledgedAt: T_ACKED,
      ackBy: 'ada',
      evidence: rechainEvidence([...source.evidence, acknowledgedEvent]),
    };
    assert.equal(tampered.evidence.some((event) => event.kind === 'correction_started'), true);
    assert.equal(tampered.evidence.some((event) => event.kind === 'correction_validated'), false);
    assertHashesAgree(tampered.evidence);
    assert.equal(verifyReviewEvidence(tampered), false);
  });

  test('validateReviewShape rejects a correcting review without the changes_requested verdict', () => {
    const review = correcting();
    assert.deepEqual(validateReviewShape(review), review);
    const { verdict: _omittedVerdict, ...withoutVerdict } = review;
    assert.throws(
      () => validateReviewShape(withoutVerdict),
      /correcting review must carry the changes_requested verdict/,
    );
    assert.throws(
      () => validateReviewShape({ ...review, verdict: 'approved' }),
      /correcting review must carry the changes_requested verdict/,
    );
  });

  test('addressed fields must appear together in validateReviewShape and the state parser; correcting parses', () => {
    const review = correcting();
    assert.deepEqual(validateReviewShape(review), review);
    const mismatched = {
      ...addressed(),
      findings: addressed().findings.map((finding, index) =>
        index === 0
          ? { lens: finding.lens, severity: finding.severity, path: finding.path, line: finding.line, message: finding.message, recordedAt: finding.recordedAt, addressedBy: 'fixer' }
          : finding),
    };
    assert.throws(() => validateReviewShape(mismatched), /addressedBy and addressedAt must appear together/);
    const persisted = {
      schemaVersion: 1,
      project: { rootPath: '/work/p', name: 'p' },
      createdAt: NOW,
      setups: {},
      tasks: [],
      reviews: [review],
    };
    assert.equal(parseProjectState(persisted).reviews[0].status, 'correcting');
    assert.throws(
      () => parseProjectState({ ...persisted, reviews: [mismatched] }),
      /addressedBy and addressedAt must appear together/,
    );
  });
});

describe('finding refutation', () => {
  const T_REFUTED = '2026-01-01T02:30:00.000Z';
  const T_CORRECTION = '2026-01-01T03:00:00.000Z';
  const T_ADDRESSED = '2026-01-01T04:00:00.000Z';
  const T_VALIDATED = '2026-01-01T05:00:00.000Z';
  const NEW_SHA = 'c'.repeat(64);
  const appFrozen = { path: 'src/app.ts', sha256: 'b'.repeat(64), size: 10, lineCount: 2 };
  const otherFrozen = { path: 'src/other.ts', sha256: 'd'.repeat(64), size: 5, lineCount: 1 };
  const goneFrozen = { path: 'src/gone.ts', sha256: 'a'.repeat(64), size: 0, lineCount: 0, deleted: true };
  const appFixed = { path: 'src/app.ts', sha256: 'e'.repeat(64), size: 12, lineCount: 3 };
  const otherChanged = { path: 'src/other.ts', sha256: 'f'.repeat(64), size: 6, lineCount: 1 };

  function refutableReview(): Review {
    let review = createReview({
      id: 'r-refute',
      baseRef: 'HEAD',
      diffSha256: SHA,
      filesChanged: ['src/app.ts', 'src/other.ts'],
      frozenFiles: [appFrozen, otherFrozen, goneFrozen],
      now: NOW,
    });
    review = captureFinding(review, finding('risk', { severity: 'blocker', path: 'src/app.ts', line: 1 }), LATER);
    for (const lens of ['readability', 'reliability', 'resilience'] as ReviewLens[]) {
      review = captureFinding(review, finding(lens), LATER);
    }
    return review;
  }

  function refutedReview(): Review {
    return refuteFinding(refutableReview(), 0, {
      by: 'refuter',
      reason: 'false positive: guarded upstream',
      path: 'src/app.ts',
      line: 1,
      now: T_REFUTED,
    });
  }

  // Blocker A (index 0, src/app.ts) is refuted with a citation during
  // capturing; blocker B (index 1, src/other.ts) stays unrefuted.
  function citedRefutedAndUnrefuted(): Review {
    let review = createReview({
      id: 'r-refute-cited',
      baseRef: 'HEAD',
      diffSha256: SHA,
      filesChanged: ['src/app.ts', 'src/other.ts'],
      frozenFiles: [appFrozen, otherFrozen],
      now: NOW,
    });
    review = captureFinding(review, finding('risk', { severity: 'blocker', path: 'src/app.ts', line: 1 }), LATER);
    review = captureFinding(review, finding('readability', { severity: 'blocker', path: 'src/other.ts', line: 1 }), LATER);
    review = captureFinding(review, finding('reliability'), LATER);
    review = captureFinding(review, finding('resilience'), LATER);
    return refuteFinding(review, 0, {
      by: 'refuter',
      reason: 'false positive: guarded upstream',
      path: 'src/app.ts',
      line: 1,
      now: T_REFUTED,
    });
  }

  function citedRefutedAddressed(): Review {
    const sealed = sealReview(citedRefutedAndUnrefuted(), EVEN_LATER);
    const correcting = startCorrection(sealed, T_CORRECTION);
    return markFindingAddressed(correcting, 1, { by: 'fixer', now: T_ADDRESSED });
  }

  test('refuteFinding stamps the blocker immutably and appends a finding_refuted event that verifies', () => {
    const before = refutableReview();
    const after = refuteFinding(before, 0, {
      by: ' refuter ',
      reason: ' false positive: guarded upstream ',
      path: 'src/app.ts',
      line: 1,
      now: T_REFUTED,
    });
    assert.equal(before.findings[0].refutedBy, undefined, 'refutation must not mutate the source review');
    assert.equal(after.findings[0].refutedBy, 'refuter');
    assert.equal(after.findings[0].refutedReason, 'false positive: guarded upstream');
    assert.equal(after.findings[0].refutedAt, T_REFUTED);
    assert.equal(after.findings[0].refutedPath, 'src/app.ts');
    assert.equal(after.findings[0].refutedLine, 1);
    assert.equal(after.updatedAt, T_REFUTED);
    const event = after.evidence[after.evidence.length - 1];
    assert.equal(event.kind, 'finding_refuted');
    assert.equal(event.findingIndex, 0);
    assert.equal(event.attestedBy, 'refuter');
    assert.equal(event.message, 'false positive: guarded upstream');
    assert.equal(event.path, 'src/app.ts');
    assert.equal(event.line, 1);
    assert.equal(event.at, T_REFUTED);
    assert.equal(verifyReviewEvidence(after), true);
    assert.deepEqual(validateReviewShape(after), after);
  });

  test('refuteFinding rejects a sealed review, out-of-range index, non-blocker, double refute and bad by/reason', () => {
    const sealed = sealReview(refutableReview(), EVEN_LATER);
    assert.throws(
      () => refuteFinding(sealed, 0, { by: 'refuter', reason: 'nope', now: T_REFUTED }),
      /cannot refute findings on a verdict_ready review/,
    );
    assert.throws(
      () => refuteFinding(refutableReview(), 99, { by: 'refuter', reason: 'nope', now: T_REFUTED }),
      /finding index out of range: 99/,
    );
    assert.throws(
      () => refuteFinding(refutableReview(), 1, { by: 'refuter', reason: 'nope', now: T_REFUTED }),
      /only blocker findings can be refuted/,
    );
    assert.throws(
      () => refuteFinding(refutedReview(), 0, { by: 'refuter', reason: 'again', now: T_REFUTED }),
      /finding already refuted: 0/,
    );
    assert.throws(
      () => refuteFinding(refutableReview(), 0, { by: '   ', reason: 'nope', now: T_REFUTED }),
      /invalid finding refutation: by must be at most 200 characters/,
    );
    assert.throws(
      () => refuteFinding(refutableReview(), 0, { by: 'x'.repeat(201), reason: 'nope', now: T_REFUTED }),
      /invalid finding refutation: by must be at most 200 characters/,
    );
    assert.throws(
      () => refuteFinding(refutableReview(), 0, { by: 'refuter', reason: '   ', now: T_REFUTED }),
      /invalid finding refutation: reason must be 1\.\.2000 trimmed characters/,
    );
    assert.throws(
      () => refuteFinding(refutableReview(), 0, { by: 'refuter', reason: 'x'.repeat(2001), now: T_REFUTED }),
      /invalid finding refutation: reason must be 1\.\.2000 trimmed characters/,
    );
  });

  test('refuteFinding rejects a citation line without a path, line 0 and a non-integer line', () => {
    assert.throws(
      () => refuteFinding(refutableReview(), 0, { by: 'refuter', reason: 'nope', line: 1, now: T_REFUTED }),
      /invalid finding refutation/,
    );
    assert.throws(
      () => refuteFinding(refutableReview(), 0, { by: 'refuter', reason: 'nope', path: 'src/app.ts', line: 0, now: T_REFUTED }),
      /invalid finding refutation/,
    );
    assert.throws(
      () => refuteFinding(refutableReview(), 0, { by: 'refuter', reason: 'nope', path: 'src/app.ts', line: 1.5, now: T_REFUTED }),
      /invalid finding refutation/,
    );
  });

  test('refuteFinding validates the citation against the frozen candidate exactly like captureFinding', () => {
    assert.throws(
      () => refuteFinding(refutableReview(), 0, { by: 'refuter', reason: 'nope', path: 'src/unknown.ts', line: 1, now: T_REFUTED }),
      /finding path is not in frozen candidate: src\/unknown\.ts/,
    );
    assert.throws(
      () => refuteFinding(refutableReview(), 0, { by: 'refuter', reason: 'nope', path: 'src/gone.ts', now: T_REFUTED }),
      /finding cites a deleted frozen file: src\/gone\.ts/,
    );
    assert.throws(
      () => refuteFinding(refutableReview(), 0, { by: 'refuter', reason: 'nope', path: 'src/app.ts', line: 99, now: T_REFUTED }),
      /finding line exceeds frozen candidate: src\/app\.ts:99/,
    );
    // An empty legacy manifest rejects any path citation but allows pathless refutation.
    let legacy = createReview({ id: 'r-refute-legacy', baseRef: 'HEAD', diffSha256: SHA, filesChanged: [], now: NOW });
    legacy = captureFinding(legacy, finding('risk', { severity: 'blocker' }), LATER);
    assert.throws(
      () => refuteFinding(legacy, 0, { by: 'refuter', reason: 'nope', path: 'src/app.ts', line: 1, now: T_REFUTED }),
      /finding path is not in frozen candidate: src\/app\.ts/,
    );
    const pathless = refuteFinding(legacy, 0, { by: 'refuter', reason: 'lens-level false positive', now: T_REFUTED });
    assert.equal(pathless.findings[0].refutedBy, 'refuter');
    assert.equal(pathless.findings[0].refutedPath, undefined);
    assert.equal(verifyReviewEvidence(pathless), true);
  });

  test('a sole refuted blocker seals approved; a refuted plus an unrefuted blocker still requests changes', () => {
    const approved = sealReview(refutedReview(), EVEN_LATER);
    assert.equal(approved.verdict, 'approved');
    assert.equal(verifyReviewEvidence(approved), true);

    let review = createReview({
      id: 'r-refute-two',
      baseRef: 'HEAD',
      diffSha256: SHA,
      filesChanged: ['src/app.ts'],
      frozenFiles: [appFrozen],
      now: NOW,
    });
    review = captureFinding(review, finding('risk', { severity: 'blocker', path: 'src/app.ts', line: 1 }), LATER);
    review = captureFinding(review, finding('readability', { severity: 'blocker', path: 'src/app.ts', line: 2 }), LATER);
    review = captureFinding(review, finding('reliability'), LATER);
    review = captureFinding(review, finding('resilience'), LATER);
    review = refuteFinding(review, 0, { by: 'refuter', reason: 'guarded upstream', path: 'src/app.ts', line: 1, now: T_REFUTED });
    const sealed = sealReview(review, EVEN_LATER);
    assert.equal(sealed.verdict, 'changes_requested');
    assert.equal(verifyReviewEvidence(sealed), true);
  });

  test('tampering refutedBy or refutedReason after refutation breaks verification and blocks sealing', () => {
    const source = refutedReview();
    const byTampered: Review = {
      ...source,
      findings: source.findings.map((item, index) => (index === 0 ? { ...item, refutedBy: 'mallory' } : item)),
    };
    assert.equal(verifyReviewEvidence(byTampered), false);
    assert.throws(() => sealReview(byTampered, EVEN_LATER), /evidence chain is broken/);
    const reasonTampered: Review = {
      ...source,
      findings: source.findings.map((item, index) => (index === 0 ? { ...item, refutedReason: 'tampered reason' } : item)),
    };
    assert.equal(verifyReviewEvidence(reasonTampered), false);
    assert.throws(() => sealReview(reasonTampered, EVEN_LATER), /evidence chain is broken/);
  });

  test('tampering stored refutedPath to another frozen path after a cited refutation breaks verification', () => {
    const source = refutedReview();
    assert.equal(source.findings[0].refutedPath, 'src/app.ts');
    const tampered: Review = {
      ...source,
      findings: source.findings.map((item, index) => (index === 0 ? { ...item, refutedPath: 'src/other.ts' } : item)),
    };
    assert.equal(verifyReviewEvidence(tampered), false);
  });

  test('tampering stored refutedAt after refutation breaks verification', () => {
    const source = refutedReview();
    const tampered: Review = {
      ...source,
      findings: source.findings.map((item, index) =>
        index === 0 ? { ...item, refutedAt: '2026-01-01T09:00:00.000Z' } : item),
    };
    assert.equal(verifyReviewEvidence(tampered), false);
  });

  test('a finding carrying both refutedBy and addressedBy fails verification even though its shape is valid', () => {
    const corrected = validateCorrection(
      citedRefutedAddressed(),
      { diffSha256: NEW_SHA, frozenFiles: [appFrozen, otherChanged] },
      T_VALIDATED,
    );
    assert.equal(verifyReviewEvidence(corrected), true);
    const both: Review = {
      ...corrected,
      findings: corrected.findings.map((item, index) =>
        index === 0 ? { ...item, addressedBy: 'mallory', addressedAt: T_ADDRESSED } : item),
    };
    assert.doesNotThrow(() => validateReviewShape(both));
    assert.equal(verifyReviewEvidence(both), false);
  });

  test('correction ignores a pathless refuted blocker: only the cited blocker needs addressing', () => {
    let review = createReview({
      id: 'r-refute-corr',
      baseRef: 'HEAD',
      diffSha256: SHA,
      filesChanged: ['src/app.ts', 'src/other.ts'],
      frozenFiles: [appFrozen, otherFrozen],
      now: NOW,
    });
    review = captureFinding(review, finding('risk', { severity: 'blocker' }), LATER);
    review = captureFinding(review, finding('readability', { severity: 'blocker', path: 'src/app.ts', line: 2 }), LATER);
    review = captureFinding(review, finding('reliability'), LATER);
    review = captureFinding(review, finding('resilience'), LATER);
    review = refuteFinding(review, 0, { by: 'refuter', reason: 'lens-level false positive', now: T_REFUTED });
    const sealed = sealReview(review, EVEN_LATER);
    assert.equal(sealed.verdict, 'changes_requested');
    const correcting = startCorrection(sealed, T_CORRECTION);
    assert.equal(correcting.status, 'correcting');
    assert.throws(
      () => markFindingAddressed(correcting, 0, { by: 'fixer', now: T_ADDRESSED }),
      /refuted finding cannot be addressed: 0/,
    );
    assert.throws(
      () => validateCorrection(correcting, { diffSha256: NEW_SHA, frozenFiles: [appFixed, otherFrozen] }, T_VALIDATED),
      /unaddressed blocker findings: 1/,
    );
    const addressed = markFindingAddressed(correcting, 1, { by: 'fixer', now: T_ADDRESSED });
    const validated = validateCorrection(addressed, { diffSha256: NEW_SHA, frozenFiles: [appFixed, otherFrozen] }, T_VALIDATED);
    assert.equal(validated.status, 'verdict_ready');
    assert.equal(validated.verdict, 'approved');
    const event = validated.evidence[validated.evidence.length - 1];
    assert.equal(event.kind, 'correction_validated');
    assert.equal(event.addressedCount, 1);
    assert.equal(verifyReviewEvidence(validated), true);
  });

  test('correction scope excludes a cited refuted blocker path: changing it alongside the unrefuted blocker path rejects', () => {
    const sealed = sealReview(citedRefutedAndUnrefuted(), EVEN_LATER);
    assert.equal(sealed.verdict, 'changes_requested');
    const correcting = startCorrection(sealed, T_CORRECTION);
    const addressed = markFindingAddressed(correcting, 1, { by: 'fixer', now: T_ADDRESSED });
    assert.equal(addressed.findings[0].refutedBy, 'refuter');
    assert.equal(addressed.findings[1].addressedBy, 'fixer');
    assert.throws(
      () => validateCorrection(addressed, { diffSha256: NEW_SHA, frozenFiles: [appFixed, otherChanged] }, T_VALIDATED),
      /outside the scope of blocker findings: src\/app\.ts/,
    );
  });

  test('correction approves when only the unrefuted blocker path changes and the cited refuted blocker path is unchanged', () => {
    const validated = validateCorrection(
      citedRefutedAddressed(),
      { diffSha256: NEW_SHA, frozenFiles: [appFrozen, otherChanged] },
      T_VALIDATED,
    );
    assert.equal(validated.status, 'verdict_ready');
    assert.equal(validated.verdict, 'approved');
    const event = validated.evidence[validated.evidence.length - 1];
    assert.equal(event.kind, 'correction_validated');
    assert.equal(event.addressedCount, 1);
    assert.equal(verifyReviewEvidence(validated), true);
  });

  test('a legacy refuted finding rebuilds a finding_refuted event into the chain on the next capture', () => {
    const source = refutedReview();
    const { evidence: _strippedEvidence, policyHash: _strippedPolicyHash, frozenPolicyContent: _strippedFrozenPolicyContent, generation: _strippedGeneration, ...rawWithoutEvidence } = source;
    const legacy = validateReviewShape(rawWithoutEvidence);
    assert.deepEqual(legacy.evidence, []);
    assert.equal(verifyReviewEvidence(legacy), true);
    const T_LATE = '2026-01-01T02:45:00.000Z';
    const after = captureFinding(legacy, finding('risk'), T_LATE);
    assert.ok(
      after.evidence.some((event) => event.kind === 'finding_refuted' && event.findingIndex === 0),
      `rebuilt chain must include finding_refuted: ${JSON.stringify(after.evidence.map((event) => event.kind))}`,
    );
    assert.equal(verifyReviewEvidence(after), true);
  });

  test('partial refuted fields and refutedLine without refutedPath reject in both parsers', () => {
    const source = refutedReview();
    assert.deepEqual(validateReviewShape(source), source);
    const persisted = {
      schemaVersion: 1,
      project: { rootPath: '/work/p', name: 'p' },
      createdAt: NOW,
      setups: {},
      tasks: [],
      reviews: [source],
    };
    assert.deepEqual(parseProjectState(persisted).reviews[0], source);
    const partial = {
      ...source,
      findings: source.findings.map((item, index) => {
        if (index !== 0) return item;
        const { refutedAt: _at, refutedReason: _reason, ...rest } =
          item as typeof item & { refutedAt?: string; refutedReason?: string };
        return rest;
      }),
    };
    assert.throws(() => validateReviewShape(partial), /refutedAt, refutedBy and refutedReason must appear together/);
    assert.throws(() => parseProjectState({ ...persisted, reviews: [partial] }), /refutedAt, refutedBy and refutedReason must appear together/);
    const lineOnly = {
      ...source,
      findings: source.findings.map((item, index) => {
        if (index !== 0) return item;
        const { refutedPath: _path, ...rest } = item as typeof item & { refutedPath?: string };
        return rest;
      }),
    };
    assert.throws(() => validateReviewShape(lineOnly), /refutedLine requires refutedPath/);
    assert.throws(() => parseProjectState({ ...persisted, reviews: [lineOnly] }), /refutedLine requires refutedPath/);
  });
});

describe('artifact admission binding', () => {
  function frozenReview(id = 'r-admit', diffSha256 = SHA): Review {
    return createReview({
      id,
      baseRef: 'HEAD',
      diffSha256,
      filesChanged: ['src/app.ts'],
      frozenFiles: [{ path: 'src/app.ts', sha256: 'b'.repeat(64), size: 100, lineCount: 20 }],
      now: NOW,
    });
  }

  function admissionCode(error: unknown): string {
    assert.ok(error instanceof ArtifactAdmissionError, `expected ArtifactAdmissionError, got: ${String(error)}`);
    assert.equal((error as ArtifactAdmissionError).name, 'ArtifactAdmissionError');
    return (error as ArtifactAdmissionError).code;
  }

  test('artifactSubjectFor is deterministic per review/lens/role and differs across lens, role, review id and diff', () => {
    const review = frozenReview();
    const capture = artifactSubjectFor(review, 'risk', 'capture');
    assert.match(capture, /^[0-9a-f]{64}$/);
    assert.equal(artifactSubjectFor(review, 'risk', 'capture'), capture);
    assert.notEqual(artifactSubjectFor(review, 'readability', 'capture'), capture);
    assert.notEqual(artifactSubjectFor(review, 'risk', 'refute'), capture);
    assert.notEqual(artifactSubjectFor(frozenReview('r-other'), 'risk', 'capture'), capture);
    assert.notEqual(artifactSubjectFor(frozenReview('r-admit', 'c'.repeat(64)), 'risk', 'capture'), capture);
  });

  test('captureFinding stores a 64-hex artifactDigest equal to captureArtifactDigest and its event carries the same digest', () => {
    const review = frozenReview();
    const after = captureFinding(review, finding('risk', { path: 'src/app.ts', line: 3, attestedBy: 'lens-1' }), LATER);
    const stored = after.findings[0];
    assert.match(stored.artifactDigest ?? '', /^[0-9a-f]{64}$/);
    const { artifactDigest: _digest, refutationDigest: _refutationDigest, ...withoutDigests } = stored;
    assert.equal(stored.artifactDigest, captureArtifactDigest(review, withoutDigests));
    assert.equal(after.evidence[after.evidence.length - 1].artifactDigest, stored.artifactDigest);
    assert.equal(verifyReviewEvidence(after), true);
  });

  test('a caller-supplied wrong artifactDigest refuses with binding_mismatch and stores nothing', () => {
    const review = frozenReview();
    assert.throws(
      () =>
        captureFinding(
          review,
          finding('risk', { path: 'src/app.ts', line: 3, artifactDigest: 'd'.repeat(64) }),
          LATER,
        ),
      (error: unknown) =>
        admissionCode(error) === 'binding_mismatch' &&
        (error as Error).message ===
          'artifact digest mismatch for lens "risk": the finding does not bind to this review\'s frozen subject',
    );
    assert.equal(review.findings.length, 0);
  });

  test('an out-of-scope capture path refuses with out_of_scope and keeps the scope message', () => {
    const review = frozenReview();
    assert.throws(
      () => captureFinding(review, finding('risk', { path: 'src/nope.ts', line: 1 }), LATER),
      (error: unknown) =>
        admissionCode(error) === 'out_of_scope' &&
        (error as Error).message === 'finding path is not in frozen candidate: src/nope.ts',
    );
  });

  test('a malformed finding refuses with incomplete and keeps the invalid finding message', () => {
    const review = frozenReview();
    assert.throws(
      () => captureFinding(review, finding('risk', { message: '   ' }), LATER),
      (error: unknown) => admissionCode(error) === 'incomplete' && /invalid finding:/.test((error as Error).message),
    );
  });

  test('self-refutation by the capturing identity refuses with binding_mismatch while a different refuter stores refutationDigest', () => {
    let review = frozenReview();
    review = captureFinding(
      review,
      finding('risk', { severity: 'blocker', path: 'src/app.ts', line: 1, attestedBy: 'lens-1' }),
      LATER,
    );
    assert.throws(
      () => refuteFinding(review, 0, { by: ' lens-1 ', reason: 'not real', now: EVEN_LATER }),
      (error: unknown) =>
        admissionCode(error) === 'binding_mismatch' &&
        (error as Error).message === 'a finding cannot be refuted by the identity that captured it',
    );
    assert.equal(review.findings[0].refutedBy, undefined, 'a refused refutation must store nothing');
    const after = refuteFinding(review, 0, {
      by: 'refuter-2',
      reason: 'guarded upstream',
      path: 'src/app.ts',
      line: 1,
      now: EVEN_LATER,
    });
    const stored = after.findings[0];
    assert.match(stored.refutationDigest ?? '', /^[0-9a-f]{64}$/);
    assert.equal(
      stored.refutationDigest,
      refutationArtifactDigest(review, 0, { by: 'refuter-2', reason: 'guarded upstream', path: 'src/app.ts', line: 1 }),
    );
    assert.equal(after.evidence[after.evidence.length - 1].refutationDigest, stored.refutationDigest);
    assert.equal(verifyReviewEvidence(after), true);
  });

  test('tampering a stored finding message, artifactDigest or refutationDigest breaks verification', () => {
    let review = frozenReview();
    review = captureFinding(
      review,
      finding('risk', { severity: 'blocker', path: 'src/app.ts', line: 1, attestedBy: 'lens-1' }),
      LATER,
    );
    const wrongDigest = (digest: string | undefined) => (digest === '0'.repeat(64) ? '1'.repeat(64) : '0'.repeat(64));
    const messageTampered: Review = {
      ...review,
      findings: review.findings.map((item) => ({ ...item, message: 'tampered message' })),
    };
    assert.equal(verifyReviewEvidence(messageTampered), false);
    const digestTampered: Review = {
      ...review,
      findings: review.findings.map((item) => ({ ...item, artifactDigest: wrongDigest(item.artifactDigest) })),
    };
    assert.equal(verifyReviewEvidence(digestTampered), false);

    const refuted = refuteFinding(review, 0, { by: 'refuter-2', reason: 'guarded upstream', now: EVEN_LATER });
    const refutationTampered: Review = {
      ...refuted,
      findings: refuted.findings.map((item) => ({ ...item, refutationDigest: wrongDigest(item.refutationDigest) })),
    };
    assert.equal(verifyReviewEvidence(refutationTampered), false);
  });

  test('a legacy finding and events with digests stripped uniformly still verify', () => {
    let review = frozenReview();
    review = captureFinding(
      review,
      finding('risk', { severity: 'blocker', path: 'src/app.ts', line: 1, attestedBy: 'lens-1' }),
      LATER,
    );
    review = refuteFinding(review, 0, { by: 'refuter-2', reason: 'guarded upstream', now: EVEN_LATER });
    assert.equal(verifyReviewEvidence(review), true);
    const strippedFindings = review.findings.map((item) => {
      const { artifactDigest: _a, refutationDigest: _r, ...rest } = item;
      return rest;
    });
    let prevHash = REVIEW_EVIDENCE_GENESIS;
    const strippedEvidence = review.evidence.map((event) => {
      const { artifactDigest: _a, refutationDigest: _r, ...rest } = event;
      const rechained = { ...rest, prevHash };
      const hash = hashEvidenceEvent({ ...rechained, hash: event.hash });
      prevHash = hash;
      return { ...rechained, hash };
    });
    const legacy: Review = { ...review, findings: strippedFindings, evidence: strippedEvidence };
    assert.equal(verifyReviewEvidence(legacy), true);
  });
});

describe('lineage and receipts', () => {
  const T_SEALED = '2026-01-01T01:00:00.000Z';
  const T_ACKED = '2026-01-01T02:00:00.000Z';
  const T_ACKED_LATER = '2026-01-01T03:00:00.000Z';

  function approvedSealed(id = 'r-1'): Review {
    let review = createReview({ id, baseRef: 'HEAD', diffSha256: SHA, filesChanged: ['src/app.ts'], now: NOW });
    for (const lens of ['risk', 'readability', 'reliability', 'resilience'] as ReviewLens[]) {
      review = captureFinding(review, finding(lens), LATER);
    }
    return sealReview(review, T_SEALED);
  }

  test('a review started without supersedes is a root with no lineage id', () => {
    assert.equal(baseReview().lineageId, undefined);
    assert.equal(baseReview().supersedes, undefined);
  });

  test('superseding a root review sets supersedes and inherits the superseded id as lineage', () => {
    const original = baseReview();
    const replacement = resolveSupersession([original], original.id);
    assert.equal(replacement.supersedes, 'r-1');
    assert.equal(replacement.lineageId, 'r-1');
  });

  test('superseding a nested review inherits its lineage id instead of chaining to the immediate parent', () => {
    const root = baseReview();
    const second = resolveSupersession([root], root.id);
    const nested: Review = { ...baseReview(), id: 'r-2', lineageId: second.lineageId, supersedes: second.supersedes };
    const third = resolveSupersession([root, nested], 'r-2');
    assert.equal(third.supersedes, 'r-2');
    assert.equal(third.lineageId, 'r-1', 'the whole chain keeps one lineage id');
  });

  test('superseding an unknown review id is rejected', () => {
    assert.throws(() => resolveSupersession([baseReview()], 'r-nope'), /superseded review not found: r-nope/);
  });

  test('superseding an acknowledged review is rejected', () => {
    const acked = acknowledgeReview(approvedSealed(), { now: T_ACKED });
    assert.throws(() => resolveSupersession([acked], acked.id), /cannot supersede an acknowledged review: r-1/);
  });

  test('receiptIdFor is deterministic and changes with the acknowledgedAt, verdict and diff', () => {
    const acked = acknowledgeReview(approvedSealed(), { now: T_ACKED });
    const id = receiptIdFor(acked, T_ACKED);
    assert.match(id, /^[0-9a-f]{64}$/);
    assert.equal(receiptIdFor(acked, T_ACKED), id, 'same inputs must produce the same receipt id');
    assert.notEqual(receiptIdFor(acked, T_ACKED_LATER), id, 'a different acknowledgedAt must change the id');
    assert.notEqual(receiptIdFor({ ...acked, verdict: 'changes_requested' }, T_ACKED), id, 'a different verdict must change the id');
    assert.notEqual(receiptIdFor({ ...acked, diffSha256: 'b'.repeat(64) }, T_ACKED), id, 'a different diff must change the id');
  });

  test('acknowledging a root approved review attaches a receipt whose lineage is the review itself', () => {
    const acked = acknowledgeReview(approvedSealed(), { now: T_ACKED });
    assert.ok(acked.receipt, 'ack must attach a receipt');
    assert.equal(acked.receipt.id, receiptIdFor(acked, T_ACKED));
    assert.equal(acked.receipt.verdict, 'approved');
    assert.equal(acked.receipt.acknowledgedAt, T_ACKED);
    assert.equal(acked.receipt.diffSha256, SHA);
    assert.equal(acked.receipt.lineageId, 'r-1', 'a root receipt names its own review as lineage');
  });

  test('a receipt on a superseding review carries the inherited lineage id', () => {
    const original = baseReview();
    const lineage = resolveSupersession([original], original.id);
    let replacement = createReview({
      id: 'r-2',
      baseRef: 'HEAD',
      diffSha256: SHA,
      filesChanged: ['src/app.ts'],
      now: NOW,
      lineageId: lineage.lineageId,
      supersedes: lineage.supersedes,
    });
    for (const lens of ['risk', 'readability', 'reliability', 'resilience'] as ReviewLens[]) {
      replacement = captureFinding(replacement, finding(lens), LATER);
    }
    const acked = acknowledgeReview(sealReview(replacement, T_SEALED), { now: T_ACKED });
    assert.equal(acked.receipt?.lineageId, 'r-1');
  });

  test('validateReviewShape accepts lineage, supersedes and a receipt and rejects malformed ones', () => {
    const acked = acknowledgeReview(approvedSealed(), { now: T_ACKED });
    const withLineage: Review = { ...acked, lineageId: 'r-0', supersedes: 'r-0' };
    assert.deepEqual(validateReviewShape(withLineage), withLineage);
    assert.throws(() => validateReviewShape({ ...acked, lineageId: '' }), /invalid review shape: lineageId/);
    assert.throws(() => validateReviewShape({ ...acked, supersedes: 7 }), /invalid review shape: supersedes/);
    assert.throws(
      () => validateReviewShape({ ...acked, receipt: { ...acked.receipt!, id: 'short' } }),
      /invalid review shape: receipt\.id/,
    );
    assert.throws(
      () => validateReviewShape({ ...acked, receipt: { ...acked.receipt!, verdict: 'maybe' } }),
      /invalid review shape: receipt\.verdict/,
    );
    assert.throws(
      () => validateReviewShape({ ...acked, status: 'verdict_ready', receipt: acked.receipt }),
      /invalid review shape: receipt is only valid on an acknowledged review/,
    );
  });

  test('the state parser roundtrips lineage and receipts and rejects a malformed receipt', () => {
    const acked = acknowledgeReview(approvedSealed(), { now: T_ACKED });
    const withLineage: Review = { ...acked, lineageId: 'r-0', supersedes: 'r-0' };
    const base = { schemaVersion: 1, project: { rootPath: '/work/p', name: 'p' }, createdAt: NOW, setups: {}, tasks: [] };
    const parsed = parseProjectState({ ...base, reviews: [withLineage] }).reviews[0];
    assert.deepEqual(parsed.receipt, acked.receipt);
    assert.equal(parsed.lineageId, 'r-0', 'the parser must keep lineageId');
    assert.equal(parsed.supersedes, 'r-0', 'the parser must keep supersedes');
    assert.throws(
      () => parseProjectState({ ...base, reviews: [{ ...acked, receipt: { ...acked.receipt, lineageId: '' } }] }),
      /receipt\.lineageId/,
    );
    assert.throws(
      () => parseProjectState({ ...base, reviews: [{ ...acked, status: 'verdict_ready' }] }),
      /receipt is only valid on an acknowledged review/,
    );
  });
});

describe('recovery provenance (R1)', () => {
  const FROZEN = { path: 'src/app.ts', sha256: 'b'.repeat(64), size: 100, lineCount: 20 };

  function recovery(overrides: Partial<RecoveryProvenance> = {}): RecoveryProvenance {
    return {
      predecessorLineageId: 'r-1',
      predecessorRevision: 3,
      disposition: 'scope_changed',
      reason: '  scope moved  ',
      actor: '  maintainer  ',
      consumedCorrectionAttempts: 0,
      consumedCorrectionLines: 0,
      ...overrides,
    };
  }

  function recoveryReview(overrides: Partial<RecoveryProvenance> = {}): Review {
    return createReview({
      id: 'r-2',
      lineageId: 'r-1',
      supersedes: 'r-1',
      baseRef: 'HEAD',
      diffSha256: SHA,
      filesChanged: ['src/app.ts'],
      frozenFiles: [FROZEN],
      originalChangedLines: 10,
      correctionBudget: 5,
      correctionBudgetPolicy: 'floor_two',
      recovery: recovery(overrides),
      now: NOW,
    });
  }

  function sealedBlockerWithRecovery(overrides: Partial<RecoveryProvenance>): Review {
    let review = recoveryReview(overrides);
    review = captureFinding(review, finding('risk', { severity: 'blocker', path: 'src/app.ts', line: 1 }), LATER);
    for (const lens of ['readability', 'reliability', 'resilience'] as ReviewLens[]) {
      review = captureFinding(review, finding(lens), LATER);
    }
    return sealReview(review, EVEN_LATER);
  }

  test('createReview freezes recovery into the started event and verification passes', () => {
    const review = recoveryReview();
    assert.equal(review.recovery?.disposition, 'scope_changed');
    assert.equal(review.recovery?.reason, 'scope moved', 'reason is stored trimmed');
    assert.equal(review.recovery?.actor, 'maintainer', 'actor is stored trimmed');
    assert.deepEqual(review.evidence[0].recovery, review.recovery, 'the started event carries the frozen recovery');
    assert.equal(verifyReviewEvidence(review), true);
    assert.deepEqual(validateReviewShape(review), review);
    const persisted = parseProjectState({
      schemaVersion: 1,
      project: { rootPath: '/work/p', name: 'p' },
      createdAt: NOW,
      setups: {},
      tasks: [],
      reviews: [review],
    });
    assert.deepEqual(persisted.reviews[0].recovery, review.recovery, 'the state parser roundtrips recovery');
    assert.deepEqual(persisted.reviews[0].evidence[0].recovery, review.recovery);
  });

  test('a tampered stored recovery disposition or reason breaks verification', () => {
    const review = recoveryReview();
    assert.equal(
      verifyReviewEvidence({ ...review, recovery: { ...review.recovery!, disposition: 'invalidated' } }),
      false,
    );
    assert.equal(
      verifyReviewEvidence({ ...review, recovery: { ...review.recovery!, reason: 'rewritten after the fact' } }),
      false,
    );
    assert.throws(
      () => validateReviewShape({ ...review, recovery: { ...review.recovery!, disposition: 'escalated' } }),
      /recovery/,
    );
    assert.throws(
      () =>
        parseProjectState({
          schemaVersion: 1,
          project: { rootPath: '/work/p', name: 'p' },
          createdAt: NOW,
          setups: {},
          tasks: [],
          reviews: [{ ...review, recovery: { ...review.recovery!, disposition: 'escalated' } }],
        }),
      /recovery/,
    );
  });

  test('validateRecoveryProvenance refuses the mirrored invalid matrix', () => {
    assert.doesNotThrow(() => validateRecoveryProvenance(recovery(), 'r-2', 5));
    assert.throws(
      () => validateRecoveryProvenance(recovery({ predecessorLineageId: 'r-2' }), 'r-2', 5),
      /predecessorLineageId/,
    );
    assert.throws(
      () => validateRecoveryProvenance(recovery({ disposition: 'escalated' }), 'r-2', 5),
      /maintainerAuthorization/,
    );
    assert.throws(
      () => validateRecoveryProvenance(recovery({ evidenceRefs: ['a'.repeat(64)] }), 'r-2', 5),
      /evidenceRefs/,
    );
    assert.throws(
      () =>
        validateRecoveryProvenance(
          recovery({ disposition: 'invalidated', consumedCorrectionAttempts: 1, consumedCorrectionLines: 0 }),
          'r-2',
          5,
        ),
      /scope_changed/,
    );
    assert.throws(
      () => validateRecoveryProvenance(recovery({ consumedCorrectionAttempts: 0, consumedCorrectionLines: 1 }), 'r-2', 5),
      /consumedCorrectionLines/,
    );
    assert.throws(
      () => validateRecoveryProvenance(recovery({ consumedCorrectionAttempts: 1, consumedCorrectionLines: 6 }), 'r-2', 5),
      /consumedCorrectionLines/,
    );
    assert.doesNotThrow(() =>
      validateRecoveryProvenance(
        recovery({ disposition: 'escalated', maintainerAuthorization: 'approved by maintainer', evidenceRefs: ['a'.repeat(64)] }),
        'r-2',
        5,
      ),
    );
  });

  test('createReview with recovery requires a correction budget to bound consumed lines', () => {
    assert.throws(
      () =>
        createReview({
          id: 'r-2',
          baseRef: 'HEAD',
          diffSha256: SHA,
          filesChanged: ['src/app.ts'],
          recovery: recovery(),
          now: NOW,
        }),
      /correctionBudget/,
    );
  });

  test('startCorrection refuses when predecessor recovery already consumed the one correction attempt', () => {
    const sealed = sealedBlockerWithRecovery({ consumedCorrectionAttempts: 1, consumedCorrectionLines: 2 });
    assert.equal(verifyReviewEvidence(sealed), true);
    assert.throws(
      () => startCorrection(sealed, '2026-01-01T03:00:00.000Z'),
      /correction round already consumed by predecessor recovery/,
    );
  });

  test('startCorrection proceeds normally when scope_changed recovery consumed no attempt', () => {
    const sealed = sealedBlockerWithRecovery({ consumedCorrectionAttempts: 0, consumedCorrectionLines: 0 });
    const correcting = startCorrection(sealed, '2026-01-01T03:00:00.000Z', { 'src/app.ts': 'blob-before' });
    assert.equal(correcting.status, 'correcting');
    assert.equal(verifyReviewEvidence(correcting), true);
  });
});

describe('project state reviews field', () => {
  const oldState = {
    schemaVersion: 1,
    project: { rootPath: '/work/p', name: 'p' },
    createdAt: NOW,
    setups: {},
    tasks: [],
  };

  test('initialState includes an empty reviews array', () => {
    assert.deepEqual(initialState('/work/p', NOW).reviews, []);
  });

  test('an older persisted state without reviews loads with reviews defaulting to []', () => {
    assert.deepEqual(parseProjectState(oldState).reviews, []);
  });

  test('a persisted state with reviews roundtrips unchanged', () => {
    const review = acknowledgeReview(sealReview(reviewWithAllLenses(), LATER), { now: EVEN_LATER, by: 'ada' });
    const state = { ...parseProjectState(oldState), reviews: [review] };
    assert.deepEqual(parseProjectState(state), state);
  });

  test('wrong-typed reviews or entries missing required fields reject', () => {
    assert.throws(() => parseProjectState({ ...oldState, reviews: 'nope' }), /invalid gentle-mcp state/);
    assert.throws(() => parseProjectState({ ...oldState, reviews: [{ id: 'r-1' }] }), /invalid gentle-mcp state/);
  });
});

describe('risk plan and consent', () => {
  const passiveRisk = assessRisk([{ path: 'README.md', size: 1 }]);
  const mediumRisk = assessRisk([{ path: 'src/app.ts', size: 1 }]);
  const highRisk = assessRisk([{ path: '.env', size: 1 }]);

  // risk.ts owns the plan; review.ts keeps a runtime copy only because its
  // value import cannot be resolved when this test file runs as TypeScript.
  // This guard is what keeps the two copies from drifting apart silently.
  test('review.ts lens plan agrees with the single owner in risk.ts', () => {
    for (const tier of ['passive', 'medium', 'high'] as const) {
      assert.deepEqual(requiredLensesForTier(tier), requiredLensesForTierFromRisk(tier), `${tier} plan`);
    }
  });

  function reviewWithRisk(risk = mediumRisk): Review {
    return createReview({
      id: 'r-risk',
      baseRef: 'HEAD',
      diffSha256: SHA,
      filesChanged: ['src/app.ts'],
      risk,
      now: NOW,
    });
  }

  test('createReview stores the risk assessment normalized: reasons sorted unique and lenses canonical', () => {
    const review = createReview({
      id: 'r-risk-normalized',
      baseRef: 'HEAD',
      diffSha256: SHA,
      filesChanged: ['src/app.ts'],
      risk: {
        tier: 'high',
        reasons: ['source code', 'auth path', 'auth path'],
        requiredLenses: ['resilience', 'risk', 'readability', 'reliability'],
      },
      now: NOW,
    });
    assert.deepEqual(review.risk, {
      tier: 'high',
      reasons: ['auth path', 'source code'],
      requiredLenses: ['risk', 'readability', 'reliability', 'resilience'],
    });
  });

  test('a passive review seals approved with zero findings', () => {
    const review = createReview({ id: 'r-passive', baseRef: 'HEAD', diffSha256: SHA, filesChanged: ['README.md'], risk: passiveRisk, now: NOW });
    assert.deepEqual(review.risk?.requiredLenses, []);
    assert.equal(verdictFor(review), 'approved');
    const sealed = sealReview(review, LATER);
    assert.equal(sealed.verdict, 'approved');
    assert.equal(sealed.findings.length, 0);
    assert.equal(verifyReviewEvidence(sealed), true);
  });

  test('a medium review cannot seal with zero findings but seals once the reliability lens has a finding', () => {
    const review = reviewWithRisk(mediumRisk);
    assert.throws(() => verdictFor(review), /review is incomplete: missing lenses: reliability/);
    const withFinding = captureFinding(review, finding('reliability'), LATER);
    assert.equal(verdictFor(withFinding), 'approved');
    assert.equal(sealReview(withFinding, EVEN_LATER).verdict, 'approved');
  });

  test('a selected lens plan is frozen with its reason in the started event and survives verification and persistence', () => {
    const review = createReview({
      id: 'r-selected',
      baseRef: 'HEAD',
      diffSha256: SHA,
      filesChanged: ['src/app.ts'],
      risk: highRisk,
      selectedLenses: ['reliability'],
      lensSelectionReason: 'only reliability can regress here',
      now: NOW,
    });
    assert.deepEqual(review.selectedLenses, ['reliability']);
    assert.equal(review.lensSelectionReason, 'only reliability can regress here');
    assert.deepEqual(review.evidence[0].selectedLenses, ['reliability']);
    assert.equal(review.evidence[0].lensSelectionReason, 'only reliability can regress here');
    assert.deepEqual(lensPlanFor(review), ['reliability']);
    assert.equal(verifyReviewEvidence(review), true);
    assert.deepEqual(validateReviewShape(review), review);
    const persisted = parseProjectState({
      schemaVersion: 1,
      project: { rootPath: '/work/p', name: 'p' },
      createdAt: NOW,
      setups: {},
      tasks: [],
      reviews: [review],
    });
    assert.deepEqual(persisted.reviews[0].selectedLenses, ['reliability']);
    assert.equal(persisted.reviews[0].lensSelectionReason, 'only reliability can regress here');
    const sealed = sealReview(captureFinding(review, finding('reliability'), LATER), EVEN_LATER);
    assert.equal(sealed.verdict, 'approved');
  });

  test('a tampered stored selectedLens plan or reason breaks verification', () => {
    const review = createReview({
      id: 'r-selected-tamper',
      baseRef: 'HEAD',
      diffSha256: SHA,
      filesChanged: ['src/app.ts'],
      risk: highRisk,
      selectedLenses: ['reliability'],
      lensSelectionReason: 'only reliability can regress here',
      now: NOW,
    });
    assert.equal(verifyReviewEvidence({ ...review, selectedLenses: ['risk', 'reliability'] }), false);
    assert.equal(verifyReviewEvidence({ ...review, lensSelectionReason: 'a different story' }), false);
    assert.equal(verifyReviewEvidence({ ...review, selectedLenses: undefined }), false);
  });

  test('an agent escalation is frozen trimmed in the started event and the stored review, and survives verification and persistence', () => {
    const reason = 'no test would catch a regression here';
    const review = createReview({
      id: 'r-escalated',
      baseRef: 'HEAD',
      diffSha256: SHA,
      filesChanged: ['README.md'],
      risk: escalateAssessment(passiveRisk, { item: 6, reason: `  ${reason}  ` }),
      agentEscalation: { item: 6, reason: `  ${reason}  ` },
      now: NOW,
    });
    assert.deepEqual(review.agentEscalation, { item: 6, reason });
    assert.deepEqual(review.evidence[0].agentEscalation, { item: 6, reason });
    assert.equal(review.risk?.tier, 'high');
    assert.equal(verifyReviewEvidence(review), true);
    assert.deepEqual(validateReviewShape(review), review);
    const persisted = parseProjectState({
      schemaVersion: 1,
      project: { rootPath: '/work/p', name: 'p' },
      createdAt: NOW,
      setups: {},
      tasks: [],
      reviews: [review],
    });
    assert.deepEqual(persisted.reviews[0].agentEscalation, { item: 6, reason });
    assert.deepEqual(persisted.reviews[0].evidence[0].agentEscalation, { item: 6, reason });
  });

  test('a tampered stored agent escalation breaks verification in both directions', () => {
    const review = createReview({
      id: 'r-escalated-tamper',
      baseRef: 'HEAD',
      diffSha256: SHA,
      filesChanged: ['README.md'],
      risk: escalateAssessment(passiveRisk, { item: 6, reason: 'no test would catch a regression here' }),
      agentEscalation: { item: 6, reason: 'no test would catch a regression here' },
      now: NOW,
    });
    assert.equal(
      verifyReviewEvidence({ ...review, agentEscalation: { item: 2, reason: 'no test would catch a regression here' } }),
      false,
    );
    assert.equal(verifyReviewEvidence({ ...review, agentEscalation: undefined }), false);
  });

  test('an agent escalation on a non-high review fails verification and shape', () => {
    const tampered: Review = {
      ...reviewWithRisk(mediumRisk),
      agentEscalation: { item: 1, reason: 'data could be destroyed' },
    };
    assert.equal(verifyReviewEvidence(tampered), false);
    assert.throws(() => validateReviewShape(tampered), /agentEscalation/);
  });

  test('a legacy review without a selected plan seals against its frozen risk requiredLenses', () => {
    const review = reviewWithRisk(highRisk);
    assert.equal(review.selectedLenses, undefined);
    assert.deepEqual(lensPlanFor(review), ['risk', 'readability', 'reliability', 'resilience']);
    let complete = review;
    for (const lens of ['risk', 'readability', 'reliability', 'resilience'] as ReviewLens[]) {
      complete = captureFinding(complete, finding(lens), LATER);
    }
    assert.equal(sealReview(complete, EVEN_LATER).verdict, 'approved');
  });

  test('capture outside the frozen lens plan refuses naming the plan', () => {
    const review = createReview({
      id: 'r-selected-capture',
      baseRef: 'HEAD',
      diffSha256: SHA,
      filesChanged: ['src/app.ts'],
      risk: highRisk,
      selectedLenses: ['reliability'],
      lensSelectionReason: 'only reliability can regress here',
      now: NOW,
    });
    assert.throws(
      () => captureFinding(review, finding('risk'), LATER),
      /lens "risk" is not in this review's selected lens plan \(reliability\)/,
    );
  });

  test('capture on a passive review refuses every lens because its plan is empty', () => {
    const review = createReview({
      id: 'r-passive-capture',
      baseRef: 'HEAD',
      diffSha256: SHA,
      filesChanged: ['README.md'],
      risk: passiveRisk,
      now: NOW,
    });
    assert.deepEqual(lensPlanFor(review), []);
    assert.throws(() => captureFinding(review, finding('risk'), LATER), /is not in this review's selected lens plan/);
  });

  test('a high review requires all four lenses and legacy reviews without risk do too', () => {
    const high = reviewWithRisk(highRisk);
    const partial = captureFinding(high, finding('risk'), LATER);
    assert.throws(
      () => verdictFor(partial),
      /review is incomplete: missing lenses: readability, reliability, resilience/,
    );
    assert.throws(
      () => verdictFor(baseReview()),
      /review is incomplete: missing lenses: risk, readability, reliability, resilience/,
    );
    let complete = high;
    for (const lens of ['risk', 'readability', 'reliability', 'resilience'] as ReviewLens[]) {
      complete = captureFinding(complete, finding(lens), LATER);
    }
    assert.equal(verdictFor(complete), 'approved');
  });

  test('the started event carries the risk tier and a downgraded stored tier breaks verification and the next transition', () => {
    const review = reviewWithRisk(mediumRisk);
    assert.equal(review.evidence[0].riskTier, 'medium');
    assert.equal(baseReview().evidence[0].riskTier, undefined, 'legacy reviews carry no tier in the started event');
    assert.equal(verifyReviewEvidence(review), true);

    const downgraded: Review = { ...review, risk: { ...review.risk!, tier: 'passive' } };
    assert.equal(verifyReviewEvidence(downgraded), false);
    assert.throws(() => captureFinding(downgraded, finding('risk'), LATER), /evidence chain is broken/);
  });

  test('a persisted risk without its started-event tier is a broken chain', () => {
    const review = reviewWithRisk(mediumRisk);
    const stripped: Review = {
      ...review,
      evidence: review.evidence.map((event, index) => {
        if (index !== 0) return event;
        const { riskTier: _tier, ...rest } = event;
        return { ...rest, hash: hashEvidenceEvent({ ...rest, hash: '' } as ReviewEvidenceEvent) };
      }),
    };
    assert.equal(verifyReviewEvidence(stripped), false);
  });

  test('a risk-carrying review stripped of evidence is rejected by the shape parser; a legacy review without risk still loads', () => {
    const review = reviewWithRisk(highRisk);
    const { evidence: _strippedEvidence, ...rawWithoutEvidence } = review;
    assert.throws(() => validateReviewShape(rawWithoutEvidence), /risk requires an evidence chain/);

    const { evidence: _legacyEvidence, policyHash: _legacyPolicyHash, frozenPolicyContent: _legacyFrozenPolicyContent, generation: _legacyGeneration, ...rawLegacy } = baseReview();
    const legacy = validateReviewShape(rawLegacy);
    assert.deepEqual(legacy.evidence, []);
    assert.equal(verifyReviewEvidence(legacy), true);
  });

  test('a hand-edited risk review with an empty chain fails verification and cannot seal or capture', () => {
    const review = reviewWithRisk(highRisk);
    const forged: Review = {
      ...review,
      evidence: [],
      risk: { tier: 'passive', reasons: [], requiredLenses: [] },
    };
    assert.equal(verifyReviewEvidence(forged), false);
    assert.throws(() => sealReview(forged, LATER), /evidence chain is broken/);
    assert.throws(() => captureFinding(forged, finding('risk'), LATER), /evidence chain is broken/);
    // The stored tier is what makes it impossible: the same review without
    // risk is a legacy review and still rebuilds.
    const { risk: _storedRisk, policyHash: _forgedPolicyHash, frozenPolicyContent: _forgedFrozenPolicyContent, generation: _forgedGeneration, ...legacyRaw } = forged;
    const legacy = legacyRaw as Review;
    assert.equal(verifyReviewEvidence(legacy), true);
    assert.equal(verifyReviewEvidence(captureFinding(legacy, finding('risk'), LATER)), true);
  });

  test('validateReviewShape rejects a lens plan that does not match the tier and unsorted reasons', () => {
    const review = reviewWithRisk(mediumRisk);
    assert.deepEqual(validateReviewShape(review), review);
    assert.throws(
      () => validateReviewShape({ ...review, risk: { ...review.risk!, requiredLenses: ['risk', 'readability'] } }),
      /risk\.requiredLenses does not match the tier/,
    );
    assert.throws(
      () => validateReviewShape({ ...review, risk: { ...review.risk!, reasons: ['source code', 'auth path'] } }),
      /risk\.reasons/,
    );
    assert.throws(() => validateReviewShape({ ...review, risk: { ...review.risk!, tier: 'extreme' } }), /risk\.tier/);
    const persisted = {
      schemaVersion: 1,
      project: { rootPath: '/work/p', name: 'p' },
      createdAt: NOW,
      setups: {},
      tasks: [],
      reviews: [review],
    };
    assert.deepEqual(parseProjectState(persisted).reviews[0].risk, review.risk);
    assert.throws(
      () => parseProjectState({ ...persisted, reviews: [{ ...review, risk: { ...review.risk!, requiredLenses: [] } }] }),
      /risk\.requiredLenses does not match the tier/,
    );
  });

  test('validateReviewShape accepts an optional binary frozen flag and rejects a non-boolean', () => {
    const review = createReview({
      id: 'r-binary',
      baseRef: 'HEAD',
      diffSha256: SHA,
      filesChanged: ['logo.png'],
      frozenFiles: [{ path: 'logo.png', sha256: SHA, size: 4, lineCount: 1, binary: true }],
      now: NOW,
    });
    assert.equal(validateReviewShape(review).frozenFiles[0].binary, true);
    assert.throws(
      () => validateReviewShape({ ...review, frozenFiles: [{ ...review.frozenFiles[0], binary: 'yes' }] }),
      /binary must be a boolean/,
    );
  });
});

const execFileAsync = promisify(execFile);

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  return String(stdout);
}

async function tempGitRepo(): Promise<string> {
  const root = mkdtempSync(join(tmpdir(), 'gentle-mcp-review-git-'));
  await git(root, 'init', '-q');
  await git(root, 'config', 'user.email', 'test@gentle-mcp.local');
  await git(root, 'config', 'user.name', 'gentle-mcp test');
  await git(root, 'config', 'commit.gpgsign', 'false');
  writeFileSync(join(root, 'tracked.txt'), 'one\n');
  await git(root, 'add', '.');
  await git(root, 'commit', '-q', '-m', 'initial');
  return root;
}

describe('git diff capture adapter', () => {
  test('a clean tree captures a stable hash and no changed files', async () => {
    const root = await tempGitRepo();
    const first = await captureDiff(root);
    const second = await captureDiff(root);
    assert.match(first.diffSha256, /^[0-9a-f]{64}$/);
    assert.equal(first.diffSha256, second.diffSha256);
    assert.deepEqual(first.filesChanged, []);
    assert.equal(first.baseRef, 'HEAD');
  });

  test('a modified tracked file changes the hash and appears in filesChanged', async () => {
    const root = await tempGitRepo();
    const clean = await captureDiff(root);
    writeFileSync(join(root, 'tracked.txt'), 'two\n');
    const dirty = await captureDiff(root);
    assert.notEqual(dirty.diffSha256, clean.diffSha256);
    assert.deepEqual(dirty.filesChanged, ['tracked.txt']);
  });

  test('the frozen manifest records modified, untracked and deleted files with hashes and line counts', async () => {
    const root = await tempGitRepo();
    writeFileSync(join(root, 'gone.txt'), 'bye\n');
    await git(root, 'add', '.');
    await git(root, 'commit', '-q', '-m', 'add gone');
    writeFileSync(join(root, 'tracked.txt'), 'one\ntwo');
    writeFileSync(join(root, 'brand-new.txt'), 'alpha\nbeta\n');
    unlinkSync(join(root, 'gone.txt'));
    const capture = await captureDiff(root);
    const byPath = new Map(capture.frozenFiles.map((file) => [file.path, file]));
    assert.deepEqual(capture.filesChanged, ['brand-new.txt', 'gone.txt', 'tracked.txt']);
    assert.equal(byPath.get('tracked.txt')?.sha256, createHash('sha256').update('one\ntwo').digest('hex'));
    assert.equal(byPath.get('tracked.txt')?.lineCount, 2);
    assert.equal(byPath.get('brand-new.txt')?.sha256, createHash('sha256').update('alpha\nbeta\n').digest('hex'));
    assert.equal(byPath.get('brand-new.txt')?.lineCount, 2);
    assert.equal(byPath.get('gone.txt')?.deleted, true);
    assert.equal(byPath.get('gone.txt')?.lineCount, 0);
  });

  test('a project nested in a repo subdirectory freezes project-relative paths with real hashes', async () => {
    const root = await tempGitRepo();
    const sub = join(root, 'sub');
    mkdirSync(sub);
    writeFileSync(join(sub, 'f.txt'), 'one\n');
    await git(root, 'add', '.');
    await git(root, 'commit', '-q', '-m', 'add sub file');
    writeFileSync(join(sub, 'f.txt'), 'one\ntwo\n');
    writeFileSync(join(sub, 'new.txt'), 'fresh\n');
    const capture = await captureDiff(sub);
    assert.deepEqual(capture.filesChanged, ['f.txt', 'new.txt']);
    const byPath = new Map(capture.frozenFiles.map((file) => [file.path, file]));
    assert.equal(byPath.get('f.txt')?.sha256, createHash('sha256').update('one\ntwo\n').digest('hex'));
    assert.equal(byPath.get('f.txt')?.lineCount, 2);
    assert.equal(byPath.get('f.txt')?.deleted, undefined);
    assert.equal(byPath.get('new.txt')?.sha256, createHash('sha256').update('fresh\n').digest('hex'));
  });

  test('a nested project with a same-named nested dir keeps the untracked path unambiguous', async () => {
    const root = await tempGitRepo();
    const sub = join(root, 'sub');
    mkdirSync(join(sub, 'sub'), { recursive: true });
    writeFileSync(join(sub, 'sub', 'f.txt'), 'nested real\n');
    const capture = await captureDiff(sub);
    assert.deepEqual(capture.filesChanged, ['sub/f.txt']);
    const entry = capture.frozenFiles.find((file) => file.path === 'sub/f.txt');
    assert.equal(entry?.sha256, createHash('sha256').update('nested real\n').digest('hex'));
    assert.equal(entry?.deleted, undefined);
  });

  test('an untracked file is included and its content affects the hash', async () => {
    const root = await tempGitRepo();
    const clean = await captureDiff(root);
    writeFileSync(join(root, 'new-file.txt'), 'draft\n');
    const withNew = await captureDiff(root);
    assert.notEqual(withNew.diffSha256, clean.diffSha256);
    assert.deepEqual(withNew.filesChanged, ['new-file.txt']);
    writeFileSync(join(root, 'new-file.txt'), 'draft v2\n');
    const edited = await captureDiff(root);
    assert.notEqual(edited.diffSha256, withNew.diffSha256);
    assert.deepEqual(edited.filesChanged, ['new-file.txt']);
  });

  test('a non-git directory is rejected as not a git repository', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gentle-mcp-review-nogit-'));
    await assert.rejects(() => captureDiff(root), /not a git repository/);
  });

  test('an explicit baseRef commit is used as the diff base', async () => {
    const root = await tempGitRepo();
    writeFileSync(join(root, 'tracked.txt'), 'two\n');
    await git(root, 'add', '.');
    await git(root, 'commit', '-q', '-m', 'second');
    writeFileSync(join(root, 'tracked.txt'), 'three\n');
    const fromParent = await captureDiff(root, 'HEAD~1');
    assert.equal(fromParent.baseRef, 'HEAD~1');
    assert.deepEqual(fromParent.filesChanged, ['tracked.txt']);
    const fromHead = await captureDiff(root);
    assert.notEqual(fromParent.diffSha256, fromHead.diffSha256);
  });

  test('a diff larger than the 8 MiB cap is rejected', async () => {
    const root = await tempGitRepo();
    const big = join(root, 'big.bin');
    writeFileSync(big, '');
    truncateSync(big, 8 * 1024 * 1024 + 1);
    await assert.rejects(() => captureDiff(root), /diff too large/);
  });

  test('an untracked non-ASCII filename appears under its real name and its bytes affect the hash', async () => {
    const root = await tempGitRepo();
    writeFileSync(join(root, 'café.md'), 'draft\n');
    const first = await captureDiff(root);
    assert.deepEqual(first.filesChanged, ['café.md']);
    writeFileSync(join(root, 'café.md'), 'draft v2\n');
    const edited = await captureDiff(root);
    assert.deepEqual(edited.filesChanged, ['café.md']);
    assert.notEqual(edited.diffSha256, first.diffSha256);
  });

  test('a tracked non-ASCII filename appears in filesChanged unquoted', async () => {
    const root = await tempGitRepo();
    writeFileSync(join(root, 'café-tracked.txt'), 'one\n');
    await git(root, 'add', 'café-tracked.txt');
    await git(root, 'commit', '-q', '-m', 'add café file');
    writeFileSync(join(root, 'café-tracked.txt'), 'two\n');
    const captured = await captureDiff(root);
    assert.deepEqual(captured.filesChanged, ['café-tracked.txt']);
  });

  test('an ignored file inside an untracked directory is excluded from filesChanged and the hash', async () => {
    const root = await tempGitRepo();
    writeFileSync(join(root, '.gitignore'), 'ignored.log\n');
    mkdirSync(join(root, 'newdir'));
    writeFileSync(join(root, 'newdir', 'keep.txt'), 'keep\n');
    writeFileSync(join(root, 'newdir', 'ignored.log'), 'ignored v1\n');
    const first = await captureDiff(root);
    assert.ok(first.filesChanged.includes('newdir/keep.txt'), `filesChanged: ${JSON.stringify(first.filesChanged)}`);
    assert.ok(!first.filesChanged.includes('newdir/ignored.log'), `filesChanged: ${JSON.stringify(first.filesChanged)}`);
    writeFileSync(join(root, 'newdir', 'ignored.log'), 'ignored v2\n');
    const edited = await captureDiff(root);
    assert.equal(edited.diffSha256, first.diffSha256, 'editing only an ignored file must not move the fingerprint');
  });

  test('untracked files that cumulatively exceed the cap are rejected before the hash completes', async () => {
    const root = await tempGitRepo();
    for (const name of ['big-a.bin', 'big-b.bin']) {
      const file = join(root, name);
      writeFileSync(file, '');
      truncateSync(file, 5 * 1024 * 1024);
    }
    await assert.rejects(() => captureDiff(root), /diff too large: .* \(cap is 8 MiB\)/);
  });

  test('a changed file larger than the cap is rejected instead of blocking the manifest read', async () => {
    const root = await tempGitRepo();
    // Sparse zeros keep the tracked binary diff tiny while the file itself is
    // over the cap, so the manifest read is what rejects.
    const big = join(root, 'big-tracked.bin');
    writeFileSync(big, '');
    truncateSync(big, 8 * 1024 * 1024 + 1);
    await git(root, 'add', 'big-tracked.bin');
    await git(root, 'commit', '-q', '-m', 'add big tracked file');
    truncateSync(big, 8 * 1024 * 1024 + 2);
    await assert.rejects(() => captureDiff(root), /frozen file exceeds the cap/);
  });

  test('freezeFileEntry hashes a normal file and counts lines with and without a trailing newline', () => {
    const root = mkdtempSync(join(tmpdir(), 'gentle-mcp-freeze-'));
    writeFileSync(join(root, 'trailing.txt'), 'alpha\nbeta\n');
    const trailing = freezeFileEntry(root, 'trailing.txt');
    assert.equal(trailing.sha256, createHash('sha256').update('alpha\nbeta\n').digest('hex'));
    assert.equal(trailing.size, 11);
    assert.equal(trailing.lineCount, 2);
    assert.equal(trailing.deleted, undefined);
    writeFileSync(join(root, 'no-trailing.txt'), 'alpha\nbeta');
    const noTrailing = freezeFileEntry(root, 'no-trailing.txt');
    assert.equal(noTrailing.sha256, createHash('sha256').update('alpha\nbeta').digest('hex'));
    assert.equal(noTrailing.size, 10);
    assert.equal(noTrailing.lineCount, 2);
  });

  test('freezeFileEntry marks a file containing NUL bytes as binary and leaves a text file unflagged', () => {
    const root = mkdtempSync(join(tmpdir(), 'gentle-mcp-freeze-'));
    writeFileSync(join(root, 'image.bin'), Buffer.from([0x61, 0x00, 0x62]));
    assert.equal(freezeFileEntry(root, 'image.bin').binary, true);
    writeFileSync(join(root, 'plain.txt'), 'no NUL here\n');
    assert.equal(freezeFileEntry(root, 'plain.txt').binary, undefined);
  });

  test('freezeFileEntry records a missing path as deleted with the empty hash', () => {
    const root = mkdtempSync(join(tmpdir(), 'gentle-mcp-freeze-'));
    assert.deepEqual(freezeFileEntry(root, 'never-existed.txt'), {
      path: 'never-existed.txt',
      sha256: createHash('sha256').digest('hex'),
      size: 0,
      lineCount: 0,
      deleted: true,
    });
  });

  // A root-run environment bypasses permission bits (CAP_DAC_OVERRIDE), so the
  // 0o000 file stays readable and the rejection would not happen: skip there
  // too, or the test goes red instead of proving anything. Windows has no
  // 0o000 semantics at all.
  const unreadableTest =
    process.platform === 'win32' || process.getuid?.() === 0 ? test.skip : test;
  unreadableTest('freezeFileEntry fails on an unreadable file instead of freezing it as deleted', () => {
    const root = mkdtempSync(join(tmpdir(), 'gentle-mcp-freeze-'));
    const file = join(root, 'locked.txt');
    writeFileSync(file, 'secret\n');
    chmodSync(file, 0o000);
    try {
      assert.throws(() => freezeFileEntry(root, 'locked.txt'), /cannot read frozen file locked\.txt/);
    } finally {
      chmodSync(file, 0o644);
    }
  });

  test('freezeFileEntry rejects a file above the diff cap instead of reading it whole', () => {
    const root = mkdtempSync(join(tmpdir(), 'gentle-mcp-freeze-'));
    const file = join(root, 'huge.bin');
    writeFileSync(file, '');
    truncateSync(file, MAX_DIFF_BYTES + 1);
    assert.throws(() => freezeFileEntry(root, 'huge.bin'), /frozen file exceeds the cap: huge\.bin/);
  });

  test('an unborn HEAD capture fingerprints staged content plus the worktree delta under the empty baseRef', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gentle-mcp-review-unborn-'));
    await git(root, 'init', '-q');
    await git(root, 'config', 'user.email', 'test@gentle-mcp.local');
    await git(root, 'config', 'user.name', 'gentle-mcp test');
    writeFileSync(join(root, 'staged.txt'), 'staged v1\n');
    await git(root, 'add', 'staged.txt');
    const captured = await captureDiff(root);
    assert.equal(captured.baseRef, '');
    assert.deepEqual(captured.filesChanged, ['staged.txt'], 'staged-only content must appear in filesChanged');
    assert.notEqual(
      captured.diffSha256,
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      'staged-only content must not hash as an empty buffer',
    );
    const recaptured = await captureDiff(root, captured.baseRef);
    assert.equal(recaptured.baseRef, '');
    assert.equal(recaptured.diffSha256, captured.diffSha256);
    assert.deepEqual(recaptured.filesChanged, ['staged.txt']);
    // Unstaged modification of the staged file moves the fingerprint.
    writeFileSync(join(root, 'staged.txt'), 'staged v2 edited\n');
    const unstaged = await captureDiff(root, captured.baseRef);
    assert.notEqual(unstaged.diffSha256, captured.diffSha256);
    assert.deepEqual(unstaged.filesChanged, ['staged.txt']);
    // Re-staging the edited content (worktree == index again) must still move
    // the fingerprint, because the index-vs-empty-tree half changed.
    await git(root, 'add', 'staged.txt');
    const restaged = await captureDiff(root, captured.baseRef);
    assert.notEqual(restaged.diffSha256, captured.diffSha256, 're-staged content must change the hash');
    assert.notEqual(restaged.diffSha256, unstaged.diffSha256);
    assert.deepEqual(restaged.filesChanged, ['staged.txt']);
  });
});

describe('review abandon and invalidate recovery', () => {
  const T_RELEASE = '2026-01-01T07:00:00.000Z';

  function correctingForRelease(): Review {
    let review = createReview({
      id: 'r-release-corr',
      baseRef: 'HEAD',
      diffSha256: SHA,
      filesChanged: ['src/app.ts'],
      frozenFiles: [{ path: 'src/app.ts', sha256: 'b'.repeat(64), size: 10, lineCount: 2 }],
      now: NOW,
    });
    review = captureFinding(review, finding('risk', { severity: 'blocker', path: 'src/app.ts', line: 1 }), LATER);
    for (const lens of ['readability', 'reliability', 'resilience'] as ReviewLens[]) {
      review = captureFinding(review, finding(lens), LATER);
    }
    return startCorrection(sealReview(review, EVEN_LATER), '2026-01-01T03:00:00.000Z');
  }

  test('abandonReview releases a capturing review with reason, by and an abandoned event, and the chain verifies', () => {
    const capturing = captureFinding(baseReview(), finding('risk'), LATER);
    const abandoned = abandonReview(capturing, { reason: '  stuck forever  ', by: '  ada  ', now: T_RELEASE });
    assert.equal(abandoned.status, 'abandoned');
    assert.equal(abandoned.abandonReason, 'stuck forever');
    assert.equal(abandoned.abandonedBy, 'ada');
    assert.equal(abandoned.abandonedAt, T_RELEASE);
    assert.equal(abandoned.verdict, undefined, 'abandoning a capturing review sets no verdict');
    assert.equal(abandoned.receipt, undefined, 'abandoning sets no receipt');
    assert.equal(abandoned.updatedAt, T_RELEASE);
    const event = abandoned.evidence[abandoned.evidence.length - 1];
    assert.equal(event.kind, 'abandoned');
    assert.equal(event.at, T_RELEASE);
    assert.equal(event.abandonBy, 'ada');
    assert.equal(event.abandonReason, 'stuck forever');
    assert.equal(event.seq, capturing.evidence.length);
    assert.equal(verifyReviewEvidence(abandoned), true);
    assert.equal(capturing.status, 'capturing', 'abandon must not mutate the source review');
    assert.equal(capturing.evidence.length, abandoned.evidence.length - 1);
  });

  test('abandonReview treats a whitespace-only by as absent instead of storing it', () => {
    const abandoned = abandonReview(baseReview(), { reason: 'no longer needed', by: '   ', now: T_RELEASE });
    assert.equal(abandoned.abandonedBy, undefined);
    assert.equal(abandoned.evidence[abandoned.evidence.length - 1].abandonBy, undefined);
    assert.equal(verifyReviewEvidence(abandoned), true);
  });

  test('abandonReview releases a verdict_ready review without clearing its verdict or minting a receipt', () => {
    const sealed = sealReview(reviewWithAllLenses(), LATER);
    const abandoned = abandonReview(sealed, { reason: 'candidate replaced', now: T_RELEASE });
    assert.equal(abandoned.status, 'abandoned');
    assert.equal(abandoned.verdict, 'approved', 'the sealed verdict stays as history');
    assert.equal(abandoned.receipt, undefined);
    assert.equal(abandoned.evidence[abandoned.evidence.length - 1].kind, 'abandoned');
    assert.equal(verifyReviewEvidence(abandoned), true);
  });

  test('abandonReview releases a correcting review and the chain still verifies', () => {
    const correcting = correctingForRelease();
    const abandoned = abandonReview(correcting, { reason: 'correction going nowhere', by: 'ada', now: T_RELEASE });
    assert.equal(abandoned.status, 'abandoned');
    assert.equal(abandoned.verdict, 'changes_requested');
    assert.equal(abandoned.evidence[abandoned.evidence.length - 1].kind, 'abandoned');
    assert.equal(verifyReviewEvidence(abandoned), true);
  });

  test('abandonReview refuses an acknowledged review so an approved receipt can never be released', () => {
    const acked = acknowledgeReview(sealReview(reviewWithAllLenses(), LATER), { now: EVEN_LATER, by: 'ada' });
    assert.throws(() => abandonReview(acked, { reason: 'trying to undo', now: T_RELEASE }), /cannot abandon a acknowledged review/);
  });

  test('abandonReview refuses an already abandoned or invalidated review', () => {
    const abandoned = abandonReview(baseReview(), { reason: 'first release', now: T_RELEASE });
    assert.throws(() => abandonReview(abandoned, { reason: 'second release', now: T_RELEASE }), /cannot abandon a abandoned review/);
    const invalidated = invalidateReview(baseReview(), { reason: 'started by mistake', now: T_RELEASE });
    assert.throws(() => abandonReview(invalidated, { reason: 'second release', now: T_RELEASE }), /cannot abandon a invalidated review/);
  });

  test('abandonReview and invalidateReview refuse an empty or whitespace-only reason', () => {
    assert.throws(() => abandonReview(baseReview(), { reason: '', now: T_RELEASE }), /reason/);
    assert.throws(() => abandonReview(baseReview(), { reason: '   ', now: T_RELEASE }), /reason/);
    assert.throws(() => invalidateReview(baseReview(), { reason: '  ', now: T_RELEASE }), /reason/);
  });

  test('an abandoned status whose terminal event is missing or mismatched does not verify', () => {
    const abandoned = abandonReview(baseReview(), { reason: 'stuck', by: 'ada', now: T_RELEASE });
    const missingEvent: Review = { ...abandoned, evidence: abandoned.evidence.slice(0, -1) };
    assert.equal(verifyReviewEvidence(missingEvent), false);
    const reasonTampered: Review = { ...abandoned, abandonReason: 'a different reason' };
    assert.equal(verifyReviewEvidence(reasonTampered), false);
    const byTampered: Review = { ...abandoned, abandonedBy: 'mallory' };
    assert.equal(verifyReviewEvidence(byTampered), false);
  });

  test('terminal guards refuse capture, refute, seal and correction on an abandoned review', () => {
    const abandoned = abandonReview(captureFinding(baseReview(), finding('risk', { severity: 'blocker' }), LATER), {
      reason: 'stuck',
      now: T_RELEASE,
    });
    assert.throws(() => captureFinding(abandoned, finding('readability'), T_RELEASE), /cannot capture findings on a abandoned review/);
    assert.throws(
      () => refuteFinding(abandoned, 0, { by: 'ada', reason: 'not real', now: T_RELEASE }),
      /cannot refute findings on a abandoned review/,
    );
    assert.throws(() => sealReview(abandoned, T_RELEASE), /cannot seal a abandoned review/);
    assert.throws(() => startCorrection(abandoned, T_RELEASE), /cannot start correction on a abandoned review/);
    assert.throws(() => acknowledgeReview(abandoned, { now: T_RELEASE }), /cannot acknowledge a abandoned review/);
  });

  test('invalidateReview releases a pristine capturing review and the chain verifies', () => {
    const pristine = baseReview();
    const invalidated = invalidateReview(pristine, { reason: '  started against the wrong base  ', by: '  ada  ', now: T_RELEASE });
    assert.equal(invalidated.status, 'invalidated');
    assert.equal(invalidated.invalidateReason, 'started against the wrong base');
    assert.equal(invalidated.invalidatedBy, 'ada');
    assert.equal(invalidated.invalidatedAt, T_RELEASE);
    assert.equal(invalidated.verdict, undefined);
    assert.equal(invalidated.receipt, undefined);
    assert.equal(invalidated.evidence.length, 2);
    const event = invalidated.evidence[1];
    assert.equal(event.kind, 'invalidated');
    assert.equal(event.at, T_RELEASE);
    assert.equal(event.invalidateBy, 'ada');
    assert.equal(event.invalidateReason, 'started against the wrong base');
    assert.equal(verifyReviewEvidence(invalidated), true);
    assert.equal(pristine.status, 'capturing', 'invalidate must not mutate the source review');
  });

  test('invalidateReview refuses when a finding was captured because the review is no longer pristine', () => {
    const withFinding = captureFinding(baseReview(), finding('risk'), LATER);
    assert.throws(() => invalidateReview(withFinding, { reason: 'pretend nothing happened', now: T_RELEASE }), /pristine/);
  });

  test('invalidateReview refuses from verdict_ready, correcting and acknowledged because none are pristine', () => {
    const sealed = sealReview(reviewWithAllLenses(), LATER);
    assert.throws(() => invalidateReview(sealed, { reason: 'too late', now: T_RELEASE }), /pristine/);
    assert.throws(() => invalidateReview(correctingForRelease(), { reason: 'too late', now: T_RELEASE }), /pristine/);
    const acked = acknowledgeReview(sealed, { now: EVEN_LATER });
    assert.throws(() => invalidateReview(acked, { reason: 'too late', now: T_RELEASE }), /pristine/);
  });

  test('invalidateReview refuses an already abandoned review', () => {
    const abandoned = abandonReview(baseReview(), { reason: 'stuck', now: T_RELEASE });
    assert.throws(() => invalidateReview(abandoned, { reason: 'wrong verb', now: T_RELEASE }), /pristine/);
  });

  test('an invalidated status whose terminal event is missing or mismatched does not verify', () => {
    const invalidated = invalidateReview(baseReview(), { reason: 'wrong base', by: 'ada', now: T_RELEASE });
    const missingEvent: Review = { ...invalidated, evidence: invalidated.evidence.slice(0, -1) };
    assert.equal(verifyReviewEvidence(missingEvent), false);
    const reasonTampered: Review = { ...invalidated, invalidateReason: 'a different reason' };
    assert.equal(verifyReviewEvidence(reasonTampered), false);
  });

  test('resolveSupersession allows abandoned and invalidated predecessors and inherits their lineage', () => {
    const abandoned = abandonReview(baseReview(), { reason: 'stuck', now: T_RELEASE });
    const fromAbandoned = resolveSupersession([abandoned], abandoned.id);
    assert.equal(fromAbandoned.supersedes, abandoned.id);
    assert.equal(fromAbandoned.lineageId, abandoned.id);
    const invalidated = invalidateReview(baseReview(), { reason: 'wrong base', now: T_RELEASE });
    const fromInvalidated = resolveSupersession([invalidated], invalidated.id);
    assert.equal(fromInvalidated.supersedes, invalidated.id);
    assert.equal(fromInvalidated.lineageId, invalidated.id);
  });

  test('abandoned and invalidated reviews round-trip through project state parsing', () => {
    const abandoned = abandonReview(baseReview(), { reason: 'stuck', by: 'ada', now: T_RELEASE });
    const invalidated = invalidateReview({ ...baseReview(), id: 'r-2' }, { reason: 'wrong base', now: T_RELEASE });
    const state = {
      ...initialState('/project', NOW),
      reviews: [abandoned, invalidated],
    };
    const parsed = parseProjectState(JSON.parse(JSON.stringify(state)));
    assert.equal(parsed.reviews[0].status, 'abandoned');
    assert.equal(parsed.reviews[0].abandonReason, 'stuck');
    assert.equal(parsed.reviews[0].abandonedBy, 'ada');
    assert.equal(parsed.reviews[0].abandonedAt, T_RELEASE);
    assert.equal(parsed.reviews[0].evidence[parsed.reviews[0].evidence.length - 1].kind, 'abandoned');
    assert.equal(parsed.reviews[1].status, 'invalidated');
    assert.equal(parsed.reviews[1].invalidateReason, 'wrong base');
    assert.equal(parsed.reviews[1].invalidatedAt, T_RELEASE);
    assert.equal(verifyReviewEvidence(parsed.reviews[0]), true);
    assert.equal(verifyReviewEvidence(parsed.reviews[1]), true);
    const shaped = validateReviewShape(JSON.parse(JSON.stringify(abandoned)));
    assert.equal(shaped.status, 'abandoned');
    assert.equal(shaped.abandonReason, 'stuck');
  });
});

describe('frozen review policy (ADR 0028)', () => {
  const T_CORRECTION = '2026-01-01T03:00:00.000Z';
  const T_ADDRESSED = '2026-01-01T04:00:00.000Z';
  const T_VALIDATED = '2026-01-01T05:00:00.000Z';
  const appFrozen = { path: 'src/app.ts', sha256: 'b'.repeat(64), size: 10, lineCount: 2 };
  const otherFrozen = { path: 'src/other.ts', sha256: 'd'.repeat(64), size: 5, lineCount: 1 };
  const appFixed = { path: 'src/app.ts', sha256: 'e'.repeat(64), size: 12, lineCount: 3 };

  function addressedWith(policy: { policyContent?: string; policyHash?: string }): Review {
    let review = createReview({
      id: 'r-policy-corr',
      baseRef: 'HEAD',
      diffSha256: SHA,
      filesChanged: ['src/app.ts', 'src/other.ts'],
      frozenFiles: [appFrozen, otherFrozen],
      now: NOW,
      ...policy,
    });
    review = captureFinding(review, finding('risk', { severity: 'blocker', path: 'src/app.ts', line: 1 }), LATER);
    for (const lens of ['readability', 'reliability', 'resilience'] as ReviewLens[]) {
      review = captureFinding(review, finding(lens), LATER);
    }
    review = sealReview(review, EVEN_LATER);
    review = startCorrection(review, T_CORRECTION);
    return markFindingAddressed(review, 0, { by: 'fixer', now: T_ADDRESSED });
  }

  // Re-sequences and re-hashes events so a stripped legacy chain stays
  // internally hash-valid: only the stored/started policy fields are absent.
  function rechain(events: readonly ReviewEvidenceEvent[]): ReviewEvidenceEvent[] {
    let prevHash = REVIEW_EVIDENCE_GENESIS;
    return events.map((event, index) => {
      const candidate: ReviewEvidenceEvent = { ...event, seq: index, prevHash, hash: REVIEW_EVIDENCE_GENESIS };
      const hash = hashEvidenceEvent(candidate);
      prevHash = hash;
      return { ...candidate, hash };
    });
  }

  function stripPolicy(review: Review): Review {
    const { policyHash: _ph, frozenPolicyContent: _fc, ...rest } = review;
    return {
      ...rest,
      evidence: rechain(
        review.evidence.map((event) => {
          const { policyHash: _eh, frozenPolicyContent: _ef, ...eventRest } = event;
          return eventRest;
        }),
      ),
    };
  }

  test('createReview defaults freeze the canonical policy content and hash into the review and the started event', () => {
    const review = baseReview();
    assert.equal(review.frozenPolicyContent, reviewPolicyContent());
    assert.equal(review.policyHash, reviewPolicyHash());
    assert.equal(review.policyHash, createHash('sha256').update(review.frozenPolicyContent!).digest('hex'));
    const started = review.evidence[0];
    assert.equal(started.kind, 'started');
    assert.equal(started.frozenPolicyContent, review.frozenPolicyContent);
    assert.equal(started.policyHash, review.policyHash);
    assert.equal(verifyReviewEvidence(review), true);
    assert.deepEqual(validateReviewShape(review), review);
    const persisted = parseProjectState({
      schemaVersion: 1,
      project: { rootPath: '/work/p', name: 'p' },
      createdAt: NOW,
      setups: {},
      tasks: [],
      reviews: [review],
    });
    assert.equal(persisted.reviews[0].policyHash, review.policyHash);
    assert.equal(persisted.reviews[0].frozenPolicyContent, review.frozenPolicyContent);
    assert.equal(persisted.reviews[0].evidence[0].policyHash, review.policyHash);
    assert.equal(persisted.reviews[0].evidence[0].frozenPolicyContent, review.frozenPolicyContent);
  });

  test('an explicit policyContent whose hash disagrees refuses at create naming the hash', () => {
    const wrong = 'b'.repeat(64);
    assert.throws(
      () =>
        createReview({
          id: 'r-policy-bad',
          baseRef: 'HEAD',
          diffSha256: SHA,
          filesChanged: [],
          now: NOW,
          policyContent: '{"version":1}',
          policyHash: wrong,
        }),
      new RegExp(`frozen policy content does not match policy hash ${wrong}`),
    );
  });

  test('an explicit matching policyContent/policyHash pair is stored verbatim', () => {
    const content = '{"version":99,"custom":true}';
    const hash = createHash('sha256').update(content).digest('hex');
    const review = createReview({
      id: 'r-policy-custom',
      baseRef: 'HEAD',
      diffSha256: SHA,
      filesChanged: [],
      now: NOW,
      policyContent: content,
      policyHash: hash,
    });
    assert.equal(review.frozenPolicyContent, content);
    assert.equal(review.policyHash, hash);
    assert.equal(review.evidence[0].frozenPolicyContent, content);
    assert.equal(verifyReviewEvidence(review), true);
  });

  test('tampering frozenPolicyContent or policyHash after start breaks evidence verification', () => {
    const review = baseReview();
    assert.equal(verifyReviewEvidence({ ...review, frozenPolicyContent: '{"version":2}' }), false);
    assert.equal(verifyReviewEvidence({ ...review, policyHash: 'f'.repeat(64) }), false);
    assert.equal(verifyReviewEvidence({ ...review, frozenPolicyContent: undefined }), false);
    const { policyHash: _hash, ...contentWithoutHash } = review;
    assert.equal(verifyReviewEvidence(contentWithoutHash), false);
  });

  test('a hash-only historical review verifies on agreement alone but targeted validation fails closed without the content', () => {
    const hash = 'a'.repeat(64);
    const addressed = addressedWith({ policyHash: hash });
    assert.equal(addressed.policyHash, hash);
    assert.equal(addressed.frozenPolicyContent, undefined);
    assert.equal(addressed.evidence[0].policyHash, hash);
    assert.equal(addressed.evidence[0].frozenPolicyContent, undefined);
    assert.equal(verifyReviewEvidence(addressed), true);
    assert.throws(
      () => validateCorrection(addressed, { diffSha256: 'c'.repeat(64), frozenFiles: [appFixed, otherFrozen] }, T_VALIDATED),
      /no frozen policy content/,
    );
  });

  test('a legacy review without any policy fields validates correction normally', () => {
    const addressed = stripPolicy(addressedWith({}));
    assert.equal(addressed.policyHash, undefined);
    assert.equal(addressed.frozenPolicyContent, undefined);
    assert.equal(addressed.evidence[0].policyHash, undefined);
    assert.equal(addressed.evidence[0].frozenPolicyContent, undefined);
    assert.equal(verifyReviewEvidence(addressed), true);
    const validated = validateCorrection(addressed, { diffSha256: 'c'.repeat(64), frozenFiles: [appFixed, otherFrozen] }, T_VALIDATED);
    assert.equal(validated.status, 'verdict_ready');
    assert.equal(validated.verdict, 'approved');
    assert.equal(verifyReviewEvidence(validated), true);
  });
});
