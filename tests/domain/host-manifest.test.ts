import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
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
import { piAdapter, piManifest, createPiAdapter } from '../../dist/adapters/hosts/pi.js';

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
  test('the shipped claude, opencode and pi manifests validate with unique persisted ids', () => {
    const manifests = [claudeAdapter.manifest, opencodeAdapter.manifest, piAdapter.manifest];
    validateHostManifests(manifests);
    assert.deepEqual(manifests.map((m) => m.id), ['claude', 'opencode', 'pi']);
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

  test('instructionBlock must be a boolean when present', () => {
    const bad = fixture({
      capabilities: { ...fixture().capabilities, instructionBlock: 'yes' as never },
    });
    assert.throws(() => validateHostManifests([bad]), /instructionBlock/);
  });

  test('instructionBlock true is accepted', () => {
    const good = fixture({
      capabilities: { ...fixture().capabilities, instructionBlock: true },
    });
    validateHostManifests([good]);
  });

  test('the new url remote tag validates while a bogus pi remote tag is rejected', () => {
    // ADR 0048: pi remote entries are bare {url}; the 'url' tag must validate.
    validateHostManifests([piManifest]);
    const badRemote = {
      ...piManifest,
      capabilities: { ...piManifest.capabilities, remoteEntryStyle: 'bogus-remote' as never },
    };
    assert.throws(() => validateHostManifests([badRemote]), /remoteEntryStyle/);
    const escaping = { ...piManifest, detection: [{ kind: 'config-file', relativePath: '../pi/mcp.json' } as const] };
    assert.throws(() => validateHostManifests([escaping]), /relativePath/);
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
    assert.equal(capabilities.subagentDir, true);
    assert.equal(capabilities.commandDir, true);
    assert.equal(capabilities.engramPluginSetupAgent, 'claude-code');
  });

  test('opencode declares mcp local-array entries plus wholesale plugin and skill delivery', () => {
    const { capabilities } = opencodeAdapter.manifest;
    assert.equal(capabilities.mcpConfigSection, 'mcp');
    assert.equal(capabilities.stdioEntryStyle, 'local-array');
    assert.equal(capabilities.remoteEntryStyle, 'remote');
    assert.equal(capabilities.pluginDelivery, 'wholesale-file');
    assert.equal(capabilities.skillDelivery, 'wholesale-copy');
    assert.equal(capabilities.subagentDir, true);
    assert.equal(capabilities.commandDir, true);
    assert.equal(capabilities.engramPluginSetupAgent, 'opencode');
  });

  test('pi declares mcpServers split-command entries, bare url remotes, wholesale skills and no plugin file', () => {
    const { capabilities } = piAdapter.manifest;
    assert.equal(capabilities.mcpConfigSection, 'mcpServers');
    assert.equal(capabilities.stdioEntryStyle, 'split-command');
    assert.equal(capabilities.remoteEntryStyle, 'url');
    assert.equal(capabilities.pluginDelivery, 'none');
    assert.equal(capabilities.skillDelivery, 'wholesale-copy');
    assert.equal(capabilities.subagentDir, undefined, 'pi exposes no subagent directory');
    assert.equal(capabilities.commandDir, undefined, 'pi exposes no command directory');
    assert.equal(capabilities.engramPluginSetupAgent, 'pi');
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
    assert.deepEqual(
      piAdapter.manifest.detection.map((d) => `${d.kind}:${d.kind === 'binary' ? d.name : d.relativePath}`),
      ['config-file:.pi/agent/mcp.json', 'directory:.pi/agent'],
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

  test('a pi agent directory alone detects pi and not the other hosts', () => {
    const p = probe([join(HOME, '.pi', 'agent')]);
    assert.equal(matchesDetection(piAdapter.manifest, p), true);
    assert.equal(matchesDetection(claudeAdapter.manifest, p), false);
    assert.equal(matchesDetection(opencodeAdapter.manifest, p), false);
    const withConfig = probe([join(HOME, '.pi', 'agent', 'mcp.json')]);
    assert.equal(matchesDetection(piAdapter.manifest, withConfig), true);
  });

  test('an empty home detects nothing', () => {
    const p = probe([]);
    assert.equal(matchesDetection(opencodeAdapter.manifest, p), false);
    assert.equal(matchesDetection(claudeAdapter.manifest, p), false);
    assert.equal(matchesDetection(piAdapter.manifest, p), false);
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

  test('pi shipped stdio entries are bare split-command and remote entries are bare url (ADR 0048)', () => {
    assert.deepEqual(piAdapter.stdioEntry(['node', '/entry.js']), { command: 'node', args: ['/entry.js'] });
    assert.deepEqual(piAdapter.remoteEntry('https://example.com/mcp'), { url: 'https://example.com/mcp' });
    const merged = piAdapter.mergeOwnEntry({}, '/entry.js');
    assert.deepEqual((merged.config.mcpServers as any)['gentle-mcp'], { command: 'node', args: ['/entry.js'] });
  });

  test('flipped pi tags change pi entry shapes from the manifest tags', () => {
    const flipped: HostManifest = {
      ...piManifest,
      capabilities: { ...piManifest.capabilities, stdioEntryStyle: 'local-array', remoteEntryStyle: 'http' },
    };
    const adapter = createPiAdapter(flipped);
    assert.deepEqual(adapter.stdioEntry(['node', '/entry.js']), {
      type: 'local',
      command: ['node', '/entry.js'],
      enabled: true,
    });
    assert.deepEqual(adapter.remoteEntry('https://example.com/mcp'), { type: 'http', url: 'https://example.com/mcp' });
  });

  test('pi skillDelivery none removes skills from pi owned-file enumeration', () => {
    const layout = piAdapter.resolveLayout({ homeDir: HOME });
    const shipped = piAdapter.ownedFilePaths(layout, REPO_ROOT);
    assert.ok(shipped.length > 0, 'shipped pi enumeration includes skill files');
    assert.ok(shipped.every((path) => path.includes(`${join('agent', 'skills')}`) || path.split(/[\\/]/).includes('skills')), 'pi owned files live under the pi skills root');
    assert.ok(!shipped.some((path) => path.endsWith('gentle-mcp.ts')), 'pi delivers no plugin file');
    const noSkills = createPiAdapter({
      ...piManifest,
      capabilities: { ...piManifest.capabilities, skillDelivery: 'none' },
    });
    assert.deepEqual(noSkills.ownedFilePaths(layout, REPO_ROOT), []);
    assert.deepEqual(noSkills.planOwnedFiles(layout, '/entry.js', REPO_ROOT), []);
  });

  test('claude and opencode enumerate the shipped subagents/commands into their host dirs; pi delivers none', () => {
    const shipped = (tree: string): string[] =>
      readdirSync(join(REPO_ROOT, tree), { withFileTypes: true })
        .filter((entry) => entry.isFile() && !entry.name.startsWith('.') && entry.name.endsWith('.md'))
        .map((entry) => entry.name.slice(0, -'.md'.length))
        .sort();
    const expected = (kind: 'subagent' | 'command') => shipped(`${kind}s`).map((name) => `${kind}/${name}`);

    const claudeLayout = claudeAdapter.resolveLayout({ homeDir: HOME, env: {} });
    assert.ok(claudeLayout.subagentsDir?.endsWith(join('.claude', 'agents')));
    assert.ok(claudeLayout.commandsDir?.endsWith(join('.claude', 'commands')));
    const claudePlans = claudeAdapter.planOwnedFiles(claudeLayout, '/entry.js', REPO_ROOT);
    assert.deepEqual(claudePlans.filter((plan) => plan.kind === 'subagent').map((plan) => plan.component).sort(), expected('subagent'));
    assert.deepEqual(claudePlans.filter((plan) => plan.kind === 'command').map((plan) => plan.component).sort(), expected('command'));
    assert.ok(claudePlans.every((plan) => plan.path.endsWith('.md')), 'claude delivers only Markdown components');

    const opencodeLayout = opencodeAdapter.resolveLayout({ homeDir: HOME, env: {} });
    const opencodePlans = opencodeAdapter.planOwnedFiles(opencodeLayout, '/entry.js', REPO_ROOT);
    assert.deepEqual(opencodePlans.filter((plan) => plan.kind === 'subagent').map((plan) => plan.component).sort(), expected('subagent'));
    assert.deepEqual(opencodePlans.filter((plan) => plan.kind === 'command').map((plan) => plan.component).sort(), expected('command'));
    assert.ok(opencodePlans.filter((plan) => plan.kind === 'skill').every((plan) => plan.component?.startsWith('skill/')));

    const piLayout = piAdapter.resolveLayout({ homeDir: HOME, env: {} });
    assert.equal(piLayout.subagentsDir, undefined);
    assert.equal(piLayout.commandsDir, undefined);
    assert.ok(
      !piAdapter.ownedFilePaths(piLayout, REPO_ROOT).some((path) => path.endsWith('.md') && !path.includes(`${sep}skills${sep}`)),
      'pi delivers no subagent or command file',
    );
  });

  test('flipped claude delivery tags remove that Markdown kind from the enumeration', () => {
    const noSubagents = createClaudeAdapter({
      ...claudeManifest,
      capabilities: { ...claudeManifest.capabilities, subagentDir: false },
    });
    const layout = noSubagents.resolveLayout({ homeDir: HOME, env: {} });
    assert.equal(layout.subagentsDir, undefined);
    const plans = noSubagents.planOwnedFiles(layout, '/entry.js', REPO_ROOT);
    assert.deepEqual(plans.map((plan) => plan.kind), ['command'], 'subagentDir false leaves only commands');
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
    const badPiRemote = createPiAdapter({
      ...piManifest,
      capabilities: { ...piManifest.capabilities, remoteEntryStyle: 'bogus-remote' as never },
    });
    assert.throws(() => badPiRemote.remoteEntry('https://example.com/mcp'), /bogus-remote/);
    const badPiStdio = createPiAdapter({
      ...piManifest,
      capabilities: { ...piManifest.capabilities, stdioEntryStyle: 'bogus-style' as never },
    });
    assert.throws(() => badPiStdio.stdioEntry(['node', '/entry.js']), /bogus-style/);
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
    assert.deepEqual(
      noSkillPlans.map((plan) => plan.kind),
      ['plugin', 'subagent', 'command'],
      'skillDelivery none plans the plugin and the Markdown component kinds',
    );

    const noDelivery = createOpencodeAdapter({
      ...opencodeManifest,
      capabilities: { ...opencodeManifest.capabilities, pluginDelivery: 'none', skillDelivery: 'none' },
    });
    const missingRoot = join(REPO_ROOT, 'does-not-exist');
    assert.deepEqual(noDelivery.ownedFilePaths(layout, missingRoot), []);
    assert.deepEqual(noDelivery.planOwnedFiles(layout, '/entry.js', missingRoot), []);
  });
});
