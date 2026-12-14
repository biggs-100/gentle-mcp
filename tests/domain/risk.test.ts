import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  assessRisk,
  requiredLensesForTier,
  type RiskAssessment,
  type RiskInput,
  type RiskTier,
} from '../../src/domain/risk.ts';

const CANONICAL_LENSES = ['risk', 'readability', 'reliability', 'resilience'] as const;
const HIGH_REASONS = new Set(['secrets path', 'auth path', 'workflow file', 'binary file', 'executable script']);

function file(path: string, overrides: Partial<RiskInput> = {}): RiskInput {
  return { path, size: 10, ...overrides };
}

// Re-derives the tier from the reasons alone. assessRisk's output must always
// agree with this: the reasons are the explanation a human reads, so a tier
// that cannot be derived from them would be an unexplained verdict.
function tierFromReasons(assessment: RiskAssessment): RiskTier {
  if (assessment.reasons.length === 0) return 'passive';
  return assessment.reasons.some((reason) => HIGH_REASONS.has(reason)) ? 'high' : 'medium';
}

describe('assessRisk', () => {
  test('an empty file list is passive with no reasons and no required lenses', () => {
    assert.deepEqual(assessRisk([]), { tier: 'passive', reasons: [], requiredLenses: [] });
  });

  test('markdown-only changes are passive and require no lens', () => {
    const assessment = assessRisk([file('README.md'), file('docs/guide.mdx'), file('notes.txt')]);
    assert.equal(assessment.tier, 'passive');
    assert.deepEqual(assessment.reasons, []);
    assert.deepEqual(assessment.requiredLenses, []);
  });

  test('a source file is medium and requires only the risk lens', () => {
    const assessment = assessRisk([file('src/app.ts')]);
    assert.equal(assessment.tier, 'medium');
    assert.deepEqual(assessment.reasons, ['source code']);
    assert.deepEqual(assessment.requiredLenses, ['risk']);
  });

  test('a config file alone is medium', () => {
    for (const path of ['package.json', 'tsconfig.build.json', 'conf/app.yaml', 'pyproject.toml']) {
      const assessment = assessRisk([file(path)]);
      assert.equal(assessment.tier, 'medium', `${path} must be medium`);
      assert.ok(assessment.reasons.includes('config file'), `${path} reasons: ${assessment.reasons.join(', ')}`);
    }
  });

  test('a deleted file is medium, not passive, even with a passive extension', () => {
    const assessment = assessRisk([file('docs/old.md', { deleted: true })]);
    assert.equal(assessment.tier, 'medium');
    assert.deepEqual(assessment.reasons, ['deleted file']);
    assert.deepEqual(assessment.requiredLenses, ['risk']);
  });

  test('a secrets path is high', () => {
    for (const path of ['.env', 'config/production.env', 'certs/server.pem', 'keys/id.key', 'aws/credentials']) {
      const assessment = assessRisk([file(path)]);
      assert.equal(assessment.tier, 'high', `${path} must be high`);
      assert.ok(assessment.reasons.includes('secrets path'), `${path} reasons: ${assessment.reasons.join(', ')}`);
    }
  });

  test('an auth path is high', () => {
    for (const path of ['src/auth/login.ts', 'server/oauth/callback.ts', 'lib/session/store.ts', 'api/payment/handler.ts']) {
      const assessment = assessRisk([file(path)]);
      assert.equal(assessment.tier, 'high', `${path} must be high`);
      assert.ok(assessment.reasons.includes('auth path'), `${path} reasons: ${assessment.reasons.join(', ')}`);
    }
  });

  test('test paths are excluded from the auth reason', () => {
    const assessment = assessRisk([file('src/auth/login.test.ts')]);
    assert.equal(assessment.tier, 'medium');
    assert.equal(assessment.reasons.includes('auth path'), false);
    assert.deepEqual(assessment.reasons, ['source code']);
  });

  test('auth is matched per path-segment word, with a short extension stripped first', () => {
    for (const path of ['src/auth.ts', 'lib/token.ts', 'oauth.ts', 'session-manager.ts', 'src/auth/login.ts']) {
      const assessment = assessRisk([file(path)]);
      assert.equal(assessment.tier, 'high', `${path} must be high`);
      assert.ok(assessment.reasons.includes('auth path'), `${path} reasons: ${assessment.reasons.join(', ')}`);
    }
  });

  test('a test path is still excluded from auth when its segment word is auth', () => {
    const assessment = assessRisk([file('tests/auth.test.ts')]);
    assert.equal(assessment.tier, 'medium');
    assert.equal(assessment.reasons.includes('auth path'), false);
    assert.deepEqual(assessment.reasons, ['source code']);
  });

  test('a passive extension never hides a secrets reason', () => {
    for (const path of ['secrets.txt', 'credentials.md', '.env.md']) {
      const assessment = assessRisk([file(path)]);
      assert.equal(assessment.tier, 'high', `${path} must be high`);
      assert.ok(assessment.reasons.includes('secrets path'), `${path} reasons: ${assessment.reasons.join(', ')}`);
      assert.deepEqual(assessment.requiredLenses, [...CANONICAL_LENSES]);
    }
  });

  test('a workflow file is high', () => {
    for (const path of ['.github/workflows/ci.yml', 'Dockerfile', 'build/Makefile']) {
      const assessment = assessRisk([file(path)]);
      assert.equal(assessment.tier, 'high', `${path} must be high`);
      assert.ok(assessment.reasons.includes('workflow file'), `${path} reasons: ${assessment.reasons.join(', ')}`);
    }
  });

  test('a binary file is high even when its extension would be passive', () => {
    const assessment = assessRisk([file('docs/diagram.md', { binary: true })]);
    assert.equal(assessment.tier, 'high');
    assert.deepEqual(assessment.reasons, ['binary file']);
  });

  test('an executable script is high', () => {
    for (const path of ['scripts/deploy.sh', 'tools/run.ps1', 'bin/start.bat', 'bin/run.exe']) {
      const assessment = assessRisk([file(path)]);
      assert.equal(assessment.tier, 'high', `${path} must be high`);
      assert.ok(assessment.reasons.includes('executable script'), `${path} reasons: ${assessment.reasons.join(', ')}`);
    }
  });

  test('reasons are canonical: sorted, unique, one token per matching rule', () => {
    const assessment = assessRisk([file('src/auth/a.ts'), file('src/auth/b.ts'), file('package.json')]);
    assert.deepEqual(assessment.reasons, ['auth path', 'config file']);
    assert.deepEqual([...assessment.reasons].sort(), assessment.reasons);
    assert.equal(new Set(assessment.reasons).size, assessment.reasons.length);
  });

  test('requiredLenses follows the tier: none for passive, risk for medium, all four in canonical order for high', () => {
    assert.deepEqual(assessRisk([file('a.md')]).requiredLenses, []);
    assert.deepEqual(assessRisk([file('a.ts')]).requiredLenses, ['risk']);
    assert.deepEqual(assessRisk([file('.env')]).requiredLenses, [...CANONICAL_LENSES]);
  });

  test('requiredLensesForTier is the single lens plan and assessRisk uses it', () => {
    const sample: Record<RiskTier, string> = { passive: 'a.md', medium: 'a.ts', high: '.env' };
    for (const tier of ['passive', 'medium', 'high'] as RiskTier[]) {
      assert.deepEqual(requiredLensesForTier(tier), assessRisk([file(sample[tier])]).requiredLenses, `${tier} plan`);
    }
    assert.deepEqual(requiredLensesForTier('passive'), []);
    assert.deepEqual(requiredLensesForTier('medium'), ['risk']);
    assert.deepEqual(requiredLensesForTier('high'), [...CANONICAL_LENSES]);
  });

  test('a short alphanumeric extension is stripped before matching a segment word', () => {
    // `login.token`: the 5-char suffix is treated as an extension and dropped,
    // so `token` no longer names auth. `login.session`: the 7-char suffix is
    // kept as a name part and splits into the auth word `session`.
    assert.equal(assessRisk([file('src/login.token')]).reasons.includes('auth path'), false);
    assert.equal(assessRisk([file('src/login.session')]).reasons.includes('auth path'), true);
    assert.equal(assessRisk([file('src/auth.ts')]).reasons.includes('auth path'), true);
  });

  test('the tier is always re-derivable from the reported reasons', () => {
    const cases: RiskInput[][] = [
      [],
      [file('a.md')],
      [file('a.ts')],
      [file('package.json')],
      [file('src/auth/login.ts')],
      [file('src/auth/login.test.ts')],
      [file('src/auth.ts')],
      [file('session-manager.ts')],
      [file('secrets.txt')],
      [file('.env.md')],
      [file('.github/workflows/ci.yml')],
      [file('docs/x.md', { deleted: true })],
      [file('docs/x.md', { binary: true })],
      [file('deploy.sh')],
      [file('a.md'), file('src/auth/login.ts'), file('package.json')],
    ];
    for (const files of cases) {
      const assessment = assessRisk(files);
      assert.equal(
        assessment.tier,
        tierFromReasons(assessment),
        `${JSON.stringify(files)} -> ${assessment.tier} with reasons ${assessment.reasons.join(', ')}`,
      );
    }
  });
});
