import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { mergeInstalledFiles, planComponentUninstall, planUninstall, type InstalledFileRecord } from '../../src/domain/install-ledger.ts';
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

describe('mergeInstalledFiles (a partial setup keeps earlier ownership)', () => {
  test('entries whose files still exist survive and this run’s plans upsert their hash', () => {
    const existing: InstalledFileRecord[] = [
      { path: '/skills/workflow/SKILL.md', sha256: HASH_A },
      { path: '/skills/testing/SKILL.md', sha256: HASH_B },
    ];
    const current: InstalledFileRecord[] = [{ path: '/skills/testing/SKILL.md', sha256: HASH_C }];
    assert.deepEqual(mergeInstalledFiles(existing, current, () => true), [
      { path: '/skills/testing/SKILL.md', sha256: HASH_C },
      { path: '/skills/workflow/SKILL.md', sha256: HASH_A },
    ]);
  });

  test('an entry whose file is gone is dropped, never kept as phantom ownership', () => {
    const merged = mergeInstalledFiles(
      [
        { path: '/gone', sha256: HASH_A },
        { path: '/there', sha256: HASH_B },
      ],
      [],
      (path) => path === '/there',
    );
    assert.deepEqual(merged, [{ path: '/there', sha256: HASH_B }]);
  });

  test('the merged ledger is sorted by path whatever the input order', () => {
    const merged = mergeInstalledFiles(
      [{ path: '/b', sha256: HASH_B }],
      [
        { path: '/c', sha256: HASH_C },
        { path: '/a', sha256: HASH_A },
      ],
      () => true,
    );
    assert.deepEqual(merged.map((record) => record.path), ['/a', '/b', '/c']);
  });

  test('an empty existing ledger leaves this run’s plans untouched', () => {
    const current: InstalledFileRecord[] = [{ path: '/a', sha256: HASH_A }];
    assert.deepEqual(mergeInstalledFiles([], current, () => true), current);
  });
});

describe('planComponentUninstall (component-aware removal)', () => {
  const owners = (map: Record<string, string[]>) => (path: string) => map[path] ?? [];

  test('only files owned by the named components are hashed and planned', () => {
    const records: InstalledFileRecord[] = [
      { path: '/sk/workflow/SKILL.md', sha256: HASH_A },
      { path: '/sk/testing/SKILL.md', sha256: HASH_B },
      { path: '/plugins/gentle-mcp.ts', sha256: HASH_C },
    ];
    const plan = planComponentUninstall(
      records,
      owners({
        '/sk/workflow/SKILL.md': ['skill/workflow'],
        '/sk/testing/SKILL.md': ['skill/testing'],
      }),
      new Set(['skill/workflow']),
      () => HASH_A,
    );
    assert.deepEqual(plan.plan.remove, ['/sk/workflow/SKILL.md']);
    assert.deepEqual(plan.plan.keepModified, []);
    assert.deepEqual(plan.plan.alreadyAbsent, []);
    assert.deepEqual(plan.shared, []);
    assert.deepEqual(plan.remaining, [
      { path: '/sk/testing/SKILL.md', sha256: HASH_B },
      { path: '/plugins/gentle-mcp.ts', sha256: HASH_C },
    ]);
  });

  test('a file shared with a component that stays installed survives, unhashed', () => {
    const records: InstalledFileRecord[] = [{ path: '/shared', sha256: HASH_A }];
    let hashed = 0;
    const plan = planComponentUninstall(
      records,
      owners({ '/shared': ['skill/a', 'skill/b'] }),
      new Set(['skill/a']),
      () => {
        hashed += 1;
        return HASH_A;
      },
    );
    assert.deepEqual(plan.shared, ['/shared']);
    assert.deepEqual(plan.plan.remove, []);
    assert.deepEqual(plan.remaining, records);
    assert.equal(hashed, 0, 'a shared file is never hashed: it is not a removal candidate');
  });

  test('a user-modified file of a removed component is kept-modified and stays in the ledger', () => {
    const records: InstalledFileRecord[] = [{ path: '/a', sha256: HASH_A }];
    const plan = planComponentUninstall(records, owners({ '/a': ['skill/a'] }), new Set(['skill/a']), () => HASH_B);
    assert.deepEqual(plan.plan.keepModified, [{ path: '/a', expectedSha256: HASH_A, actualSha256: HASH_B }]);
    assert.deepEqual(plan.plan.remove, []);
    assert.deepEqual(plan.remaining, records);
  });

  test('an already-absent file is reported and dropped from the remaining ledger', () => {
    const records: InstalledFileRecord[] = [{ path: '/a', sha256: HASH_A }];
    const plan = planComponentUninstall(records, owners({ '/a': ['skill/a'] }), new Set(['skill/a']), () => null);
    assert.deepEqual(plan.plan.alreadyAbsent, ['/a']);
    assert.deepEqual(plan.remaining, []);
  });

  test('files owned by nobody stay in the ledger: the plugin is not a component', () => {
    const records: InstalledFileRecord[] = [{ path: '/plugins/gentle-mcp.ts', sha256: HASH_A }];
    const plan = planComponentUninstall(records, owners({}), new Set(['skill/a']), () => HASH_A);
    assert.deepEqual(plan.plan.remove, []);
    assert.deepEqual(plan.remaining, records);
  });
});

describe('managed-block records in persisted setup state', () => {
  const BLOCK_RECORD = {
    configPath: '/home/u/.config/opencode/opencode.json',
    entrypoint: '/repo/dist/index.js',
    registeredAt: '2026-01-02T00:00:00.000Z',
    installedFiles: [
      { path: '/home/u/.claude/CLAUDE.md', sha256: HASH_A, kind: 'managed-block', blockIds: ['persona/neutral'] },
    ],
  };

  test('kind and block ids roundtrip through withSetup and parseProjectState', () => {
    const state = withSetup(initialState('/work/p', '2026-01-01T00:00:00.000Z'), 'claude', BLOCK_RECORD);
    assert.deepEqual(state.setups.claude?.installedFiles?.[0], BLOCK_RECORD.installedFiles[0]);
    assert.deepEqual(parseProjectState(state).setups.claude?.installedFiles, BLOCK_RECORD.installedFiles);
  });

  test('a managed-block record without block ids is refused', () => {
    const base = { ...initialState('/work/p', '2026-01-01T00:00:00.000Z'), setups: { claude: BLOCK_RECORD } };
    for (const installedFiles of [
      [{ path: '/home/u/.claude/CLAUDE.md', sha256: HASH_A, kind: 'managed-block' }],
      [{ path: '/home/u/.claude/CLAUDE.md', sha256: HASH_A, kind: 'managed-block', blockIds: [] }],
      [{ path: '/home/u/.claude/CLAUDE.md', sha256: HASH_A, kind: 'managed-block', blockIds: ['b', 'a'] }],
      [{ path: '/home/u/.claude/CLAUDE.md', sha256: HASH_A, kind: 'managed-block', blockIds: ['a', 'a'] }],
      [{ path: '/home/u/.claude/CLAUDE.md', sha256: HASH_A, blockIds: ['persona/neutral'] }],
      [{ path: '/home/u/.claude/CLAUDE.md', sha256: HASH_A, kind: 'whole-file' }],
    ]) {
      assert.throws(
        () => parseProjectState({ ...base, setups: { claude: { ...BLOCK_RECORD, installedFiles } } }),
        /blockIds|kind|installedFiles/,
        `installedFiles ${JSON.stringify(installedFiles)} must reject`,
      );
    }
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
