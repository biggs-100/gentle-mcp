import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  SKILL_MATCH_THRESHOLD,
  STOPWORDS,
  matchSkill,
  scoreSkill,
} from '../../src/domain/skill-triggering.ts';
import { loadCatalog } from '../../dist/adapters/skill-catalog.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

describe('skill-triggering domain matcher', () => {
  test('name weighting beats description-only overlap covering more prompt tokens', () => {
    const named = { name: 'alpha-work', description: 'beta gamma' };
    const described = { name: 'delta', description: 'alpha beta gamma delta' };
    assert.equal(scoreSkill('alpha beta gamma', named), 5);
    assert.equal(scoreSkill('alpha beta gamma', described), 3);
    assert.deepEqual(matchSkill('alpha beta gamma', [described, named]), { name: 'alpha-work', score: 5 });
  });

  test('a tie at the top score is a miss, not a guess', () => {
    const a = { name: 'alpha', description: 'shared evidence tokens' };
    const b = { name: 'beta', description: 'shared evidence tokens' };
    assert.equal(scoreSkill('shared evidence', a), scoreSkill('shared evidence', b));
    assert.equal(matchSkill('shared evidence', [a, b]), null);
  });

  test('a top score below the threshold returns null', () => {
    const entry = { name: 'alpha', description: 'evidence' };
    assert.equal(scoreSkill('evidence', entry), 1);
    assert.ok(SKILL_MATCH_THRESHOLD > 1);
    assert.equal(matchSkill('evidence', [entry]), null);
    assert.equal(matchSkill('completely unrelated words here', [entry]), null);
  });

  test('stopwords do not score even when the description is made of them', () => {
    assert.ok(STOPWORDS.has('the'));
    const entry = { name: 'alpha', description: 'the and for with that this' };
    assert.equal(scoreSkill('the and for with that this', entry), 0);
    assert.equal(matchSkill('the and for with that this', [entry]), null);
  });

  test('only distinct prompt tokens score: repetition does not inflate the score', () => {
    const entry = { name: 'workflow', description: 'planning evidence' };
    assert.equal(scoreSkill('evidence evidence evidence planning planning', entry), scoreSkill('evidence planning', entry));
    assert.equal(scoreSkill('evidence planning', entry), 2);
  });

  test('a prompt naming the skill clears the threshold on the name weight alone', () => {
    const entry = { name: 'workflow', description: 'unrelated words only' };
    assert.equal(scoreSkill('workflow', entry), 3);
    assert.deepEqual(matchSkill('workflow', [entry]), { name: 'workflow', score: 3 });
  });
});

describe('skill-triggering eval gate (real canonical catalog)', () => {
  test('every case in evals/skill-triggering.json matches its expected skill or null', () => {
    const cases = JSON.parse(readFileSync(join(root, 'evals', 'skill-triggering.json'), 'utf8')) as Array<{
      id: string;
      prompt: string;
      expected: string | null;
    }>;
    const workflow = cases.filter((c) => c.expected === 'workflow');
    const review = cases.filter((c) => c.expected === 'review');
    const unrelated = cases.filter((c) => c.expected === null);
    assert.ok(cases.length >= 10, `expected at least 10 eval cases, got ${cases.length}`);
    assert.ok(workflow.length >= 4, `expected at least 4 workflow cases, got ${workflow.length}`);
    assert.ok(review.length >= 4, `expected at least 4 review cases, got ${review.length}`);
    assert.ok(unrelated.length >= 3, `expected at least 3 null cases, got ${unrelated.length}`);

    const projectRoot = mkdtempSync(join(tmpdir(), 'gentle-mcp-evals-'));
    const catalog = loadCatalog({ packageRoot: root, projectRoot });
    for (const testCase of cases) {
      const matched = matchSkill(testCase.prompt, catalog.entries);
      assert.equal(matched?.name ?? null, testCase.expected, `${testCase.id}: prompt=${JSON.stringify(testCase.prompt)} matched=${JSON.stringify(matched)}`);
    }
  });
});
