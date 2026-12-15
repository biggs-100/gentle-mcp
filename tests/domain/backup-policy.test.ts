import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  BACKUP_RETENTION_DEFAULT,
  planRetention,
  sortBackupsNewestFirst,
  type BackupRecord,
} from '../../src/domain/backup-policy.ts';

function backup(id: string, createdAt: string, pinned = false): BackupRecord {
  return {
    id,
    createdAt,
    pinned,
    host: 'claude',
    files: [{ path: '/home/u/.claude.json', backupPath: 'files/0', sha256: 'a'.repeat(64), existedBefore: true }],
  };
}

describe('planRetention (managed setup backups)', () => {
  test('keeping N prunes every older unpinned backup beyond the newest N', () => {
    const backups = [
      backup('b-1', '2026-01-01T00:00:00.000Z'),
      backup('b-2', '2026-01-02T00:00:00.000Z'),
      backup('b-3', '2026-01-03T00:00:00.000Z'),
      backup('b-4', '2026-01-04T00:00:00.000Z'),
    ];
    assert.deepEqual(planRetention(backups, 2), { pruneIds: ['b-1', 'b-2'] });
  });

  test('pinned backups always survive, even when older than the keep window', () => {
    const backups = [
      backup('b-1', '2026-01-01T00:00:00.000Z', true),
      backup('b-2', '2026-01-02T00:00:00.000Z'),
      backup('b-3', '2026-01-03T00:00:00.000Z'),
      backup('b-4', '2026-01-04T00:00:00.000Z'),
    ];
    assert.deepEqual(planRetention(backups, 2), { pruneIds: ['b-2'] });
  });

  test('the newest backup overall always survives, even with keep 0', () => {
    const backups = [
      backup('b-1', '2026-01-01T00:00:00.000Z'),
      backup('b-2', '2026-01-02T00:00:00.000Z'),
      backup('b-3', '2026-01-03T00:00:00.000Z', true),
    ];
    // keep 0 unpinned slots, but b-3 is pinned AND newest; b-2 is not newest overall
    // among unpinned? b-3 newest overall is pinned, so unpinned newest b-2 is pruned.
    assert.deepEqual(planRetention(backups, 0), { pruneIds: ['b-1', 'b-2'] });

    const unpinnedNewestPinned = [
      backup('b-1', '2026-01-01T00:00:00.000Z', true),
      backup('b-2', '2026-01-02T00:00:00.000Z'),
    ];
    // Newest overall (b-2, unpinned) survives the keep-0 rule; pinned b-1 also survives.
    assert.deepEqual(planRetention(unpinnedNewestPinned, 0), { pruneIds: [] });
  });

  test('retention: the just-created backup id is prune-exempt even when it sorts oldest (clock skew)', () => {
    const backups = [
      backup('b-just-created', '2026-01-01T00:00:00.000Z'),
      backup('b-2', '2026-01-02T00:00:00.000Z'),
      backup('b-3', '2026-01-03T00:00:00.000Z'),
    ];
    // keep 1 keeps b-3 by slot; the protected just-created backup survives
    // even though it sorts oldest, so only b-2 is pruned.
    assert.deepEqual(planRetention(backups, 1, 'b-just-created'), { pruneIds: ['b-2'] });
    // keep 0: the newest overall (b-3) and the protected backup survive.
    assert.deepEqual(planRetention(backups, 0, 'b-just-created'), { pruneIds: ['b-2'] });
    // Without the exemption the same manifest prunes the oldest as usual.
    assert.deepEqual(planRetention(backups, 1), { pruneIds: ['b-just-created', 'b-2'] });
  });

  test('an empty backup list prunes nothing', () => {
    assert.deepEqual(planRetention([], 3), { pruneIds: [] });
    assert.deepEqual(planRetention([], BACKUP_RETENTION_DEFAULT), { pruneIds: [] });
  });

  test('equal timestamps break ties by id deterministically, newest id first', () => {
    const at = '2026-01-01T00:00:00.000Z';
    const backups = [backup('b-2', at), backup('b-10', at), backup('b-1', at)];
    assert.deepEqual(
      sortBackupsNewestFirst(backups).map((b) => b.id),
      ['b-2', 'b-10', 'b-1'],
      'id tiebreak is lexical descending, independent of input order',
    );
    assert.deepEqual(
      sortBackupsNewestFirst([...backups].reverse()).map((b) => b.id),
      ['b-2', 'b-10', 'b-1'],
    );
    // keep 1 of three same-timestamp backups: lexical-newest id survives.
    assert.deepEqual(planRetention(backups, 1), { pruneIds: ['b-1', 'b-10'] });
  });

  test('planning is pure: input order and records are never mutated', () => {
    const backups = [
      backup('b-2', '2026-01-02T00:00:00.000Z'),
      backup('b-1', '2026-01-01T00:00:00.000Z', true),
      backup('b-3', '2026-01-03T00:00:00.000Z'),
    ];
    const before = JSON.stringify(backups);
    planRetention(backups, 1);
    sortBackupsNewestFirst(backups);
    assert.equal(JSON.stringify(backups), before);
  });

  test('the default retention is a positive bounded count', () => {
    assert.ok(Number.isInteger(BACKUP_RETENTION_DEFAULT) && BACKUP_RETENTION_DEFAULT >= 1);
  });
});
