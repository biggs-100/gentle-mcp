import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { planUninstall, type InstalledFileRecord } from '../../src/domain/install-ledger.ts';
import { initialState, parseProjectState, withSetup } from '../../src/domain/project-state.ts';

const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);
const HASH_C = 'c'.repeat(64);

describe('planUninstall (install ownership ledger)', () => {
  test('a file whose current hash matches the ledger is planned for removal', () => {
    const records: InstalledFileRecord[] = [{ path: '/home/u/skills/workflow/SKILL.md', sha256: HASH_A }];
    const plan = planUninstall(records, (path) => (path === records[0].path ? HASH_A : null));
    assert.deepEqual(plan.remove, ['/home/u/skills/workflow/SKILL.md']);
    assert.deepEqual(plan.keepModified, []);
    assert.deepEqual(plan.alreadyAbsent, []);
  });

  test('a file whose bytes differ from the ledger is kept as modified, with both hashes named', () => {
    const records: InstalledFileRecord[] = [{ path: '/home/u/skills/workflow/SKILL.md', sha256: HASH_A }];
    const plan = planUninstall(records, () => HASH_B);
    assert.deepEqual(plan.remove, []);
    assert.deepEqual(plan.keepModified, [
      { path: '/home/u/skills/workflow/SKILL.md', expectedSha256: HASH_A, actualSha256: HASH_B },
    ]);
    assert.deepEqual(plan.alreadyAbsent, []);
  });

  test('a ledgered file the reader cannot find is reported already-absent, never removed or kept', () => {
    const records: InstalledFileRecord[] = [{ path: '/home/u/plugins/gentle-mcp.ts', sha256: HASH_A }];
    const plan = planUninstall(records, () => null);
    assert.deepEqual(plan.remove, []);
    assert.deepEqual(plan.keepModified, []);
    assert.deepEqual(plan.alreadyAbsent, ['/home/u/plugins/gentle-mcp.ts']);
  });

  test('mixed records keep input order within each group and the reader is asked in input order', () => {
    const records: InstalledFileRecord[] = [
      { path: '/a', sha256: HASH_A },
      { path: '/b', sha256: HASH_B },
      { path: '/c', sha256: HASH_C },
      { path: '/d', sha256: HASH_A },
      { path: '/e', sha256: HASH_B },
    ];
    const actual = new Map<string, string | null>([
      ['/a', HASH_A], // match -> remove
      ['/b', HASH_C], // differ -> keep-modified
      ['/c', null], // absent
      ['/d', HASH_B], // differ -> keep-modified
      ['/e', HASH_B], // match -> remove
    ]);
    const asked: string[] = [];
    const plan = planUninstall(records, (path) => {
      asked.push(path);
      return actual.get(path) ?? null;
    });
    assert.deepEqual(asked, ['/a', '/b', '/c', '/d', '/e']);
    assert.deepEqual(plan.remove, ['/a', '/e']);
    assert.deepEqual(plan.keepModified, [
      { path: '/b', expectedSha256: HASH_B, actualSha256: HASH_C },
      { path: '/d', expectedSha256: HASH_A, actualSha256: HASH_B },
    ]);
    assert.deepEqual(plan.alreadyAbsent, ['/c']);
  });

  test('an empty ledger plans nothing and never asks the reader', () => {
    let calls = 0;
    const plan = planUninstall([], () => {
      calls += 1;
      return HASH_A;
    });
    assert.deepEqual(plan, { remove: [], keepModified: [], alreadyAbsent: [] });
    assert.equal(calls, 0);
  });

  test('planning never mutates the ledger records it was given', () => {
    const records: InstalledFileRecord[] = [{ path: '/a', sha256: HASH_A }];
    const before = JSON.stringify(records);
    planUninstall(records, () => HASH_B);
    assert.equal(JSON.stringify(records), before);
  });
});

describe('installedFiles in persisted setup state', () => {
  const RECORD = {
    configPath: '/home/u/.config/opencode/opencode.json',
    entrypoint: '/repo/dist/index.js',
    registeredAt: '2026-01-02T00:00:00.000Z',
    installedFiles: [
      { path: '/home/u/.config/opencode/plugins/gentle-mcp.ts', sha256: HASH_A },
      { path: '/home/u/.config/opencode/skills/workflow/SKILL.md', sha256: HASH_B },
    ],
  };

  test('withSetup records installedFiles, parse roundtrips them, and the stored copy is independent', () => {
    const state = withSetup(initialState('/work/p', '2026-01-01T00:00:00.000Z'), 'opencode', RECORD);
    RECORD.installedFiles[0].sha256 = HASH_C;
    assert.equal(state.setups.opencode?.installedFiles?.[0].sha256, HASH_A, 'mutating the caller record must not rewrite stored state');
    RECORD.installedFiles[0].sha256 = HASH_A;
    assert.deepEqual(parseProjectState(state), state);
    assert.deepEqual(parseProjectState(state).setups.opencode?.installedFiles, RECORD.installedFiles);
  });

  test('legacy setup state without installedFiles parses exactly as before (field absent)', () => {
    const { installedFiles: _dropped, ...legacy } = RECORD;
    const state = parseProjectState({
      ...initialState('/work/p', '2026-01-01T00:00:00.000Z'),
      setups: { opencode: legacy },
    });
    assert.equal(state.setups.opencode?.installedFiles, undefined);
    assert.equal('installedFiles' in (state.setups.opencode ?? {}), false);
  });

  test('malformed installedFiles reject loudly instead of being repaired', () => {
    const base = {
      ...initialState('/work/p', '2026-01-01T00:00:00.000Z'),
      setups: { opencode: RECORD },
    };
    for (const installedFiles of [
      'not-an-array',
      [{ path: '/a', sha256: 'A'.repeat(64) }], // uppercase digests are not the recorded shape
      [{ path: '/a', sha256: 'xyz' }],
      [{ path: '', sha256: HASH_A }],
      [{ sha256: HASH_A }],
      [{ path: '/a' }],
      [
        { path: '/a', sha256: HASH_A },
        { path: '/a', sha256: HASH_B }, // duplicate path proves nothing twice
      ],
    ]) {
      assert.throws(
        () => parseProjectState({ ...base, setups: { opencode: { ...RECORD, installedFiles } } }),
        /installedFiles|duplicate installed file path/,
        `installedFiles ${JSON.stringify(installedFiles)} must reject`,
      );
    }
  });
});
