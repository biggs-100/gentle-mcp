import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  EXECUTION_REFUSALS,
  LensExecutionRefusedError,
  composeLensPrompt,
  composeRefutationPrompt,
  extractFindingsJson,
  validateExecutedResult,
} from '../../src/domain/review-execution.ts';
import { FINDING_SEVERITIES, REVIEW_LENSES } from '../../src/domain/review.ts';
import {
  PROBE_REFUSALS,
  REPLAY_MAX_CLAIM_STDOUT_CHARS,
  normalizeProbePaths,
  replayClaimsMatch,
  validateReplayClaim,
} from '../../src/domain/probe-tree.ts';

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

  test('replay claim validator admits a valid claim and refuses malformed shapes', () => {
    const valid = validateReplayClaim({ argv: ['node', 'check.mjs'], exitCode: 3, stdout: 'out\n' });
    assert.equal(valid.ok, true);
    assert.deepEqual(valid.ok ? valid.claim : null, { argv: ['node', 'check.mjs'], exitCode: 3, stdout: 'out\n' });

    const refused = (claim: unknown, pattern: RegExp) => {
      const validated = validateReplayClaim(claim);
      assert.equal(validated.ok, false, `expected refusal for ${JSON.stringify(claim)?.slice(0, 80)}`);
      assert.match(validated.ok === false ? validated.reason : '', pattern);
    };
    refused({ argv: [], exitCode: 0, stdout: '' }, /argv/);
    refused({ argv: Array.from({ length: 17 }, () => 'x'), exitCode: 0, stdout: '' }, /argv/);
    refused({ argv: [''], exitCode: 0, stdout: '' }, /argv/);
    refused({ argv: ['x'.repeat(1025)], exitCode: 0, stdout: '' }, /argv/);
    refused({ argv: [42], exitCode: 0, stdout: '' }, /argv/);
    refused({ argv: ['node'], exitCode: 1.5, stdout: '' }, /exitCode/);
    refused({ argv: ['node'], exitCode: '0', stdout: '' }, /exitCode/);
    refused({ argv: ['node'], exitCode: 0, stdout: 42 }, /stdout/);
    refused({ argv: ['node'], exitCode: 0, stdout: 'x'.repeat(REPLAY_MAX_CLAIM_STDOUT_CHARS + 1) }, /stdout/);
    refused('not a claim', /object/);
    refused(null, /object/);
    // Boundary: stdout exactly at the claim cap is admitted.
    assert.equal(
      validateReplayClaim({ argv: ['node'], exitCode: 0, stdout: 'x'.repeat(REPLAY_MAX_CLAIM_STDOUT_CHARS) }).ok,
      true,
    );
  });

  test('probe refusal set is extended with the replay refusals', () => {
    assert.deepEqual([...PROBE_REFUSALS], [
      'probe_materialization_failed',
      'probe_symlink_refused',
      'replay_malformed',
      'replay_mismatch',
      'replay_output_too_large',
      'replay_unavailable',
      'replay_timeout',
    ]);
  });

  test('probe path normalization makes different probe tokens compare equal and leaves other text untouched', () => {
    const a = normalizeProbePaths('ran in C:\\Temp\\gentle-mcp-probe-abc123\\tree and done');
    const b = normalizeProbePaths('ran in C:\\Temp\\gentle-mcp-probe-XYZ_9-zz\\tree and done');
    assert.equal(a, b);
    assert.equal(a, 'ran in C:\\Temp\\gentle-mcp-probe-<probe>\\tree and done');
    assert.equal(normalizeProbePaths('no probe here, gentle-mcp-probe- stays'), 'no probe here, gentle-mcp-probe- stays');
    assert.equal(normalizeProbePaths('gentle-mcp-probe-one then gentle-mcp-probe-two'), 'gentle-mcp-probe-<probe> then gentle-mcp-probe-<probe>');
  });

  test('replay match requires equal exit and normalized stdout, and a null exit never matches', () => {
    const claim = { argv: ['node'], exitCode: 3, stdout: 'in gentle-mcp-probe-requestAAA out\n' };
    assert.equal(replayClaimsMatch(claim, { exitCode: 3, stdout: 'in gentle-mcp-probe-requestAAA out\n' }), true);
    assert.equal(replayClaimsMatch(claim, { exitCode: 3, stdout: 'in gentle-mcp-probe-submitBBB out\n' }), true, 'path-variant stdout matches after normalization');
    assert.equal(replayClaimsMatch(claim, { exitCode: 0, stdout: 'in gentle-mcp-probe-requestAAA out\n' }), false, 'exit mismatch');
    assert.equal(replayClaimsMatch(claim, { exitCode: null, stdout: 'in gentle-mcp-probe-requestAAA out\n' }), false, 'null exit');
    assert.equal(replayClaimsMatch(claim, { exitCode: 3, stdout: 'different\n' }), false, 'stdout mismatch');
  });

  test('refutation prompt carries the optional reproduction claim contract', () => {
    const sha = 'a'.repeat(64);
    const prompt = composeRefutationPrompt({
      reviewId: 'review-exec-1',
      findingIndex: 0,
      baseRef: 'HEAD',
      diffSha256: sha,
      patch: 'patch',
      frozenFiles: [{ path: 'app.ts', sha256: sha, size: 12, lineCount: 3 }],
      finding: {
        lens: 'reliability',
        severity: 'blocker',
        path: 'app.ts',
        line: 2,
        message: 'boom',
        attestedBy: 'capturer-x',
        recordedAt: '2026-01-01T00:00:00.000Z',
      },
      probeDir: 'C:\\Temp\\gentle-mcp-probe-abc\\tree',
    });
    assert.ok(prompt.includes('"reproduction"'), `prompt must carry the reproduction form: ${prompt}`);
    assert.ok(prompt.includes('"argv"') && prompt.includes('"exitCode"') && prompt.includes('"stdout"'), `prompt must carry reproduction fields: ${prompt}`);
    assert.match(prompt, /without a shell/i, `prompt must say argv runs without a shell: ${prompt}`);
    assert.match(prompt, /fresh verified probe/i, `prompt must say replay runs in a fresh verified probe tree: ${prompt}`);
    assert.match(prompt, /relative paths/i, `prompt must prefer relative paths in command output: ${prompt}`);
  });

  test('extractFindingsJson returns the object from direct JSON text', () => {
    const text = JSON.stringify({ findings: [{ lens: 'risk', severity: 'warning', message: 'direct' }] });
    assert.deepEqual(extractFindingsJson(text), { findings: [{ lens: 'risk', severity: 'warning', message: 'direct' }] });
  });

  test('extractFindingsJson extracts findings JSON from a fenced code block', () => {
    const body = JSON.stringify({ findings: [{ lens: 'risk', severity: 'suggestion', message: 'clean: fenced' }] });
    assert.deepEqual(extractFindingsJson('```json\n' + body + '\n```'), JSON.parse(body));
  });

  test('extractFindingsJson takes the last qualifying object from prose-prefixed text', () => {
    const first = JSON.stringify({ findings: [{ lens: 'risk', severity: 'warning', message: 'first' }] });
    const last = JSON.stringify({ findings: [{ lens: 'risk', severity: 'blocker', message: 'last wins' }] });
    assert.deepEqual(extractFindingsJson(`Here is my review: ${first} and also ${last}`), JSON.parse(last));
  });

  test('extractFindingsJson prefers a fenced findings block over a trailing unfenced example object', () => {
    const real = JSON.stringify({ findings: [{ lens: 'risk', severity: 'warning', message: 'real fenced answer' }] });
    const trailing = JSON.stringify({ findings: [{ lens: 'risk', severity: 'warning', message: 'trailing example' }] });
    const text = '```json\n' + real + '\n```\r\nFor example, a findings object looks like: ' + trailing;
    assert.deepEqual(extractFindingsJson(text), JSON.parse(real));
  });

  test('extractFindingsJson scan path rejects a multi-key object that merely carries a findings key', () => {
    const multiKey = JSON.stringify({
      findings: [{ lens: 'risk', severity: 'warning', message: 'nested under extra keys' }],
      extra: 'not the exact {findings} key set',
    });
    assert.equal(extractFindingsJson('prose before ' + multiKey + ' prose after'), null);
  });

  test('extractFindingsJson returns null for brace-flood input without attempting unbalanced spans', () => {
    // 2 MiB of open braces: no balanced span exists, so the single-pass scan
    // collects none and attempts no parse. Completion within this runner's
    // own timeout is the bound (the pre-fix rescan-per-brace took minutes).
    assert.equal(extractFindingsJson('{'.repeat(2 * 1024 * 1024)), null);
  });

  test('extractFindingsJson finds findings at the top level of a deeply nested object in prose', () => {
    let nested: unknown = { leaf: true };
    for (let depth = 0; depth < 40; depth += 1) nested = { level: nested };
    const body = JSON.stringify({
      findings: [{ lens: 'risk', severity: 'suggestion', message: 'deep nesting', meta: nested }],
    });
    assert.deepEqual(extractFindingsJson('leading prose ' + body + ' trailing prose'), JSON.parse(body));
  });

  test('extractFindingsJson returns null when text has only non-findings objects', () => {
    assert.equal(extractFindingsJson('{"a":1} then {"b":[2,3]} done'), null);
    assert.equal(extractFindingsJson('[1,2,3]'), null);
  });

  test('extractFindingsJson returns null for empty text', () => {
    assert.equal(extractFindingsJson(''), null);
    assert.equal(extractFindingsJson('   \n\t  '), null);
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
