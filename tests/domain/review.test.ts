import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, truncateSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { promisify } from 'node:util';

import { captureDiff } from '../../src/adapters/git-diff.ts';
import { initialState, parseProjectState } from '../../src/domain/project-state.ts';
import {
  REVIEW_EVIDENCE_GENESIS,
  acknowledgeReview,
  captureFinding,
  capturedLenses,
  createReview,
  sealReview,
  validateReviewShape,
  verdictFor,
  verifyReviewEvidence,
  type Finding,
  type Review,
  type ReviewLens,
} from '../../src/domain/review.ts';

const NOW = '2026-01-01T00:00:00.000Z';
const LATER = '2026-01-01T01:00:00.000Z';
const EVEN_LATER = '2026-01-01T02:00:00.000Z';
const SHA = 'a'.repeat(64);

function finding(lens: ReviewLens, overrides: Partial<Finding> = {}): Finding {
  return {
    lens,
    severity: 'warning',
    message: `${lens} looks fine`,
    recordedAt: NOW,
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
    const { evidence: _legacyEvidence, ...rawLegacy } = withFinding;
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
    const { evidence: _legacyEvidence, ...rawLegacy } = complete;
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
    const { evidence: _legacyEvidence, ...rawLegacy } = sealed;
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
