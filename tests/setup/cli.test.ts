import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { JsonStateStore } from '../../dist/adapters/json-state-store.js';
import { setupHost, verifyEntrypoint } from '../../dist/server/setup.js';
import { initialState, withTasks } from '../../src/domain/project-state.ts';
import { createTask } from '../../src/domain/task.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const CLI = join(root, 'dist/cli.js');

function sandbox() {
  const base = mkdtempSync(join(tmpdir(), 'gentle-mcp-cli-'));
  const project = join(base, 'project');
  mkdirSync(project);
  return { base, project };
}

function runCli(args: string[]) {
  const res = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 60_000 });
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

function backupsFor(configPath: string): string[] {
  const dir = dirname(configPath);
  const prefix = `${configPath.split(/[\\/]/).pop()}.bak-`;
  return existsSync(dir) ? readdirSync(dir).filter((name) => name.startsWith(prefix)) : [];
}

const readJson = (path: string) => JSON.parse(readFileSync(path, 'utf8')) as any;

describe('JSON state store adapter', () => {
  test('save + load roundtrip in a temp project leaves no temp file behind', () => {
    const { project } = sandbox();
    const store = new JsonStateStore();
    assert.equal(store.load(project), null);
    const state = initialState(project, '2026-01-01T00:00:00.000Z');
    store.save(project, state);
    assert.deepEqual(store.load(project), state);
    assert.deepEqual(readdirSync(join(project, '.gentle-mcp')), ['state.json']);
    // A path with `..` segments still resolves confined under the project root.
    assert.deepEqual(store.load(join(project, 'nested', '..')), state);
  });

  test('load of invalid JSON throws instead of silently resetting state', () => {
    const { project } = sandbox();
    mkdirSync(join(project, '.gentle-mcp'));
    writeFileSync(join(project, '.gentle-mcp', 'state.json'), '{broken json');
    assert.throws(() => new JsonStateStore().load(project), /invalid[^\n]*state\.json|invalid gentle-mcp state/i);
  });

  test('a nonexistent project root is refused on load and save', () => {
    const { base } = sandbox();
    const missing = join(base, 'does-not-exist');
    const store = new JsonStateStore();
    assert.throws(() => store.load(missing), /project root/);
    assert.throws(() => store.save(missing, initialState(missing, '2026-01-01T00:00:00.000Z')), /project root/);
  });
});

describe('CLI context command', () => {
  function projectWithTasks() {
    const { base, project } = sandbox();
    const now = '2026-01-01T00:00:00.000Z';
    const state = withTasks(initialState(project, now), [
      createTask({ id: 't-1', title: 'CLI visible task', now }),
      createTask({ id: 't-2', title: 'Second CLI task', now }),
    ]);
    new JsonStateStore().save(project, state);
    return { base, project };
  }

  test('context prints the open-task titles and skill names as plain text', () => {
    const { project } = projectWithTasks();
    const res = runCli(['context', '--project', project]);
    assert.equal(res.status, 0, res.stderr);
    assert.ok(res.stdout.includes('CLI visible task'), res.stdout);
    assert.ok(res.stdout.includes('workflow'), res.stdout);
  });

  test('context --json prints structured context and --max-tasks caps the open task list', () => {
    const { project } = projectWithTasks();
    const full = runCli(['context', '--project', project, '--json']);
    assert.equal(full.status, 0, full.stderr);
    const parsed = JSON.parse(full.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.context.initialized, true);
    assert.equal(parsed.context.openTasks[0].title, 'CLI visible task');
    assert.ok(String(parsed.text).includes('CLI visible task'));

    const capped = runCli(['context', '--project', project, '--json', '--max-tasks', '1']);
    assert.equal(capped.status, 0, capped.stderr);
    const cappedParsed = JSON.parse(capped.stdout);
    assert.equal(cappedParsed.context.openTasks.length, 1);
    assert.ok(!String(cappedParsed.text).includes('Second CLI task'), 'capped text must omit tasks beyond maxTasks');
  });

  test('context on a missing project exits 1 with a gentle-mcp: error, and a bad --max-tasks value is rejected', () => {
    const { base } = sandbox();
    const missing = runCli(['context', '--project', join(base, 'does-not-exist')]);
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /^gentle-mcp: /m);

    const { project } = projectWithTasks();
    const bad = runCli(['context', '--project', project, '--max-tasks', 'abc']);
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /^gentle-mcp: .*max-tasks/);
  });
});

describe('CLI setup / uninstall (explicit temp paths only)', () => {
  test('setup claude twice: second run leaves config bytes identical and creates no new backup', () => {
    const { base, project } = sandbox();
    const config = join(base, 'claude.json');
    writeFileSync(config, JSON.stringify({ theme: 'dark', mcpServers: { other: { command: 'other', args: [] } } }, null, 2) + '\n');

    const first = runCli(['setup', 'claude', '--project', project, '--config', config]);
    assert.equal(first.status, 0, first.stderr);
    const parsed = readJson(config);
    assert.equal(parsed.theme, 'dark');
    assert.deepEqual(parsed.mcpServers.other, { command: 'other', args: [] });
    const entry = parsed.mcpServers['gentle-mcp'];
    assert.equal(entry.type, 'stdio');
    assert.equal(entry.command, 'node');
    assert.ok(String(entry.args[0]).replaceAll('\\', '/').endsWith('dist/index.js'));
    assert.ok(existsSync(entry.args[0]));
    assert.ok(existsSync(join(project, '.gentle-mcp', 'state.json')));
    const bytesAfterFirst = readFileSync(config);
    assert.equal(backupsFor(config).length, 1);

    const second = runCli(['setup', 'claude', '--project', project, '--config', config]);
    assert.equal(second.status, 0, second.stderr);
    assert.ok(readFileSync(config).equals(bytesAfterFirst), 'second setup must not rewrite identical config');
    assert.equal(backupsFor(config).length, 1, 'second setup must not create another backup');
  });

  test('setup opencode twice: idempotent, other servers survive, copied plugin carries the absolute entrypoint and no token', async () => {
    const { base, project } = sandbox();
    const config = join(base, 'opencode.json');
    const pluginsDir = join(base, 'plugins');
    writeFileSync(config, JSON.stringify({ mcp: { other: { type: 'local', command: ['other'], enabled: true } } }, null, 2) + '\n');

    const args = ['setup', 'opencode', '--project', project, '--config', config, '--plugins-dir', pluginsDir];
    const first = runCli(args);
    assert.equal(first.status, 0, first.stderr);
    const parsed = readJson(config);
    assert.deepEqual(parsed.mcp.other, { type: 'local', command: ['other'], enabled: true });
    const entry = parsed.mcp['gentle-mcp'];
    assert.equal(entry.type, 'local');
    assert.equal(entry.enabled, true);
    assert.equal(entry.command[0], 'node');
    const entrypoint: string = entry.command[1];
    assert.ok(entrypoint.replaceAll('\\', '/').endsWith('dist/index.js'));
    assert.ok(existsSync(entrypoint), 'entrypoint in opencode config must exist on disk');

    const pluginPath = join(pluginsDir, 'gentle-mcp.ts');
    const pluginText = readFileSync(pluginPath, 'utf8');
    // The token sits inside a single-quoted JS string in the plugin source, so the
    // copied file carries the entrypoint in JS-escaped form (backslashes doubled
    // on Windows); what matters is the value the copied plugin computes at runtime.
    assert.ok(
      pluginText.includes(JSON.stringify(entrypoint).slice(1, -1)),
      'copied plugin must contain the absolute entrypoint (JS-escaped)',
    );
    assert.ok(!pluginText.includes('__GENTLE_MCP_ENTRYPOINT__'), 'copied plugin must not retain the placeholder token');
    const copied = (await import(pathToFileURL(pluginPath).href)) as any;
    const copiedHooks = await copied.default({});
    const copiedConfig: any = {};
    await copiedHooks.config(copiedConfig);
    assert.equal(
      copiedConfig.mcp['gentle-mcp'].command[1],
      entrypoint,
      'copied plugin must register the exact absolute entrypoint at runtime',
    );

    // setup opencode also installs every canonical skill next to the config
    // (<configDir>/skills/<name>), byte-identical to the canonical files.
    for (const [name, rels] of [
      ['workflow', ['SKILL.md', join('references', 'transitions.md')]],
      ['review', ['SKILL.md', join('references', 'lenses.md')]],
    ] as const) {
      const skillDir = join(base, 'skills', name);
      for (const rel of rels) {
        const copiedSkill = readFileSync(join(skillDir, rel));
        const canonical = readFileSync(join(root, 'skills', name, rel));
        assert.ok(copiedSkill.equals(canonical), `${name}/${rel} copied by setup opencode must match the canonical skill bytes`);
      }
    }

    const bytesAfterFirst = readFileSync(config);
    const pluginAfterFirst = readFileSync(pluginPath);
    const second = runCli(args);
    assert.equal(second.status, 0, second.stderr);
    assert.ok(readFileSync(config).equals(bytesAfterFirst));
    assert.ok(readFileSync(pluginPath).equals(pluginAfterFirst));
    assert.equal(backupsFor(config).length, 1, 'second opencode setup must not create another backup');
  });

  test('uninstall claude removes only our entry and a repeat uninstall is a no-op success', () => {
    const { base, project } = sandbox();
    const config = join(base, 'claude.json');
    writeFileSync(config, JSON.stringify({ theme: 'dark', mcpServers: { other: { command: 'other' } } }) + '\n');
    const setupArgs = ['setup', 'claude', '--project', project, '--config', config];
    assert.equal(runCli(setupArgs).status, 0);

    const uninstallArgs = ['uninstall', 'claude', '--project', project, '--config', config];
    const first = runCli(uninstallArgs);
    assert.equal(first.status, 0, first.stderr);
    const parsed = readJson(config);
    assert.equal(parsed.theme, 'dark');
    assert.deepEqual(parsed.mcpServers.other, { command: 'other' });
    assert.equal(parsed.mcpServers['gentle-mcp'], undefined);
    assert.equal(readJson(join(project, '.gentle-mcp', 'state.json')).setups.claude, undefined);

    const bytes = readFileSync(config);
    const second = runCli(uninstallArgs);
    assert.equal(second.status, 0, second.stderr);
    assert.ok(readFileSync(config).equals(bytes), 'repeat uninstall must not rewrite the config');
  });

  test('uninstall opencode removes our config entry and the copied plugin', () => {
    const { base, project } = sandbox();
    const config = join(base, 'opencode.json');
    const pluginsDir = join(base, 'plugins');
    writeFileSync(config, JSON.stringify({ mcp: { other: { type: 'local', command: ['x'] } } }) + '\n');
    const common = ['--project', project, '--config', config, '--plugins-dir', pluginsDir];
    assert.equal(runCli(['setup', 'opencode', ...common]).status, 0);
    assert.ok(existsSync(join(pluginsDir, 'gentle-mcp.ts')));

    const res = runCli(['uninstall', 'opencode', ...common]);
    assert.equal(res.status, 0, res.stderr);
    const parsed = readJson(config);
    assert.deepEqual(parsed.mcp.other, { type: 'local', command: ['x'] });
    assert.equal(parsed.mcp['gentle-mcp'], undefined);
    assert.equal(existsSync(join(pluginsDir, 'gentle-mcp.ts')), false, 'copied plugin must be removed');
    assert.equal(existsSync(join(base, 'skills', 'workflow', 'SKILL.md')), false, 'byte-identical copied workflow skill must be removed');
    assert.equal(existsSync(join(base, 'skills', 'workflow', 'references', 'transitions.md')), false, 'byte-identical copied transitions reference must be removed');
    assert.equal(existsSync(join(base, 'skills', 'review', 'SKILL.md')), false, 'byte-identical copied review skill must be removed');
    assert.equal(existsSync(join(base, 'skills', 'review', 'references', 'lenses.md')), false, 'byte-identical copied lenses reference must be removed');
    const out = JSON.parse(res.stdout);
    assert.equal(out.workflowSkillRemoved, true, 'a fully byte-identical skill copy must be reported removed');
    assert.equal(out.workflowSkillKept, false, 'a fully byte-identical skill copy must not be reported kept');
    assert.deepEqual([...out.skillsRemoved].sort(), ['review', 'workflow']);
    assert.deepEqual(out.skillsKept, []);
  });

  test('dry-run writes nothing: no config change, no backup, no plugin, no state', () => {
    const { base, project } = sandbox();
    const config = join(base, 'claude.json');
    const original = JSON.stringify({ theme: 'dark' }) + '\n';
    writeFileSync(config, original);
    const pluginsDir = join(base, 'plugins');

    const claudeRun = runCli(['setup', 'claude', '--project', project, '--config', config, '--dry-run']);
    assert.equal(claudeRun.status, 0, claudeRun.stderr);
    assert.equal(readFileSync(config, 'utf8'), original);
    assert.equal(backupsFor(config).length, 0);

    const ocConfig = join(base, 'opencode.json');
    writeFileSync(ocConfig, '{"mcp":{}}\n');
    const ocRun = runCli(['setup', 'opencode', '--project', project, '--config', ocConfig, '--plugins-dir', pluginsDir, '--dry-run']);
    assert.equal(ocRun.status, 0, ocRun.stderr);
    assert.equal(readFileSync(ocConfig, 'utf8'), '{"mcp":{}}\n');
    assert.equal(existsSync(join(pluginsDir, 'gentle-mcp.ts')), false);
    assert.equal(existsSync(join(base, 'skills', 'workflow', 'SKILL.md')), false, 'dry-run must not copy the workflow skill');
    assert.equal(existsSync(join(base, 'skills', 'review', 'SKILL.md')), false, 'dry-run must not copy the review skill');
    assert.equal(existsSync(join(project, '.gentle-mcp', 'state.json')), false);
  });

  test('invalid JSON config aborts setup with the file untouched and no state written', () => {
    const { base, project } = sandbox();
    const config = join(base, 'claude.json');
    writeFileSync(config, '{broken json');
    const res = runCli(['setup', 'claude', '--project', project, '--config', config]);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /^gentle-mcp: /m);
    assert.equal(readFileSync(config, 'utf8'), '{broken json');
    assert.equal(backupsFor(config).length, 0);
    assert.equal(existsSync(join(project, '.gentle-mcp', 'state.json')), false);
  });

  test('verify failure (bogus entrypoint) restores the original config bytes', () => {
    const { base, project } = sandbox();
    const config = join(base, 'claude.json');
    const original = JSON.stringify({ theme: 'dark', mcpServers: { other: { command: 'other' } } }, null, 2) + '\n';
    writeFileSync(config, original);
    const res = runCli([
      'setup', 'claude',
      '--project', project,
      '--config', config,
      '--entrypoint', join(base, 'bogus-entrypoint.js'),
    ]);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /^gentle-mcp: /m);
    assert.equal(readFileSync(config, 'utf8'), original, 'failed verification must restore original config bytes');
    assert.equal(existsSync(join(project, '.gentle-mcp', 'state.json')), false, 'no state may be recorded after verify failure');
  });

  test('setup opencode verify failure restores config bytes and leaves no copied workflow skill files', () => {
    const { base, project } = sandbox();
    const config = join(base, 'opencode.json');
    const original = JSON.stringify({ mcp: { other: { type: 'local', command: ['other'], enabled: true } } }, null, 2) + '\n';
    writeFileSync(config, original);
    const res = runCli([
      'setup', 'opencode',
      '--project', project,
      '--config', config,
      '--plugins-dir', join(base, 'plugins'),
      '--entrypoint', join(base, 'bogus-entrypoint.js'),
    ]);
    assert.equal(res.status, 1, res.stderr);
    assert.match(res.stderr, /^gentle-mcp: /m);
    assert.equal(readFileSync(config, 'utf8'), original, 'failed verification must restore original config bytes');
    assert.equal(
      existsSync(join(base, 'skills', 'workflow', 'SKILL.md')),
      false,
      'failed verification must roll back the copied workflow SKILL.md',
    );
    assert.equal(
      existsSync(join(base, 'skills', 'workflow', 'references', 'transitions.md')),
      false,
      'failed verification must roll back the copied workflow transitions.md',
    );
    assert.equal(
      existsSync(join(base, 'skills', 'review', 'SKILL.md')),
      false,
      'failed verification must roll back the copied review SKILL.md',
    );
    assert.equal(
      existsSync(join(base, 'skills', 'review', 'references', 'lenses.md')),
      false,
      'failed verification must roll back the copied review lenses.md',
    );
  });

  test('verifyEntrypoint proves the tool surface without creating project state', async () => {
    const { project } = sandbox();
    await verifyEntrypoint(join(root, 'dist/index.js'), project);
    assert.equal(
      existsSync(join(project, '.gentle-mcp', 'state.json')),
      false,
      'verification is read-only: it must not initialize project state as a side effect',
    );
  });

  test('uninstall opencode leaves a plugin file that does not embed our entrypoint and reports it kept', () => {
    const { base, project } = sandbox();
    const config = join(base, 'opencode.json');
    const pluginsDir = join(base, 'plugins');
    writeFileSync(config, '{"mcp":{}}\n');
    const common = ['--project', project, '--config', config, '--plugins-dir', pluginsDir];
    assert.equal(runCli(['setup', 'opencode', ...common]).status, 0);
    const pluginPath = join(pluginsDir, 'gentle-mcp.ts');
    writeFileSync(pluginPath, '// someone else\'s plugin, not ours\n');

    const res = runCli(['uninstall', 'opencode', ...common]);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(JSON.parse(res.stdout).pluginKept, true);
    assert.equal(existsSync(pluginPath), true, 'a foreign plugin file must survive uninstall');
  });

  test('uninstall opencode keeps the whole workflow skill copy when any file was modified', () => {
    const { base, project } = sandbox();
    const config = join(base, 'opencode.json');
    const pluginsDir = join(base, 'plugins');
    writeFileSync(config, '{"mcp":{}}\n');
    const common = ['--project', project, '--config', config, '--plugins-dir', pluginsDir];
    assert.equal(runCli(['setup', 'opencode', ...common]).status, 0);
    const skillPath = join(base, 'skills', 'workflow', 'SKILL.md');
    const transitionsPath = join(base, 'skills', 'workflow', 'references', 'transitions.md');
    const canonicalTransitions = readFileSync(join(root, 'skills', 'workflow', 'references', 'transitions.md'), 'utf8');
    writeFileSync(skillPath, 'modified by the user\n');

    const res = runCli(['uninstall', 'opencode', ...common]);
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.equal(out.workflowSkillKept, true);
    assert.equal(out.workflowSkillRemoved, false, 'a skill copy with a modified file must not be reported removed');
    assert.equal(readFileSync(skillPath, 'utf8'), 'modified by the user\n', 'a modified skill copy must survive uninstall');
    assert.equal(
      readFileSync(transitionsPath, 'utf8'),
      canonicalTransitions,
      'the byte-identical transitions.md must also survive when SKILL.md was modified (all-or-nothing uninstall)',
    );
  });

  test('uninstall opencode keeps only the modified skill copy whole and removes the byte-identical one', () => {
    const { base, project } = sandbox();
    const config = join(base, 'opencode.json');
    const pluginsDir = join(base, 'plugins');
    writeFileSync(config, '{"mcp":{}}\n');
    const common = ['--project', project, '--config', config, '--plugins-dir', pluginsDir];
    assert.equal(runCli(['setup', 'opencode', ...common]).status, 0);
    const reviewSkillPath = join(base, 'skills', 'review', 'SKILL.md');
    const reviewLensesPath = join(base, 'skills', 'review', 'references', 'lenses.md');
    const canonicalLenses = readFileSync(join(root, 'skills', 'review', 'references', 'lenses.md'), 'utf8');
    writeFileSync(reviewSkillPath, 'modified by the user\n');

    const res = runCli(['uninstall', 'opencode', ...common]);
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.deepEqual(out.skillsKept, ['review']);
    assert.deepEqual(out.skillsRemoved, ['workflow']);
    assert.equal(out.workflowSkillRemoved, true);
    assert.equal(out.workflowSkillKept, false);
    assert.equal(readFileSync(reviewSkillPath, 'utf8'), 'modified by the user\n', 'a modified skill copy must survive uninstall');
    assert.equal(
      readFileSync(reviewLensesPath, 'utf8'),
      canonicalLenses,
      'the byte-identical lenses.md must survive when SKILL.md was modified (all-or-nothing per skill)',
    );
    assert.equal(existsSync(join(base, 'skills', 'workflow', 'SKILL.md')), false, 'the untouched workflow skill is still removed');
  });

  test('setupHost honours the skillsDir override as the skills root for every canonical skill copy', async () => {
    const { base, project } = sandbox();
    const config = join(base, 'opencode.json');
    const skillsDir = join(base, 'elsewhere');
    writeFileSync(config, '{"mcp":{}}\n');
    const result = await setupHost('opencode', {
      projectPath: project,
      configPath: config,
      pluginsDir: join(base, 'plugins'),
      skillsDir,
      entrypoint: join(root, 'dist', 'index.js'),
      dryRun: false,
    });
    assert.equal(result.host, 'opencode');
    const copied = readFileSync(join(skillsDir, 'workflow', 'SKILL.md'));
    const canonical = readFileSync(join(root, 'skills', 'workflow', 'SKILL.md'));
    assert.ok(copied.equals(canonical), 'skillsDir override copy must match the canonical skill bytes');
    const copiedReview = readFileSync(join(skillsDir, 'review', 'SKILL.md'));
    const canonicalReview = readFileSync(join(root, 'skills', 'review', 'SKILL.md'));
    assert.ok(copiedReview.equals(canonicalReview), 'skillsDir override must also copy the review skill under the same root');
    assert.deepEqual(
      [...(result.workflowSkillPaths ?? [])].sort(),
      [join(skillsDir, 'workflow', 'SKILL.md'), join(skillsDir, 'workflow', 'references', 'transitions.md')].sort(),
    );
  });
});
