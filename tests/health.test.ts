import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { getHealth } from '../src/domain/health.ts';

describe('health rule', () => {
  test('health reports ok so a host can tell gentle-mcp is alive', () => {
    assert.deepEqual(getHealth(), { status: 'ok', service: 'gentle-mcp' });
  });

  test('health is deterministic and returns a fresh object on every call', () => {
    const first = getHealth();
    (first as { status: string }).status = 'mutated';
    assert.deepEqual(getHealth(), { status: 'ok', service: 'gentle-mcp' });
  });
});
