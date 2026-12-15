import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { resolveReviewMode } from '../../src/domain/review-mode.ts';
import {
  abandonReview,
  acknowledgeReview,
  captureFinding,
  createReview,
  invalidateReview,
  markFindingAddressed,
  revisionFor,
  sealReview,
  startCorrection,
  type Finding,
  type Review,
  type ReviewLens,
} from '../../src/domain/review.ts';
import { forecastFor, nextTransitionFor, reviewStatusFor } from '../../src/domain/status.ts';

const NOW = '2026-01-01T00:00:00.000Z';
const LATER = '2026-01-01T01:00:00.000Z';
const EVEN_LATER = '2026-01-01T02:00:00.000Z';
const SHA = 'a'.repeat(64);
const FILE_SHA = 'b'.repeat(64);

const modeOn = resolveReviewMode({});
const modeOff = resolveReviewMode({ global: 'off' });

function finding(lens: ReviewLens, overrides: Partial<Finding> = {}): Finding {
  return { lens, severity: 'warning', message: `${lens} pass`, recordedAt: LATER, ...overrides };
}

// A medium review: frozen plan is exactly ['reliability'], frozen file src/app.ts,
// correction budget frozen for 10 original lines -> budget 5 (floor_two).
function mediumReview(id = 'r-med'): Review {
  return createReview({
    id,
    baseRef: 'HEAD',
    diffSha256: SHA,
    filesChanged: ['src/app.ts'],
    frozenFiles: [{ path: 'src/app.ts', sha256: FILE_SHA, size: 100, lineCount: 20 }],
    risk: { tier: 'medium', reasons: ['code'], requiredLenses: ['reliability'] },
    originalChangedLines: 10,
    correctionBudget: 5,
    correctionBudgetPolicy: 'floor_two',
    now: NOW,
  });
}

function capturingComplete(review = mediumReview()): Review {
  return captureFinding(review, finding('reliability'), LATER);
}

function sealedApproved(): Review {
  return sealReview(capturingComplete(), EVEN_LATER);
}

function sealedChanges(): Review {
  const captured = captureFinding(
    mediumReview(),
    finding('reliability', { severity: 'blocker', path: 'src/app.ts', line: 1 }),
    LATER,
  );
  return sealReview(captured, EVEN_LATER);
}

function correcting(): Review {
  return startCorrection(sealedChanges(), '2026-01-01T03:00:00.000Z', { 'src/app.ts': 'blob-before' });
}

describe('review status negotiation (nextTransitionFor)', () => {
  test('fresh candidate with changed files executes review.start at revision 0', () => {
    const transition = nextTransitionFor({ mode: modeOn, fresh: { diffSha256: SHA, filesChangedCount: 2 } });
    assert.equal(transition.kind, 'execute');
    assert.equal(transition.reasonCode, 'fresh_target_ready');
    assert.equal(transition.execute?.operation, 'review.start');
    assert.deepEqual(transition.execute?.binding, { diffSha256: SHA, revision: 0 });
  });

  test('fresh empty candidate stops with empty_candidate_scope and no execute form', () => {
    const transition = nextTransitionFor({ mode: modeOn, fresh: { diffSha256: SHA, filesChangedCount: 0 } });
    assert.equal(transition.kind, 'stop');
    assert.equal(transition.reasonCode, 'empty_candidate_scope');
    assert.equal(transition.execute, undefined);
    assert.equal(transition.collect, undefined);
  });

  test('fresh candidate stops when review mode is off, naming the enable continuation', () => {
    const transition = nextTransitionFor({ mode: modeOff, fresh: { diffSha256: SHA, filesChangedCount: 1 } });
    assert.equal(transition.kind, 'stop');
    assert.equal(transition.reasonCode, 'review_mode_disabled');
    assert.match(transition.continuation ?? '', /gentle-mcp review-mode enable/);
  });

  test('mode off does not stop derivation for an in-flight review (ADR 0016)', () => {
    const transition = nextTransitionFor({ mode: modeOff, review: mediumReview() });
    assert.equal(transition.kind, 'collect');
    assert.equal(transition.reasonCode, 'lens_capture_required');
  });

  test('capturing collects exactly the missing plan lenses', () => {
    const transition = nextTransitionFor({ mode: modeOn, review: mediumReview() });
    assert.equal(transition.kind, 'collect');
    assert.equal(transition.reasonCode, 'lens_capture_required');
    assert.deepEqual(transition.collect?.inputs, [
      { name: 'capture_reliability', operation: 'review.capture', lens: 'reliability' },
    ]);
  });

  test('capturing a legacy all-lens review collects exactly the lenses not yet captured', () => {
    const legacy = createReview({
      id: 'r-legacy',
      baseRef: 'HEAD',
      diffSha256: SHA,
      filesChanged: ['src/app.ts'],
      now: NOW,
    });
    const withRisk = captureFinding(legacy, finding('risk'), LATER);
    const transition = nextTransitionFor({ mode: modeOn, review: withRisk });
    assert.equal(transition.kind, 'collect');
    assert.deepEqual(
      transition.collect?.inputs.map((input) => input.lens),
      ['readability', 'reliability', 'resilience'],
    );
  });

  test('capture-complete capturing review executes seal with binding revision equal to evidence length', () => {
    const review = capturingComplete();
    const transition = nextTransitionFor({ mode: modeOn, review });
    assert.equal(transition.kind, 'execute');
    assert.equal(transition.reasonCode, 'capture_complete_seal_required');
    assert.equal(transition.execute?.operation, 'review.seal');
    assert.equal(transition.execute?.binding.revision, review.evidence.length);
    assert.equal(transition.execute?.binding.revision, revisionFor(review));
    assert.equal(transition.execute?.binding.reviewId, review.id);
    assert.equal(transition.execute?.binding.lineageId, review.id);
    assert.equal(transition.execute?.binding.diffSha256, SHA);
  });

  test('verdict_ready approved executes ack with binding revision equal to evidence length', () => {
    const review = sealedApproved();
    const transition = nextTransitionFor({ mode: modeOn, review });
    assert.equal(transition.kind, 'execute');
    assert.equal(transition.reasonCode, 'approved_acknowledgement_required');
    assert.equal(transition.execute?.operation, 'review.ack');
    assert.equal(transition.execute?.binding.revision, review.evidence.length);
  });

  test('verdict_ready changes_requested executes correction_start', () => {
    const transition = nextTransitionFor({ mode: modeOn, review: sealedChanges() });
    assert.equal(transition.kind, 'execute');
    assert.equal(transition.reasonCode, 'correction_required');
    assert.equal(transition.execute?.operation, 'review.correction_start');
  });

  test('correcting with an unaddressed blocker executes finding_addressed, ahead of budget stops', () => {
    const transition = nextTransitionFor({
      mode: modeOn,
      review: correcting(),
      correctionBudgetExceeded: true,
      correctionContextExceeded: true,
    });
    assert.equal(transition.kind, 'execute');
    assert.equal(transition.reasonCode, 'correction_addressing_required');
    assert.equal(transition.execute?.operation, 'review.finding_addressed');
  });

  test('correcting with every blocker addressed executes correction validation', () => {
    const addressed = markFindingAddressed(correcting(), 0, { by: 'fixer', now: '2026-01-01T04:00:00.000Z' });
    const transition = nextTransitionFor({ mode: modeOn, review: addressed });
    assert.equal(transition.kind, 'execute');
    assert.equal(transition.reasonCode, 'correction_validation_required');
    assert.equal(transition.execute?.operation, 'review.correction_validate');
  });

  test('correcting over correction budget stops naming review_abandon as the release', () => {
    const addressed = markFindingAddressed(correcting(), 0, { by: 'fixer', now: '2026-01-01T04:00:00.000Z' });
    const transition = nextTransitionFor({ mode: modeOn, review: addressed, correctionBudgetExceeded: true });
    assert.equal(transition.kind, 'stop');
    assert.equal(transition.reasonCode, 'correction_budget_exceeded');
    assert.match(transition.continuation ?? '', /review_abandon/);
    assert.match(transition.continuation ?? '', /smaller candidates/);
  });

  test('correction budget stop precedes correction context stop when both flags are set', () => {
    const addressed = markFindingAddressed(correcting(), 0, { by: 'fixer', now: '2026-01-01T04:00:00.000Z' });
    const transition = nextTransitionFor({
      mode: modeOn,
      review: addressed,
      correctionBudgetExceeded: true,
      correctionContextExceeded: true,
    });
    assert.equal(transition.kind, 'stop');
    assert.equal(transition.reasonCode, 'correction_budget_exceeded');
  });

  test('correcting over context budget alone stops with correction_context_budget_exceeded naming review_abandon', () => {
    const addressed = markFindingAddressed(correcting(), 0, { by: 'fixer', now: '2026-01-01T04:00:00.000Z' });
    const transition = nextTransitionFor({ mode: modeOn, review: addressed, correctionContextExceeded: true });
    assert.equal(transition.kind, 'stop');
    assert.equal(transition.reasonCode, 'correction_context_budget_exceeded');
    assert.match(transition.continuation ?? '', /review_abandon/);
  });

  test('acknowledged review stops with target_already_acknowledged', () => {
    const acked = acknowledgeReview(sealedApproved(), { now: '2026-01-01T05:00:00.000Z', by: 'reviewer' });
    const transition = nextTransitionFor({ mode: modeOn, review: acked });
    assert.equal(transition.kind, 'stop');
    assert.equal(transition.reasonCode, 'target_already_acknowledged');
  });

  test('abandoned review stops with review_abandoned', () => {
    const abandoned = abandonReview(mediumReview(), { reason: 'stuck', now: LATER });
    const transition = nextTransitionFor({ mode: modeOn, review: abandoned });
    assert.equal(transition.kind, 'stop');
    assert.equal(transition.reasonCode, 'review_abandoned');
  });

  test('invalidated review stops with review_invalidated', () => {
    const invalidated = invalidateReview(mediumReview(), { reason: 'wrong candidate', now: LATER });
    const transition = nextTransitionFor({ mode: modeOn, review: invalidated });
    assert.equal(transition.kind, 'stop');
    assert.equal(transition.reasonCode, 'review_invalidated');
  });

  test('tampered finding message stops with captured_artifacts_unverifiable', () => {
    const review = capturingComplete();
    const tampered: Review = {
      ...review,
      findings: review.findings.map((stored, index) =>
        index === 0 ? { ...stored, message: 'tampered message' } : stored,
      ),
    };
    const transition = nextTransitionFor({ mode: modeOn, review: tampered });
    assert.equal(transition.kind, 'stop');
    assert.equal(transition.reasonCode, 'captured_artifacts_unverifiable');
  });

  test('broken evidence stop wins over every later routing rule for an existing review', () => {
    const acked = acknowledgeReview(sealedApproved(), { now: '2026-01-01T05:00:00.000Z' });
    const tampered: Review = {
      ...acked,
      findings: acked.findings.map((stored, index) =>
        index === 0 ? { ...stored, message: 'tampered' } : stored,
      ),
      evidence: acked.evidence.map((event, index) => (index === 0 ? { ...event, at: '1999-01-01T00:00:00.000Z' } : event)),
    };
    const transition = nextTransitionFor({ mode: modeOn, review: tampered });
    assert.equal(transition.kind, 'stop');
    assert.equal(transition.reasonCode, 'captured_artifacts_unverifiable');
  });
});

describe('review status forecast and view', () => {
  test('capturing forecast lists capture, seal and ack steps', () => {
    const review = mediumReview();
    const view = reviewStatusFor({ mode: modeOn, review });
    assert.deepEqual(
      view.forecast.steps.map((step) => step.operation),
      ['review.capture', 'review.seal', 'review.ack'],
    );
    assert.deepEqual(
      view.forecast.steps.map((step) => step.reasonCode),
      ['lens_capture_required', 'capture_complete_seal_required', 'approved_acknowledgement_required'],
    );
    assert.equal(view.revision, revisionFor(review));
    assert.equal(view.revision, review.evidence.length);
  });

  test('capture-complete capturing forecast lists seal then ack', () => {
    const view = reviewStatusFor({ mode: modeOn, review: capturingComplete() });
    assert.deepEqual(
      view.forecast.steps.map((step) => step.operation),
      ['review.seal', 'review.ack'],
    );
  });

  test('approved verdict_ready forecast is the single ack step at terminal horizon', () => {
    const view = reviewStatusFor({ mode: modeOn, review: sealedApproved() });
    assert.deepEqual(view.forecast.steps, [{ operation: 'review.ack', reasonCode: 'approved_acknowledgement_required' }]);
    assert.equal(view.forecast.horizon, 'terminal');
  });

  test('changes_requested forecast walks correction start, addressing, validation and ack', () => {
    const view = reviewStatusFor({ mode: modeOn, review: sealedChanges() });
    assert.deepEqual(
      view.forecast.steps.map((step) => step.operation),
      ['review.correction_start', 'review.finding_addressed', 'review.correction_validate', 'review.ack'],
    );
  });

  test('correcting forecast includes addressing only while a blocker is unaddressed', () => {
    const open = reviewStatusFor({ mode: modeOn, review: correcting() });
    assert.deepEqual(
      open.forecast.steps.map((step) => step.operation),
      ['review.finding_addressed', 'review.correction_validate', 'review.ack'],
    );
    const addressed = markFindingAddressed(correcting(), 0, { by: 'fixer', now: '2026-01-01T04:00:00.000Z' });
    const closed = reviewStatusFor({ mode: modeOn, review: addressed });
    assert.deepEqual(
      closed.forecast.steps.map((step) => step.operation),
      ['review.correction_validate', 'review.ack'],
    );
  });

  test('terminal stop forecast is empty at terminal horizon', () => {
    const acked = acknowledgeReview(sealedApproved(), { now: '2026-01-01T05:00:00.000Z' });
    const view = reviewStatusFor({ mode: modeOn, review: acked });
    assert.deepEqual(view.forecast.steps, []);
    assert.equal(view.forecast.horizon, 'terminal');
    assert.equal(view.transition.reasonCode, 'target_already_acknowledged');
  });

  test('fresh view revision is 0 and forecastFor agrees with reviewStatusFor', () => {
    const view = reviewStatusFor({ mode: modeOn, fresh: { diffSha256: SHA, filesChangedCount: 1 } });
    assert.equal(view.revision, 0);
    assert.deepEqual(view.forecast, forecastFor(view.transition));
  });

  test('revisionFor is the evidence length at every state of a real review walk', () => {
    const walk: Review[] = [mediumReview(), capturingComplete(), sealedApproved()];
    walk.push(acknowledgeReview(walk[2], { now: '2026-01-01T05:00:00.000Z' }));
    for (const review of walk) {
      assert.equal(revisionFor(review), review.evidence.length);
      assert.equal(reviewStatusFor({ mode: modeOn, review }).revision, review.evidence.length);
    }
  });
});
