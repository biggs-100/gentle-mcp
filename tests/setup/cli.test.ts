import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { JsonStateStore } from '../../dist/adapters/json-state-store.js';
import { verifyEntrypoint } from '../../dist/server/setup.js';
import { initialState } from '../../src/domain/project-state.ts';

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
});
