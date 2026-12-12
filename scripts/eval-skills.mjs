// Offline skill-triggering evals: an offline description-routing proxy,
// NOT a live-model eval. It scores each prompt in evals/skill-triggering.json
// against the real canonical catalog descriptions with the pure domain
// matcher (src/domain/skill-triggering.ts) and reports expected vs matched.
// It never calls a model, so it can only prove the descriptions route these
// prompts deterministically — real host/model behavior stays a manual gate.
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadCatalog } from '../dist/adapters/skill-catalog.js';
import { matchSkill } from '../dist/domain/skill-triggering.js';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
// Empty temp project: canonical package skills only, no project-local skills.
const projectRoot = mkdtempSync(join(tmpdir(), 'gentle-mcp-eval-skills-'));
const catalog = loadCatalog({ packageRoot, projectRoot });
const cases = JSON.parse(readFileSync(join(packageRoot, 'evals', 'skill-triggering.json'), 'utf8'));

let passed = 0;
for (const testCase of cases) {
  const matched = matchSkill(testCase.prompt, catalog.entries)?.name ?? null;
  const ok = matched === testCase.expected;
  if (ok) passed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${testCase.id}: expected=${JSON.stringify(testCase.expected)} got=${JSON.stringify(matched)}`);
}
console.log(`${passed}/${cases.length} passed`);
if (passed !== cases.length) process.exitCode = 1;
