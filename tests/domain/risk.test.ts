import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, test } from 'node:test';

import { MAX_CORRECTION_CONTEXT_LINES } from '../../src/domain/review.ts';

import {
  AGENT_ESCALATION_REASON_MAX_BYTES,
  CORRECTION_BUDGET_POLICY,
  LENS_SELECTION_REASON_MAX,
  MAX_CORRECTION_CHANGED_LINES,
  assessRisk,
  correctionBudgetFor,
  escalateAssessment,
  requiredLensesForTier,
  reviewPolicyContent,
  reviewPolicyHash,
  REVIEW_POLICY_VERSION,
  selectAgentReviewLenses,
  selectReviewLenses,
  validateAgentEscalation,
  validateLensSelectionReason,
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

  test('a source file is medium and its default plan is only the reliability lens', () => {
    const assessment = assessRisk([file('src/app.ts')]);
    assert.equal(assessment.tier, 'medium');
    assert.deepEqual(assessment.reasons, ['source code']);
    assert.deepEqual(assessment.requiredLenses, ['reliability']);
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
    assert.deepEqual(assessment.requiredLenses, ['reliability']);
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

  test('requiredLenses follows the tier: none for passive, reliability for medium, all four in canonical order for high', () => {
    assert.deepEqual(assessRisk([file('a.md')]).requiredLenses, []);
    assert.deepEqual(assessRisk([file('a.ts')]).requiredLenses, ['reliability']);
    assert.deepEqual(assessRisk([file('.env')]).requiredLenses, [...CANONICAL_LENSES]);
  });

  test('requiredLensesForTier is the single lens plan and assessRisk uses it', () => {
    const sample: Record<RiskTier, string> = { passive: 'a.md', medium: 'a.ts', high: '.env' };
    for (const tier of ['passive', 'medium', 'high'] as RiskTier[]) {
      assert.deepEqual(requiredLensesForTier(tier), assessRisk([file(sample[tier])]).requiredLenses, `${tier} plan`);
    }
    assert.deepEqual(requiredLensesForTier('passive'), []);
    assert.deepEqual(requiredLensesForTier('medium'), ['reliability']);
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

describe('selectReviewLenses', () => {
  test('passive selects no lenses, even with a focus', () => {
    assert.deepEqual(selectReviewLenses({ tier: 'passive' }), []);
    assert.deepEqual(selectReviewLenses({ tier: 'passive' }, 'risk'), []);
  });

  test('medium defaults to the single reliability focus lens', () => {
    assert.deepEqual(selectReviewLenses({ tier: 'medium' }), ['reliability']);
  });

  test('medium with a focus selects exactly that lens', () => {
    assert.deepEqual(selectReviewLenses({ tier: 'medium' }, 'risk'), ['risk']);
    assert.deepEqual(selectReviewLenses({ tier: 'medium' }, 'resilience'), ['resilience']);
  });

  test('medium with an unsupported focus throws naming the value', () => {
    assert.throws(() => selectReviewLenses({ tier: 'medium' }, 'speed'), /unsupported review focus "speed"/);
  });

  test('high selects all four lenses in canonical order and ignores focus', () => {
    assert.deepEqual(selectReviewLenses({ tier: 'high' }), [...CANONICAL_LENSES]);
    assert.deepEqual(selectReviewLenses({ tier: 'high' }, 'risk'), [...CANONICAL_LENSES]);
    assert.deepEqual(selectReviewLenses({ tier: 'high' }, 'speed'), [...CANONICAL_LENSES]);
  });
});

describe('selectAgentReviewLenses', () => {
  test('a shuffled subset is returned in canonical order on medium and high', () => {
    assert.deepEqual(selectAgentReviewLenses({ tier: 'medium' }, ['resilience', 'risk']), ['risk', 'resilience']);
    assert.deepEqual(selectAgentReviewLenses({ tier: 'high' }, ['reliability']), ['reliability']);
    assert.deepEqual(
      selectAgentReviewLenses({ tier: 'high' }, ['resilience', 'reliability', 'readability', 'risk']),
      [...CANONICAL_LENSES],
    );
  });

  test('a repeated lens throws naming the repeat', () => {
    assert.throws(() => selectAgentReviewLenses({ tier: 'high' }, ['risk', 'risk']), /repeated review lens "risk"/);
  });

  test('an unknown lens throws naming the value', () => {
    assert.throws(() => selectAgentReviewLenses({ tier: 'medium' }, ['speed']), /unknown review lens "speed"/);
  });

  test('an empty selection throws', () => {
    assert.throws(() => selectAgentReviewLenses({ tier: 'medium' }, []), /an agent lens selection names no lens/);
  });

  test('a passive tier refuses an agent selection naming the tier', () => {
    assert.throws(
      () => selectAgentReviewLenses({ tier: 'passive' }, ['risk']),
      /an agent lens selection needs a medium or high risk review, not "passive"/,
    );
  });
});

describe('validateLensSelectionReason', () => {
  test('a short non-blank reason passes and the bound is 500 characters', () => {
    assert.equal(LENS_SELECTION_REASON_MAX, 500);
    validateLensSelectionReason('reliability is the risk here');
    validateLensSelectionReason('x'.repeat(500));
  });

  test('blank or over-long reasons throw the bounded-reason error', () => {
    const expected = /a lens selection reason is required and must be at most 500 characters/;
    assert.throws(() => validateLensSelectionReason(''), expected);
    assert.throws(() => validateLensSelectionReason('   '), expected);
    assert.throws(() => validateLensSelectionReason('x'.repeat(501)), expected);
  });
});

describe('agent escalation', () => {
  const escalation = { item: 6, reason: 'no test would catch a regression here' };

  test('escalating a passive assessment raises it to high with agent_escalation first and all four lenses', () => {
    const escalated = escalateAssessment(assessRisk([file('README.md')]), escalation);
    assert.equal(escalated.tier, 'high');
    assert.deepEqual(escalated.reasons, ['agent_escalation']);
    assert.deepEqual(escalated.requiredLenses, [...CANONICAL_LENSES]);
  });

  test('escalating a medium assessment raises it to high and prepends agent_escalation to the original reasons', () => {
    const escalated = escalateAssessment(assessRisk([file('src/app.ts')]), escalation);
    assert.equal(escalated.tier, 'high');
    assert.deepEqual(escalated.reasons, ['agent_escalation', 'source code']);
    assert.deepEqual(escalated.requiredLenses, [...CANONICAL_LENSES]);
  });

  test('a high assessment stays high with agent_escalation first and never duplicated', () => {
    const high = assessRisk([file('.env')]);
    const escalated = escalateAssessment(high, escalation);
    assert.equal(escalated.tier, 'high');
    assert.deepEqual(escalated.reasons, ['agent_escalation', 'secrets path']);
    const again = escalateAssessment({ tier: 'high', reasons: ['agent_escalation', 'secrets path'], requiredLenses: [...CANONICAL_LENSES] }, escalation);
    assert.deepEqual(again.reasons, ['agent_escalation', 'secrets path']);
  });

  test('no escalation returns the assessment unchanged', () => {
    const assessment = assessRisk([file('src/app.ts')]);
    assert.equal(escalateAssessment(assessment), assessment);
    assert.equal(escalateAssessment(assessment, undefined).tier, 'medium');
  });

  test('validateAgentEscalation refuses items outside 1..6 and non-integer items', () => {
    const expected = /an agent escalation requires an item from 1 to 6 and a non-empty bounded reason/;
    assert.throws(() => validateAgentEscalation({ item: 0, reason: 'security' }), expected);
    assert.throws(() => validateAgentEscalation({ item: 7, reason: 'security' }), expected);
    assert.throws(() => validateAgentEscalation({ item: 1.5, reason: 'security' }), expected);
  });

  test('validateAgentEscalation refuses a blank reason and a reason over 500 UTF-8 bytes', () => {
    const expected = /an agent escalation requires an item from 1 to 6 and a non-empty bounded reason/;
    assert.throws(() => validateAgentEscalation({ item: 2, reason: '   ' }), expected);
    // 'é' is two UTF-8 bytes: 251 of them are 502 bytes in only 251 characters.
    assert.equal('é'.repeat(251).length, 251);
    assert.throws(() => validateAgentEscalation({ item: 2, reason: 'é'.repeat(251) }), expected);
    assert.throws(() => validateAgentEscalation({ item: 2, reason: 'x'.repeat(501) }), expected);
  });

  test('validateAgentEscalation accepts a reason of exactly 500 UTF-8 bytes', () => {
    assert.equal(AGENT_ESCALATION_REASON_MAX_BYTES, 500);
    validateAgentEscalation({ item: 2, reason: 'é'.repeat(250) });
    validateAgentEscalation({ item: 1, reason: '  data could be destroyed  ' });
  });
});

describe('correctionBudgetFor (floor_two, ADR 0024)', () => {
  test('the cap and policy constants mirror gentle-ai', () => {
    assert.equal(MAX_CORRECTION_CHANGED_LINES, 200);
    assert.equal(CORRECTION_BUDGET_POLICY, 'floor_two');
  });

  test('matrix: 0->0, positive tiny candidates floor at 2, half rounded up capped at 200', () => {
    const cases: [number, number][] = [
      [0, 0],
      [1, 2],
      [2, 2],
      [3, 2],
      [4, 2],
      [5, 3],
      [399, 200],
      [400, 200],
      [401, 200],
    ];
    for (const [input, expected] of cases) {
      assert.equal(correctionBudgetFor(input), expected, `correctionBudgetFor(${input})`);
    }
  });

  test('negative and non-integer inputs are refused', () => {
    for (const bad of [-1, -100, 1.5, 0.5, NaN, Infinity]) {
      assert.throws(() => correctionBudgetFor(bad), /original changed lines cannot be negative/, `for ${bad}`);
    }
  });
});

describe('frozen review policy (ADR 0028)', () => {
  test('reviewPolicyContent is deterministic across calls', () => {
    assert.equal(reviewPolicyContent(), reviewPolicyContent());
  });

  test('reviewPolicyContent is the exact canonical rules JSON in fixed key order', () => {
    assert.equal(REVIEW_POLICY_VERSION, 1);
    const expected = JSON.stringify({
      version: 1,
      tiers: ['passive', 'medium', 'high'],
      lensPlans: {
        passive: [],
        medium: ['reliability'],
        high: ['risk', 'readability', 'reliability', 'resilience'],
      },
      focusDefault: 'reliability',
      agentEscalationItems: [1, 2, 3, 4, 5, 6],
      correctionBudgetPolicy: 'floor_two',
      maxCorrectionChangedLines: 200,
      correctionContextLines: 20000,
    });
    assert.equal(reviewPolicyContent(), expected);
    const parsed = JSON.parse(reviewPolicyContent());
    assert.deepEqual(Object.keys(parsed), [
      'version',
      'tiers',
      'lensPlans',
      'focusDefault',
      'agentEscalationItems',
      'correctionBudgetPolicy',
      'maxCorrectionChangedLines',
      'correctionContextLines',
    ]);
  });

  test('the frozen lens plans match requiredLensesForTier per tier so the policy cannot drift from the planner', () => {
    const parsed = JSON.parse(reviewPolicyContent());
    for (const tier of ['passive', 'medium', 'high'] as RiskTier[]) {
      assert.deepEqual(parsed.lensPlans[tier], requiredLensesForTier(tier), `${tier} lens plan`);
    }
    assert.equal(parsed.correctionBudgetPolicy, CORRECTION_BUDGET_POLICY);
    assert.equal(parsed.maxCorrectionChangedLines, MAX_CORRECTION_CHANGED_LINES);
  });

  test('the frozen correction context lines pin the literal duplicated from review.ts MAX_CORRECTION_CONTEXT_LINES', () => {
    const parsed = JSON.parse(reviewPolicyContent());
    assert.equal(parsed.correctionContextLines, MAX_CORRECTION_CONTEXT_LINES);
    assert.ok(reviewPolicyContent().includes(`"correctionContextLines":${String(MAX_CORRECTION_CONTEXT_LINES)}`));
  });

  test('reviewPolicyHash is the sha256 hex of the canonical content', () => {
    const content = reviewPolicyContent();
    const expected = createHash('sha256').update(content).digest('hex');
    assert.equal(reviewPolicyHash(content), expected);
    assert.equal(reviewPolicyHash(), expected);
    assert.match(reviewPolicyHash(), /^[0-9a-f]{64}$/);
  });
});
