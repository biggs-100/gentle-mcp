import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  initialState,
  parseProjectState,
  withReviewMode,
  withSetup,
  withoutSetup,
  type HostSetupRecord,
} from '../../src/domain/project-state.ts';

const CREATED = '2026-01-01T00:00:00.000Z';
const RECORD: HostSetupRecord = {
  configPath: '/cfg/claude.json',
  entrypoint: '/repo/dist/index.js',
  registeredAt: '2026-01-02T00:00:00.000Z',
};

describe('project state', () => {
  test('initialState defaults to an uninitialized-by-hosts schema-1 state named after the root', () => {
    assert.deepEqual(initialState('/work/my-project', CREATED), {
      schemaVersion: 1,
      project: { rootPath: '/work/my-project', name: 'my-project' },
      createdAt: CREATED,
      setups: {},
      tasks: [],
      reviews: [],
    });
  });

  test('withSetup records a host without mutating the previous state', () => {
    const before = initialState('/work/my-project', CREATED);
    const after = withSetup(before, 'claude', RECORD);
    assert.deepEqual(before.setups, {});
    assert.deepEqual(after.setups, { claude: RECORD });
    assert.notEqual(after, before);
  });

  test('withoutSetup removes only that host and leaves the original untouched', () => {
    const withBoth = withSetup(withSetup(initialState('/work/p', CREATED), 'claude', RECORD), 'opencode', RECORD);
    const after = withoutSetup(withBoth, 'claude');
    assert.deepEqual(after.setups, { opencode: RECORD });
    assert.deepEqual(Object.keys(withBoth.setups).sort(), ['claude', 'opencode']);
  });

  test('withSetup records an engram registration and parseProjectState roundtrips it', () => {
    const engramRecord: HostSetupRecord = {
      ...RECORD,
      engram: { command: ['/opt/engram/bin/engram', 'mcp'], registeredAt: '2026-01-03T00:00:00.000Z' },
    };
    const after = withSetup(initialState('/work/my-project', CREATED), 'claude', engramRecord);
    assert.deepEqual(after.setups.claude, engramRecord);
    assert.deepEqual(parseProjectState(after), after);
    // Absent engram stays valid (states written before engram registration existed).
    assert.deepEqual(parseProjectState(withSetup(initialState('/work/p', CREATED), 'claude', RECORD)).setups.claude, RECORD);
  });

  test('a pi setup record survives a parse/serialize round-trip instead of being dropped (ADR 0048)', () => {
    const piRecord: HostSetupRecord = { ...RECORD, configPath: '/cfg/pi/mcp.json' };
    const withPi = withSetup(initialState('/work/my-project', CREATED), 'pi', piRecord);
    assert.deepEqual(withPi.setups.pi, piRecord);
    assert.deepEqual(parseProjectState(withPi), withPi);
    assert.deepEqual(parseProjectState(withPi).setups.pi, piRecord);
    assert.deepEqual(withoutSetup(withPi, 'pi').setups, {});
  });

  test('a pi setup record carrying an installed-files ledger round-trips through parseProjectState (ADR 0048)', () => {
    const piRecord: HostSetupRecord = {
      ...RECORD,
      configPath: '/cfg/pi/mcp.json',
      installedFiles: [{ path: '/cfg/pi/skills/testing/SKILL.md', sha256: 'a'.repeat(64) }],
    };
    const withPi = withSetup(initialState('/work/my-project', CREATED), 'pi', piRecord);
    assert.deepEqual(parseProjectState(withPi), withPi);
    // Removing pi leaves sibling hosts untouched.
    const withBoth = withSetup(withPi, 'claude', RECORD);
    assert.deepEqual(withoutSetup(withBoth, 'pi').setups, { claude: RECORD });
  });

  test('parseProjectState rejects a malformed engram record instead of repairing it', () => {
    const valid = withSetup(initialState('/work/p', CREATED), 'claude', RECORD);
    for (const engram of [
      { command: 'engram mcp', registeredAt: '2026-01-03T00:00:00.000Z' },
      { command: [], registeredAt: '2026-01-03T00:00:00.000Z' },
      { command: ['engram', 42], registeredAt: '2026-01-03T00:00:00.000Z' },
      { command: ['engram', 'mcp'], registeredAt: 42 },
    ]) {
      assert.throws(
        () => parseProjectState({ ...valid, setups: { claude: { ...RECORD, engram } } }),
        /invalid gentle-mcp state/,
        `engram ${JSON.stringify(engram)} must reject`,
      );
    }
  });

  test('reviewMode roundtrips through withReviewMode and parseProjectState; absent stays omitted', () => {
    const base = initialState('/work/my-project', CREATED);
    assert.equal(base.reviewMode, undefined);
    assert.equal('reviewMode' in base, false, 'initialState must leave reviewMode absent');
    assert.equal(parseProjectState(base).reviewMode, undefined);
    assert.equal('reviewMode' in parseProjectState(base), false);

    const off = withReviewMode(base, 'off');
    assert.equal(off.reviewMode, 'off');
    assert.equal(base.reviewMode, undefined, 'withReviewMode must not mutate the previous state');
    assert.deepEqual(parseProjectState(off), off);

    const on = withReviewMode(base, 'on');
    assert.equal(on.reviewMode, 'on');
    assert.deepEqual(parseProjectState(on), on);

    const cleared = withReviewMode(off, undefined);
    assert.equal(cleared.reviewMode, undefined);
    assert.equal('reviewMode' in cleared, false, 'withReviewMode(undefined) must remove the field');
    assert.equal(off.reviewMode, 'off', 'clearing must not mutate the previous state');
    assert.deepEqual(parseProjectState(cleared), cleared);
  });

  test('parseProjectState fails closed on an invalid stored reviewMode instead of throwing', () => {
    const valid = initialState('/work/p', CREATED);
    for (const reviewMode of ['banana', 'ON', '', 42, true, null, {}, []]) {
      const parsed = parseProjectState({ ...valid, reviewMode });
      assert.equal(parsed.reviewMode, 'off', `reviewMode ${JSON.stringify(reviewMode)} must fail closed to off`);
    }
  });

  test('parseProjectState accepts a valid state and rejects wrong shapes loudly', () => {
    const valid = withSetup(initialState('/work/p', CREATED), 'opencode', RECORD);
    assert.deepEqual(parseProjectState(valid), valid);
    assert.throws(() => parseProjectState({ schemaVersion: 2 }), /invalid gentle-mcp state/);
    assert.throws(() => parseProjectState(null), /invalid gentle-mcp state/);
    assert.throws(
      () => parseProjectState({ ...valid, setups: { claude: { configPath: 42 } } }),
      /invalid gentle-mcp state/,
    );
  });
});
