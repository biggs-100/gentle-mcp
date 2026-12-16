import assert from 'node:assert/strict';
import { dirname, join, sep } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  matchesDetection,
  validateHostManifests,
  type HostManifest,
} from '../../src/domain/host-manifest.ts';
import { claudeAdapter, claudeManifest, createClaudeAdapter } from '../../dist/adapters/hosts/claude.js';
import { opencodeAdapter, opencodeManifest, createOpencodeAdapter } from '../../dist/adapters/hosts/opencode.js';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

const HOME = '/home/tester';
const probe = (existing: string[], binary: string | null = null) => ({
  homeDir: () => HOME,
  exists: (path: string) => existing.includes(path),
  resolveBinary: () => binary,
});

const fixture = (overrides: Partial<HostManifest> = {}): HostManifest => ({
  id: 'claude',
  displayName: 'Claude Code',
  capabilities: {
    mcpConfigSection: 'mcpServers',
    stdioEntryStyle: 'split-command',
    remoteEntryStyle: 'http',
    pluginDelivery: 'none',
    skillDelivery: 'none',
    engramPluginSetupAgent: 'claude-code',
  },
  detection: [{ kind: 'config-file', relativePath: '.claude.json' }],
  ...overrides,
});

describe('host manifest validation', () => {
  test('the shipped claude and opencode manifests validate with unique persisted ids', () => {
    const manifests = [claudeAdapter.manifest, opencodeAdapter.manifest];
    validateHostManifests(manifests);
    assert.deepEqual(manifests.map((m) => m.id), ['claude', 'opencode']);
    assert.ok(manifests.every((m) => m.displayName.trim().length > 0));
  });

  test('duplicate ids are rejected', () => {
    assert.throws(() => validateHostManifests([fixture(), fixture()]), /duplicate/i);
  });

  test('a missing display name is rejected', () => {
    assert.throws(() => validateHostManifests([fixture({ displayName: ' ' })]), /displayName/);
  });

  test('empty detection descriptors are rejected', () => {
    assert.throws(() => validateHostManifests([fixture({ detection: [] })]), /detection/);
  });

  test('an unknown capability tag is rejected', () => {
    const bad = fixture({
      capabilities: { ...fixture().capabilities, mcpConfigSection: 'bogus' as never },
    });
    assert.throws(() => validateHostManifests([bad]), /mcpConfigSection/);
  });

  test('absolute or escaping descriptor paths are rejected', () => {
    assert.throws(
      () => validateHostManifests([fixture({ detection: [{ kind: 'directory', relativePath: '/etc/claude' }] })]),
      /relativePath/,
    );
    assert.throws(
      () => validateHostManifests([fixture({ detection: [{ kind: 'directory', relativePath: '../claude' }] })]),
      /relativePath/,
    );
  });
});

describe('shipped manifest capabilities and descriptors', () => {
  test('claude declares mcpServers split-command entries and no plugin/skill delivery', () => {
    const { capabilities } = claudeAdapter.manifest;
    assert.equal(capabilities.mcpConfigSection, 'mcpServers');
    assert.equal(capabilities.stdioEntryStyle, 'split-command');
    assert.equal(capabilities.remoteEntryStyle, 'http');
    assert.equal(capabilities.pluginDelivery, 'none');
    assert.equal(capabilities.skillDelivery, 'none');
    assert.equal(capabilities.engramPluginSetupAgent, 'claude-code');
  });

  test('opencode declares mcp local-array entries plus wholesale plugin and skill delivery', () => {
    const { capabilities } = opencodeAdapter.manifest;
    assert.equal(capabilities.mcpConfigSection, 'mcp');
    assert.equal(capabilities.stdioEntryStyle, 'local-array');
    assert.equal(capabilities.remoteEntryStyle, 'remote');
    assert.equal(capabilities.pluginDelivery, 'wholesale-file');
    assert.equal(capabilities.skillDelivery, 'wholesale-copy');
    assert.equal(capabilities.engramPluginSetupAgent, 'opencode');
  });

  test('descriptor shapes name each host real config signal', () => {
    const norm = (p: string) => p.replaceAll('\\', '/');
    assert.deepEqual(
      claudeAdapter.manifest.detection.map((d) => `${d.kind}:${d.kind === 'binary' ? d.name : d.relativePath}`),
      ['config-file:.claude.json', 'directory:.claude'],
    );
    assert.deepEqual(
      opencodeAdapter.manifest.detection.map((d) => `${d.kind}:${d.kind === 'binary' ? d.name : d.relativePath}`),
      ['config-file:.config/opencode/opencode.json', 'directory:.config/opencode'],
    );
    assert.ok(norm(join(HOME, '.config/opencode')).endsWith('.config/opencode'));
  });
});

describe('detection matching', () => {
  test('an opencode config directory alone detects opencode and not claude', () => {
    const p = probe([join(HOME, '.config', 'opencode')]);
    assert.equal(matchesDetection(opencodeAdapter.manifest, p), true);
    assert.equal(matchesDetection(claudeAdapter.manifest, p), false);
  });

  test('an empty home detects nothing', () => {
    const p = probe([]);
    assert.equal(matchesDetection(opencodeAdapter.manifest, p), false);
    assert.equal(matchesDetection(claudeAdapter.manifest, p), false);
  });

  test('a binary descriptor matches only when the probe resolves the binary', () => {
    const manifest = fixture({ detection: [{ kind: 'binary', name: 'claude' }] });
    assert.equal(matchesDetection(manifest, probe([], '/usr/bin/claude')), true);
    assert.equal(matchesDetection(manifest, probe([])), false);
  });
});

describe('adapters execute from their manifest', () => {
  test('flipped host stdioEntryStyle changes claude entry shapes from the manifest tags', () => {
    const flipped: HostManifest = {
      ...claudeManifest,
      capabilities: { ...claudeManifest.capabilities, stdioEntryStyle: 'local-array', remoteEntryStyle: 'remote' },
    };
    const adapter = createClaudeAdapter(flipped);
    assert.deepEqual(adapter.stdioEntry(['node', '/entry.js']), {
      type: 'local',
      command: ['node', '/entry.js'],
      enabled: true,
    });
    assert.deepEqual(adapter.remoteEntry('https://example.com/mcp'), {
      type: 'remote',
      url: 'https://example.com/mcp',
      enabled: true,
    });
    const merged = adapter.mergeOwnEntry({}, '/entry.js');
    assert.deepEqual((merged.config.mcpServers as any)['gentle-mcp'], {
      type: 'local',
      command: ['node', '/entry.js'],
      enabled: true,
    });
    // Shipped manifest bytes stay byte-identical to today.
    assert.deepEqual(claudeAdapter.stdioEntry(['node', '/entry.js']), {
      type: 'stdio',
      command: 'node',
      args: ['/entry.js'],
    });
    assert.deepEqual(claudeAdapter.remoteEntry('https://example.com/mcp'), {
      type: 'http',
      url: 'https://example.com/mcp',
    });
  });

  test('flipped host stdioEntryStyle changes opencode entry shapes from the manifest tags', () => {
    const flipped: HostManifest = {
      ...opencodeManifest,
      capabilities: { ...opencodeManifest.capabilities, stdioEntryStyle: 'split-command', remoteEntryStyle: 'http' },
    };
    const adapter = createOpencodeAdapter(flipped);
    assert.deepEqual(adapter.stdioEntry(['node', '/entry.js']), {
      type: 'stdio',
      command: 'node',
      args: ['/entry.js'],
    });
    assert.deepEqual(adapter.remoteEntry('https://example.com/mcp'), {
      type: 'http',
      url: 'https://example.com/mcp',
    });
    const merged = adapter.mergeOwnEntry({}, '/entry.js');
    assert.deepEqual((merged.config.mcp as any)['gentle-mcp'], {
      type: 'stdio',
      command: 'node',
      args: ['/entry.js'],
    });
    assert.deepEqual(opencodeAdapter.stdioEntry(['node', '/entry.js']), {
      type: 'local',
      command: ['node', '/entry.js'],
      enabled: true,
    });
    assert.deepEqual(opencodeAdapter.remoteEntry('https://example.com/mcp'), {
      type: 'remote',
      url: 'https://example.com/mcp',
      enabled: true,
    });
  });

  test('an unreachable host entry style tag throws naming the tag', () => {
    const badStdio = createClaudeAdapter({
      ...claudeManifest,
      capabilities: { ...claudeManifest.capabilities, stdioEntryStyle: 'bogus-style' as never },
    });
    assert.throws(() => badStdio.stdioEntry(['node', '/entry.js']), /bogus-style/);
    const badRemote = createOpencodeAdapter({
      ...opencodeManifest,
      capabilities: { ...opencodeManifest.capabilities, remoteEntryStyle: 'bogus-remote' as never },
    });
    assert.throws(() => badRemote.remoteEntry('https://example.com/mcp'), /bogus-remote/);
  });

  test('host delivery tag none removes that class from opencode owned-file enumeration', () => {
    const layout = opencodeAdapter.resolveLayout({ homeDir: HOME });
    const shipped = opencodeAdapter.ownedFilePaths(layout, REPO_ROOT);
    assert.ok(shipped.some((path) => path.endsWith('gentle-mcp.ts')), 'shipped enumeration includes the plugin file');
    assert.ok(shipped.some((path) => path.includes(`${sep}skills${sep}`)), 'shipped enumeration includes skill files');

    const noPlugin = createOpencodeAdapter({
      ...opencodeManifest,
      capabilities: { ...opencodeManifest.capabilities, pluginDelivery: 'none' },
    });
    const noPluginPaths = noPlugin.ownedFilePaths(layout, REPO_ROOT);
    assert.ok(!noPluginPaths.some((path) => path.endsWith('gentle-mcp.ts')), 'pluginDelivery none removes the plugin file');
    assert.ok(noPluginPaths.some((path) => path.includes(`${sep}skills${sep}`)), 'pluginDelivery none keeps skill files');
    assert.ok(noPluginPaths.length < shipped.length);
    const noPluginPlans = noPlugin.planOwnedFiles(layout, '/entry.js', REPO_ROOT);
    assert.ok(!noPluginPlans.some((plan) => plan.kind === 'plugin'), 'pluginDelivery none plans no plugin file');
    assert.ok(noPluginPlans.some((plan) => plan.kind === 'skill'), 'pluginDelivery none still plans skill files');

    const noSkills = createOpencodeAdapter({
      ...opencodeManifest,
      capabilities: { ...opencodeManifest.capabilities, skillDelivery: 'none' },
    });
    const noSkillPaths = noSkills.ownedFilePaths(layout, REPO_ROOT);
    assert.ok(!noSkillPaths.some((path) => path.includes(`${sep}skills${sep}`)), 'skillDelivery none removes skill files');
    assert.ok(noSkillPaths.some((path) => path.endsWith('gentle-mcp.ts')), 'skillDelivery none keeps the plugin file');
    const noSkillPlans = noSkills.planOwnedFiles(layout, '/entry.js', REPO_ROOT);
    assert.deepEqual(noSkillPlans.map((plan) => plan.kind), ['plugin'], 'skillDelivery none plans only the plugin file');

    const noDelivery = createOpencodeAdapter({
      ...opencodeManifest,
      capabilities: { ...opencodeManifest.capabilities, pluginDelivery: 'none', skillDelivery: 'none' },
    });
    const missingRoot = join(REPO_ROOT, 'does-not-exist');
    assert.deepEqual(noDelivery.ownedFilePaths(layout, missingRoot), []);
    assert.deepEqual(noDelivery.planOwnedFiles(layout, '/entry.js', missingRoot), []);
  });
});
