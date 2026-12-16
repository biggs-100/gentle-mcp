import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { claudeAdapter } from '../../dist/adapters/hosts/claude.js';
import { opencodeAdapter } from '../../dist/adapters/hosts/opencode.js';

// Host-shaped wrappers moved to the per-host adapters (feature 0061); the
// bodies below are unchanged, only the import source moved.
const mergeClaudeConfig = (config: Parameters<typeof claudeAdapter.mergeOwnEntry>[0], entrypoint: string) =>
  claudeAdapter.mergeOwnEntry(config, entrypoint);
const mergeOpenCodeConfig = (config: Parameters<typeof opencodeAdapter.mergeOwnEntry>[0], entrypoint: string) =>
  opencodeAdapter.mergeOwnEntry(config, entrypoint);
const removeClaudeEntry = (config: Parameters<typeof claudeAdapter.removeOwnEntry>[0]) =>
  claudeAdapter.removeOwnEntry(config);
const removeOpenCodeEntry = (config: Parameters<typeof opencodeAdapter.removeOwnEntry>[0]) =>
  opencodeAdapter.removeOwnEntry(config);

const ENTRYPOINT = '/repo/dist/index.js';
const snapshot = (value: unknown) => JSON.stringify(value);

describe('Claude config merge plan', () => {
  test('merge preserves unrelated keys and other servers, and never mutates the input', () => {
    const input = { theme: 'dark', mcpServers: { other: { command: 'other', args: [] } } };
    const before = snapshot(input);
    const { config, changed } = mergeClaudeConfig(input, ENTRYPOINT);
    assert.equal(changed, true);
    assert.equal(snapshot(input), before);
    assert.equal(config.theme, 'dark');
    assert.deepEqual((config.mcpServers as any).other, { command: 'other', args: [] });
    assert.deepEqual((config.mcpServers as any)['gentle-mcp'], {
      type: 'stdio',
      command: 'node',
      args: [ENTRYPOINT],
    });
  });

  test('merge is idempotent: merging the merged config reports changed=false', () => {
    const once = mergeClaudeConfig({}, ENTRYPOINT);
    const twice = mergeClaudeConfig(once.config, ENTRYPOINT);
    assert.equal(twice.changed, false);
    assert.deepEqual(twice.config, once.config);
  });

  test('remove deletes only the gentle-mcp key and reports unchanged when absent', () => {
    const merged = mergeClaudeConfig({ mcpServers: { other: { command: 'x' } } }, ENTRYPOINT).config;
    const removed = removeClaudeEntry(merged);
    assert.equal(removed.changed, true);
    assert.deepEqual((removed.config.mcpServers as any).other, { command: 'x' });
    assert.equal((removed.config.mcpServers as any)['gentle-mcp'], undefined);
    assert.equal(removeClaudeEntry(removed.config).changed, false);
  });
});

describe('OpenCode config merge plan', () => {
  test('merge preserves unrelated keys and other servers, and never mutates the input', () => {
    const input = { theme: 'dark', mcp: { other: { type: 'local', command: ['other'], enabled: true } } };
    const before = snapshot(input);
    const { config, changed } = mergeOpenCodeConfig(input, ENTRYPOINT);
    assert.equal(changed, true);
    assert.equal(snapshot(input), before);
    assert.equal(config.theme, 'dark');
    assert.deepEqual((config.mcp as any).other, { type: 'local', command: ['other'], enabled: true });
    assert.deepEqual((config.mcp as any)['gentle-mcp'], {
      type: 'local',
      command: ['node', ENTRYPOINT],
      enabled: true,
    });
  });

  test('merge is idempotent: merging the merged config reports changed=false', () => {
    const once = mergeOpenCodeConfig({}, ENTRYPOINT);
    const twice = mergeOpenCodeConfig(once.config, ENTRYPOINT);
    assert.equal(twice.changed, false);
    assert.deepEqual(twice.config, once.config);
  });

  test('remove deletes only the gentle-mcp key and reports unchanged when absent', () => {
    const merged = mergeOpenCodeConfig({ mcp: { other: { type: 'local', command: ['x'] } } }, ENTRYPOINT).config;
    const removed = removeOpenCodeEntry(merged);
    assert.equal(removed.changed, true);
    assert.deepEqual((removed.config.mcp as any).other, { type: 'local', command: ['x'] });
    assert.equal((removed.config.mcp as any)['gentle-mcp'], undefined);
    assert.equal(removeOpenCodeEntry(removed.config).changed, false);
  });
});
