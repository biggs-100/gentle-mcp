import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  ConsentRequiredError,
  checkConsent,
  consentRequest,
  type ConsentRequest,
} from '../../src/domain/consent.ts';
import { assessRisk } from '../../src/domain/risk.ts';

const HASH = 'a'.repeat(64);
const OTHER = 'b'.repeat(64);

const PASSIVE = assessRisk([]);
const MEDIUM = assessRisk([{ path: 'src/app.ts', size: 10 }]);
const HIGH = assessRisk([{ path: 'deploy.sh', size: 10 }]);

describe('consentRequest', () => {
  test('a passive candidate needs no consent, so no envelope is built', () => {
    assert.equal(consentRequest(PASSIVE, HASH), undefined);
  });

  test('a medium candidate yields the full envelope naming the exact diff', () => {
    assert.deepEqual(consentRequest(MEDIUM, HASH), {
      required: true,
      tier: 'medium',
      reasons: ['source code'],
      requiredLenses: ['reliability'],
      diffSha256: HASH,
      offPath: 'leave this candidate unreviewed',
    });
  });

  test('a high candidate names the high tier and every required lens', () => {
    const request = consentRequest(HIGH, HASH) as ConsentRequest;
    assert.equal(request.tier, 'high');
    assert.deepEqual(request.reasons, ['executable script']);
    assert.deepEqual(request.requiredLenses, ['risk', 'readability', 'reliability', 'resilience']);
    assert.equal(request.required, true);
    assert.equal(request.offPath, 'leave this candidate unreviewed');
  });
});

describe('checkConsent', () => {
  test('a passive candidate is always ok, even with garbage consent', () => {
    for (const consent of [undefined, true, null, 'yes', [], {}]) {
      assert.deepEqual(checkConsent(PASSIVE, HASH, consent), { ok: true });
    }
  });

  test('consent naming the exact current diff is ok', () => {
    assert.deepEqual(checkConsent(MEDIUM, HASH, { diffSha256: HASH }), { ok: true });
  });

  test('consent naming a different diff is stale and carries the current envelope', () => {
    const decision = checkConsent(MEDIUM, HASH, { diffSha256: OTHER });
    assert.equal(decision.ok, false);
    if (decision.ok) return;
    assert.equal(decision.reason, 'stale');
    assert.equal(decision.request.diffSha256, HASH, 'the stale envelope names the current candidate');
  });

  test('a bare boolean, undefined, null, a string, an array or an object without a hash is missing consent', () => {
    for (const consent of [true, false, undefined, null, 'a'.repeat(64), [HASH], {}, { diffSha256: 42 }]) {
      const decision = checkConsent(MEDIUM, HASH, consent);
      assert.equal(decision.ok, false, `consent ${JSON.stringify(consent)} must not grant`);
      if (decision.ok) continue;
      assert.equal(decision.reason, 'missing');
      assert.equal(decision.request.diffSha256, HASH);
    }
  });
});

describe('ConsentRequiredError', () => {
  test('a missing consent message names the tier, reasons, exact hash, lenses and the off path', () => {
    const request = consentRequest(MEDIUM, HASH) as ConsentRequest;
    const error = new ConsentRequiredError(request, 'missing');
    assert.equal(error.request, request);
    const message = error.message;
    assert.match(message, /review risk is medium/);
    assert.match(message, /source code/);
    assert.ok(message.includes(HASH), message);
    assert.match(message, /required lenses: reliability/);
    assert.match(message, /leave this candidate unreviewed/);
    assert.match(message, /review_start with consent: \{ diffSha256/);
  });

  test('a stale consent message names the current hash and points back at review_assess', () => {
    const request = consentRequest(MEDIUM, HASH) as ConsentRequest;
    const error = new ConsentRequiredError(request, 'stale');
    assert.ok(error.message.includes(`current ${HASH}`), error.message);
    assert.match(error.message, /review_assess/);
    assert.match(error.message, /consent names a different candidate/);
  });
});
