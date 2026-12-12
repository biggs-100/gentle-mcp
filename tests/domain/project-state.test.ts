import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  initialState,
  parseProjectState,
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
