import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  UPDATE_CHECK_COOLDOWN_MS,
  compareVersions,
  decideUpdateCheck,
  isValidVersion,
  resolveUpdateChannel,
  updateCacheFreshness,
  type UpdateCheckCacheRecord,
} from '../../src/domain/update-policy.ts';

describe('update channel resolution', () => {
  test('unset or blank channel defaults to latest', () => {
    assert.deepEqual(resolveUpdateChannel(undefined), { ok: true, channel: 'latest' });
    assert.deepEqual(resolveUpdateChannel(''), { ok: true, channel: 'latest' });
    assert.deepEqual(resolveUpdateChannel('   '), { ok: true, channel: 'latest' });
  });

  test('latest and beta resolve case-insensitively with surrounding whitespace trimmed', () => {
    assert.deepEqual(resolveUpdateChannel('latest'), { ok: true, channel: 'latest' });
    assert.deepEqual(resolveUpdateChannel(' LATEST '), { ok: true, channel: 'latest' });
    assert.deepEqual(resolveUpdateChannel('Beta'), { ok: true, channel: 'beta' });
    assert.deepEqual(resolveUpdateChannel('\tbeta\n'), { ok: true, channel: 'beta' });
  });

  test('an unknown channel errors naming the value and the supported channels', () => {
    const result = resolveUpdateChannel('nightly');
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.match(result.error, /nightly/);
      assert.match(result.error, /latest/);
      assert.match(result.error, /beta/);
    }
  });
});

describe('update check cooldown discipline', () => {
  const now = '2026-01-01T12:00:00.000Z';
  const fresh: UpdateCheckCacheRecord = { checkedAt: '2026-01-01T11:00:00.000Z', channel: 'latest', latestVersion: '1.3.0' };

  test('cooldown is six hours (reference-product parity)', () => {
    assert.equal(UPDATE_CHECK_COOLDOWN_MS, 6 * 3_600_000);
  });

  test('a fresh cache for the same channel skips the check', () => {
    assert.equal(decideUpdateCheck({ now, cache: fresh, channel: 'latest' }), 'skip');
  });

  test('a cache at or past the cooldown rechecks', () => {
    const exactlyStale: UpdateCheckCacheRecord = { ...fresh, checkedAt: '2026-01-01T06:00:00.000Z' };
    assert.equal(decideUpdateCheck({ now, cache: exactlyStale, channel: 'latest' }), 'check');
    const older: UpdateCheckCacheRecord = { ...fresh, checkedAt: '2025-12-31T00:00:00.000Z' };
    assert.equal(decideUpdateCheck({ now, cache: older, channel: 'latest' }), 'check');
  });

  test('force always rechecks, a missing cache rechecks, and a channel switch rechecks', () => {
    assert.equal(decideUpdateCheck({ now, cache: fresh, channel: 'latest', force: true }), 'check');
    assert.equal(decideUpdateCheck({ now, cache: null, channel: 'latest' }), 'check');
    assert.equal(decideUpdateCheck({ now, cache: fresh, channel: 'beta' }), 'check');
  });

  test('malformed or future cache timestamps recheck instead of trusting the cache', () => {
    const malformed: UpdateCheckCacheRecord = { ...fresh, checkedAt: 'not-a-date' };
    assert.equal(decideUpdateCheck({ now, cache: malformed, channel: 'latest' }), 'check');
    const future: UpdateCheckCacheRecord = { ...fresh, checkedAt: '2026-01-02T12:00:00.000Z' };
    assert.equal(decideUpdateCheck({ now, cache: future, channel: 'latest' }), 'check');
    assert.equal(decideUpdateCheck({ now: 'garbage', cache: fresh, channel: 'latest' }), 'check');
  });
});

describe('update cache freshness is the single cooldown-age decision', () => {
  const now = '2026-01-01T12:00:00.000Z';
  const fresh: UpdateCheckCacheRecord = { checkedAt: '2026-01-01T11:00:00.000Z', channel: 'latest', latestVersion: '1.3.0' };

  test('a cache inside the cooldown is fresh, at or past it is stale, and no cache is stale', () => {
    assert.equal(updateCacheFreshness(fresh, now), 'fresh');
    assert.equal(updateCacheFreshness({ ...fresh, checkedAt: '2026-01-01T06:00:00.000Z' }, now), 'stale');
    assert.equal(updateCacheFreshness(null, now), 'stale');
  });

  test('a future-dated cache is stale: clock skew can only make a cache look fresher than it is', () => {
    assert.equal(updateCacheFreshness({ ...fresh, checkedAt: '2026-01-02T12:00:00.000Z' }, now), 'stale');
  });

  test('malformed now or checkedAt is stale, matching decideUpdateCheck rechecking', () => {
    assert.equal(updateCacheFreshness({ ...fresh, checkedAt: 'not-a-date' }, now), 'stale');
    assert.equal(updateCacheFreshness(fresh, 'garbage'), 'stale');
  });
});

describe('version comparison follows semver ordering', () => {
  test('equal versions compare equal, build metadata ignored', () => {
    assert.equal(compareVersions('1.2.3', '1.2.3'), 0);
    assert.equal(compareVersions('1.2.3+build.5', '1.2.3'), 0);
    assert.equal(compareVersions('1.2.3-alpha+001', '1.2.3-alpha'), 0);
  });

  test('major, minor and patch order numerically', () => {
    assert.equal(compareVersions('1.2.0', '1.3.0'), -1);
    assert.equal(compareVersions('1.3.0', '1.2.0'), 1);
    assert.equal(compareVersions('2.0.0', '1.9.9'), 1);
    assert.equal(compareVersions('1.10.0', '1.9.0'), 1);
    assert.equal(compareVersions('1.2.3', '1.2.4'), -1);
  });

  test('a prerelease sorts before its release', () => {
    assert.equal(compareVersions('1.3.0-beta.1', '1.3.0'), -1);
    assert.equal(compareVersions('1.3.0', '1.3.0-beta.1'), 1);
    assert.equal(compareVersions('1.2.0', '1.3.0-beta.1'), -1);
  });

  test('prerelease identifiers order per semver: numeric numerically, numeric below alphanumeric, shorter below longer', () => {
    assert.equal(compareVersions('1.0.0-alpha.2', '1.0.0-alpha.10'), -1);
    assert.equal(compareVersions('1.0.0-alpha.10', '1.0.0-alpha.2'), 1);
    assert.equal(compareVersions('1.0.0-1', '1.0.0-alpha'), -1);
    assert.equal(compareVersions('1.0.0-alpha', '1.0.0-alpha.1'), -1);
    assert.equal(compareVersions('1.0.0-alpha.beta', '1.0.0-beta'), -1);
    assert.equal(compareVersions('1.0.0-beta', '1.0.0-beta.2'), -1);
    assert.equal(compareVersions('1.0.0-beta.2', '1.0.0-beta.11'), -1);
    assert.equal(compareVersions('1.0.0-rc.1', '1.0.0'), -1);
  });
});

describe('version validity gates what the registry may claim', () => {
  test('plain and prerelease versions are valid', () => {
    for (const v of ['0.0.0', '1.2.3', '1.3.0-beta.1', '2.0.0-rc.1+build', '1.0.0-alpha.beta.2']) {
      assert.equal(isValidVersion(v), true, v);
    }
  });

  test('partial, prefixed, empty and leading-zero forms are invalid', () => {
    for (const v of ['', '1.2', '1', 'v1.2.3', '01.2.3', '1.02.3', '1.2.3-', '1.2.3+', '1.2.3-01', '1.2.x', 'latest', '1.2.3-alpha..1', ' 1.2.3', '1.2.3 ']) {
      assert.equal(isValidVersion(v), false, JSON.stringify(v));
    }
  });
});
