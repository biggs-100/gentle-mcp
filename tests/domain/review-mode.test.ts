import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { coerceReviewModePreference, resolveReviewMode } from '../../src/domain/review-mode.ts';

describe('review mode coercion fails closed', () => {
  test('coerce keeps on and off, maps undefined and null to unset, and fails closed on anything else', () => {
    assert.equal(coerceReviewModePreference('on'), 'on');
    assert.equal(coerceReviewModePreference('off'), 'off');
    assert.equal(coerceReviewModePreference(undefined), undefined);
    assert.equal(coerceReviewModePreference(null), undefined);
    for (const garbage of ['banana', 'ON', 'On', '', 0, 1, 42, true, false, {}, [], ['on']]) {
      assert.equal(coerceReviewModePreference(garbage), 'off', `${JSON.stringify(garbage)} must fail closed to off`);
    }
  });
});

describe('review mode resolution: any off wins, on by default', () => {
  test('unset in both scopes is on, decided by default', () => {
    assert.deepEqual(resolveReviewMode({ global: undefined, clone: undefined }), {
      effective: 'on',
      source: 'default',
      global: 'unset',
      clone: 'unset',
    });
    assert.deepEqual(resolveReviewMode({}), {
      effective: 'on',
      source: 'default',
      global: 'unset',
      clone: 'unset',
    });
  });

  test('an explicit on in one scope with the other unset is on, decided by that scope', () => {
    assert.deepEqual(resolveReviewMode({ global: 'on', clone: undefined }), {
      effective: 'on',
      source: 'global',
      global: 'on',
      clone: 'unset',
    });
    assert.deepEqual(resolveReviewMode({ global: undefined, clone: 'on' }), {
      effective: 'on',
      source: 'clone',
      global: 'unset',
      clone: 'on',
    });
    // Clone wins the source label when both are on.
    assert.deepEqual(resolveReviewMode({ global: 'on', clone: 'on' }), {
      effective: 'on',
      source: 'clone',
      global: 'on',
      clone: 'on',
    });
  });

  test('clone off beats global on and global off beats clone on', () => {
    assert.deepEqual(resolveReviewMode({ global: 'on', clone: 'off' }), {
      effective: 'off',
      source: 'clone',
      global: 'on',
      clone: 'off',
    });
    assert.deepEqual(resolveReviewMode({ global: 'off', clone: 'on' }), {
      effective: 'off',
      source: 'global',
      global: 'off',
      clone: 'on',
    });
  });

  test('both off is off decided by clone; a single off in either scope is off', () => {
    assert.deepEqual(resolveReviewMode({ global: 'off', clone: 'off' }), {
      effective: 'off',
      source: 'clone',
      global: 'off',
      clone: 'off',
    });
    assert.deepEqual(resolveReviewMode({ global: 'off', clone: undefined }), {
      effective: 'off',
      source: 'global',
      global: 'off',
      clone: 'unset',
    });
    assert.deepEqual(resolveReviewMode({ global: undefined, clone: 'off' }), {
      effective: 'off',
      source: 'clone',
      global: 'unset',
      clone: 'off',
    });
  });

  test('invalid stored values coerce to off inside the resolver and win', () => {
    assert.deepEqual(resolveReviewMode({ global: 'banana', clone: 'on' }), {
      effective: 'off',
      source: 'global',
      global: 'off',
      clone: 'on',
    });
    assert.deepEqual(resolveReviewMode({ global: 'on', clone: 42 }), {
      effective: 'off',
      source: 'clone',
      global: 'on',
      clone: 'off',
    });
    assert.deepEqual(resolveReviewMode({ global: null, clone: null }), {
      effective: 'on',
      source: 'default',
      global: 'unset',
      clone: 'unset',
    });
  });
});
