import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  EXECUTION_REFUSALS,
  LensExecutionRefusedError,
  composeLensPrompt,
  composeRefutationPrompt,
  validateExecutedResult,
} from '../../src/domain/review-execution.ts';
import { FINDING_SEVERITIES, REVIEW_LENSES } from '../../src/domain/review.ts';

const ATTESTED = 'command:fake-lens';

function result(findings: readonly unknown[], attestedBy: unknown = ATTESTED): unknown {
  return { attestedBy, findings };
}

function refusalOf(validated: ReturnType<typeof validateExecutedResult>): string {
  assert.equal(validated.ok, false, `expected a refusal, got: ${JSON.stringify(validated)}`);
  assert.equal(validated.code, 'malformed_result');
  return validated.reason;
}

describe('executed lens result validation', () => {
  test('a well-formed result is admitted with its message trimmed', () => {
    const validated = validateExecutedResult(
      result([{ lens: 'reliability', severity: 'warning', path: 'src/app.ts', line: 3, message: '  clean pass  ' }]),
      'reliability',
    );
    assert.equal(validated.ok, true);
    assert.equal(validated.attestedBy, ATTESTED);
    assert.deepEqual(validated.findings, [
      { lens: 'reliability', severity: 'warning', path: 'src/app.ts', line: 3, message: 'clean pass' },
    ]);
  });

  test('an empty findings list is refused: a clean lens must report one finding saying so', () => {
    const validated = validateExecutedResult(result([]), 'reliability');
    assert.equal(validated.ok, false);
    assert.equal(validated.ok === false ? validated.code : '', 'malformed_result');
  });

  test('every canonical lens and severity the domain knows is accepted', () => {
    for (const lens of REVIEW_LENSES) {
      for (const severity of FINDING_SEVERITIES) {
        const validated = validateExecutedResult(result([{ lens, severity, message: 'pass' }]), lens);
        assert.equal(validated.ok, true, `${lens}/${severity} must be accepted`);
      }
    }
  });

  test('a finding for another lens is refused as malformed_result', () => {
    const reason = refusalOf(
      validateExecutedResult(result([{ lens: 'risk', severity: 'warning', message: 'pass' }]), 'reliability'),
    );
    assert.match(reason, /lens/);
  });

  test('an unknown severity is refused as malformed_result', () => {
    const reason = refusalOf(
      validateExecutedResult(result([{ lens: 'reliability', severity: 'critical', message: 'pass' }]), 'reliability'),
    );
    assert.match(reason, /severity/);
  });

  test('a blank message is refused as malformed_result', () => {
    const reason = refusalOf(
      validateExecutedResult(result([{ lens: 'reliability', severity: 'warning', message: '   ' }]), 'reliability'),
    );
    assert.match(reason, /message/);
  });

  test('a message over 2000 characters is refused as malformed_result', () => {
    const reason = refusalOf(
      validateExecutedResult(result([{ lens: 'reliability', severity: 'warning', message: 'a'.repeat(2001) }]), 'reliability'),
    );
    assert.match(reason, /message/);
  });

  test('an absolute finding path is refused as malformed_result', () => {
    const reason = refusalOf(
      validateExecutedResult(
        result([{ lens: 'reliability', severity: 'warning', path: '/etc/passwd', message: 'pass' }]),
        'reliability',
      ),
    );
    assert.match(reason, /path/);
  });

  test('a backslash finding path is refused as malformed_result', () => {
    const reason = refusalOf(
      validateExecutedResult(
        result([{ lens: 'reliability', severity: 'warning', path: 'src\\app.ts', message: 'pass' }]),
        'reliability',
      ),
    );
    assert.match(reason, /path/);
  });

  test('a parent traversal path is refused as malformed_result', () => {
    const reason = refusalOf(
      validateExecutedResult(
        result([{ lens: 'reliability', severity: 'warning', path: 'src/../secret.ts', message: 'pass' }]),
        'reliability',
      ),
    );
    assert.match(reason, /path/);
  });

  test('line 0 is refused as malformed_result', () => {
    const reason = refusalOf(
      validateExecutedResult(
        result([{ lens: 'reliability', severity: 'warning', path: 'src/app.ts', line: 0, message: 'pass' }]),
        'reliability',
      ),
    );
    assert.match(reason, /line/);
  });

  test('a result that is not an object is refused as malformed_result', () => {
    const reason = refusalOf(validateExecutedResult('not a result', 'reliability'));
    assert.match(reason, /object/);
  });

  test('a findings field that is not an array is refused as malformed_result', () => {
    const reason = refusalOf(validateExecutedResult({ attestedBy: ATTESTED, findings: 'none' }, 'reliability'));
    assert.match(reason, /findings/);
  });

  test('a finding that is not an object is refused as malformed_result', () => {
    const reason = refusalOf(validateExecutedResult(result(['pass']), 'reliability'));
    assert.match(reason, /findings\[0\]/);
  });

  test('a blank attestedBy is refused as malformed_result', () => {
    const reason = refusalOf(validateExecutedResult(result([], '   '), 'reliability'));
    assert.match(reason, /attestedBy/);
  });

  test('relay lens prompt composition carries the lens instruction, frozen manifest, patch and clean contract', () => {
    const sha = 'a'.repeat(64);
    const prompt = composeLensPrompt({
      reviewId: 'review-exec-1',
      lens: 'reliability',
      baseRef: 'HEAD',
      diffSha256: sha,
      patch: 'diff --git a/app.ts b/app.ts\n+const x = 1;\n',
      frozenFiles: [{ path: 'app.ts', sha256: sha, size: 12, lineCount: 3 }],
    });
    assert.ok(prompt.includes('You are executing one review lens: reliability.'), `prompt: ${prompt}`);
    assert.ok(
      prompt.includes('Error paths: what happens on failure, timeout, partial write, empty input?'),
      `prompt must carry the reliability lens instruction: ${prompt}`,
    );
    assert.ok(
      prompt.includes(`- app.ts sha256=${sha} size=12 lines=3`),
      `prompt must carry the frozen manifest line: ${prompt}`,
    );
    assert.ok(prompt.includes('+const x = 1;'), `prompt must carry the patch text: ${prompt}`);
    assert.ok(
      prompt.includes(
        'report exactly one suggestion finding whose message begins with "clean:" and states that this lens found nothing',
      ),
      `prompt must carry the clean: contract sentence: ${prompt}`,
    );
  });

  test('refutation prompt carries the blocker, capturer, manifest, patch and both contract forms', () => {
    const sha = 'a'.repeat(64);
    const prompt = composeRefutationPrompt({
      reviewId: 'review-exec-1',
      findingIndex: 0,
      baseRef: 'HEAD',
      diffSha256: sha,
      patch: 'diff --git a/app.ts b/app.ts\n+const x = 1;\n',
      frozenFiles: [{ path: 'app.ts', sha256: sha, size: 12, lineCount: 3 }],
      finding: {
        lens: 'reliability',
        severity: 'blocker',
        path: 'app.ts',
        line: 2,
        message: 'guarded upstream is not checked',
        attestedBy: 'capturer-x',
        recordedAt: '2026-01-01T00:00:00.000Z',
      },
    });
    assert.ok(prompt.includes('guarded upstream is not checked'), `prompt must carry the finding message: ${prompt}`);
    assert.ok(prompt.includes('capturer-x'), `prompt must name the capturer attestedBy: ${prompt}`);
    assert.ok(
      prompt.includes('must not be the capturer') || prompt.includes('never the capturer') || prompt.includes('must never be capturer-x'),
      `prompt must instruct the refuter identity is never the capturer: ${prompt}`,
    );
    assert.ok(
      prompt.includes(`- app.ts sha256=${sha} size=12 lines=3`),
      `prompt must carry the frozen manifest line: ${prompt}`,
    );
    assert.ok(prompt.includes('+const x = 1;'), `prompt must carry the patch text: ${prompt}`);
    assert.ok(prompt.includes('"by"') && prompt.includes('"reason"'), `prompt must carry the by/reason contract: ${prompt}`);
    assert.ok(prompt.includes('{"upheld":true}'), `prompt must carry the upheld contract form: ${prompt}`);
    assert.ok(prompt.includes('blocker'), `prompt must say this is a blocker refutation: ${prompt}`);
    assert.ok(prompt.includes('reliability'), `prompt must carry the finding lens: ${prompt}`);
  });

  test('refutation prompt with probeDir names the probe tree and instructs reproducing inside it', () => {
    const sha = 'a'.repeat(64);
    const probeDir = 'C:\\Users\\test\\AppData\\Local\\Temp\\gentle-mcp-probe-abc\\tree';
    const prompt = composeRefutationPrompt({
      reviewId: 'review-exec-1',
      findingIndex: 0,
      baseRef: 'HEAD',
      diffSha256: sha,
      patch: 'diff --git a/app.ts b/app.ts\n+const x = 1;\n',
      frozenFiles: [{ path: 'app.ts', sha256: sha, size: 12, lineCount: 3 }],
      finding: {
        lens: 'reliability',
        severity: 'blocker',
        path: 'app.ts',
        line: 2,
        message: 'guarded upstream is not checked',
        attestedBy: 'capturer-x',
        recordedAt: '2026-01-01T00:00:00.000Z',
      },
      probeDir,
    });
    assert.ok(prompt.includes(probeDir), `prompt must name the absolute probe tree: ${prompt}`);
    assert.match(prompt, /reproduce/i, `prompt must instruct reproducing the blocker: ${prompt}`);
    assert.ok(prompt.includes('path:line'), `prompt must instruct citing path:line from the probe tree: ${prompt}`);
  });

  test('the refusal set is the closed set the service can raise', () => {
    assert.deepEqual([...EXECUTION_REFUSALS], [
      'executor_unavailable',
      'executor_timeout',
      'context_budget_exceeded',
      'malformed_result',
      'candidate_moved',
      'lens_not_planned',
    ]);
    const error = new LensExecutionRefusedError('candidate_moved', 'the candidate moved');
    assert.equal(error.code, 'candidate_moved');
    assert.match(error.message, /^candidate_moved: the candidate moved$/);
  });
});
