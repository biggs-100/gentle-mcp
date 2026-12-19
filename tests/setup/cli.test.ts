import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { JsonStateStore } from '../../dist/adapters/json-state-store.js';
import { JsonReviewModeStore } from '../../dist/adapters/json-review-mode-store.js';
import { FileReviewObjectStore } from '../../dist/adapters/review-object-store.js';
import { loadComponentCatalog } from '../../dist/adapters/component-catalog.js';
import { HOST_ADAPTERS, defaultPluginsDir, deleteBackup, detectInstalledHosts, getHostAdapter, listBackups, restoreBackup, setBackupPinned, setupHost, uninstallHost, verifyEntrypoint } from '../../dist/server/setup.js';
import { syncHost } from '../../dist/server/sync.js';
import { createTaskService } from '../../dist/server/tasks.js';
import { createReviewService } from '../../dist/server/review.js';
import { JsonUpdateCheckStore } from '../../dist/adapters/json-update-check-store.js';
import { createRegistryVersionFetcher } from '../../dist/adapters/update-check.js';
import { createUpdateService } from '../../dist/server/update.js';
import { captureDiff } from '../../src/adapters/git-diff.ts';
import { initialState, parseProjectState, withReviews, withTasks } from '../../src/domain/project-state.ts';
import { REVIEW_LENSES, acknowledgeReview, captureFinding, createReview, sealReview } from '../../src/domain/review.ts';
import { claudeAdapter } from '../../dist/adapters/hosts/claude.js';
import { opencodeAdapter } from '../../dist/adapters/hosts/opencode.js';
import { piAdapter } from '../../dist/adapters/hosts/pi.js';
import { createTask } from '../../src/domain/task.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const CLI = join(root, 'dist/cli.js');

// Claude files subagents/commands under its instruction directory, so the suite
// must never let those writes reach the developer's real ~/.claude. Explicit
// --config still decides each test's config path; only the instruction root moves.
process.env.CLAUDE_CONFIG_DIR = mkdtempSync(join(tmpdir(), 'gentle-mcp-claude-home-'));

function sandbox() {
  const base = mkdtempSync(join(tmpdir(), 'gentle-mcp-cli-'));
  const project = join(base, 'project');
  mkdirSync(project);
  return { base, project };
}

function runCli(args: string[], env?: Record<string, string>) {
  const res = spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    timeout: 60_000,
    env: env === undefined ? process.env : { ...process.env, ...env },
  });
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

/** Async runCli for tests whose fake server lives in this process (spawnSync would block its event loop). */
function runCliAsync(args: string[], env?: Record<string, string>): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
      ...(env === undefined ? {} : { env: { ...process.env, ...env } }),
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), 60_000);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolvePromise({ status: code, stdout, stderr });
    });
  });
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

  test('withLock returns the value, reenters across instances, and releases the lock file', () => {
    const { project } = sandbox();
    const a = new JsonStateStore();
    const b = new JsonStateStore();
    const result = a.withLock!(project, () => b.withLock!(project, () => 'nested-ok'));
    assert.equal(result, 'nested-ok');
    assert.equal(existsSync(join(project, '.gentle-mcp', 'state.lock')), false, 'lock file must be removed on release');
  });

  test('withLock steals a lock whose owner pid is dead or whose mtime is stale', () => {
    const { project } = sandbox();
    const dir = join(project, '.gentle-mcp');
    mkdirSync(dir, { recursive: true });
    const lockPath = join(dir, 'state.lock');
    writeFileSync(lockPath, '999999:dead-token:1\n');
    const store = new JsonStateStore();
    assert.equal(store.withLock!(project, () => 'stole-dead'), 'stole-dead');
    assert.equal(existsSync(lockPath), false);
    const staleTime = new Date(Date.now() - 60_000);
    writeFileSync(lockPath, `${process.pid}:stale-token:${Date.now()}\n`);
    utimesSync(lockPath, staleTime, staleTime);
    assert.equal(store.withLock!(project, () => 'stole-stale'), 'stole-stale');
    assert.equal(existsSync(lockPath), false);
  });

  test('withLock times out instead of stealing a fresh lock owned by a live pid', async () => {
    const { project } = sandbox();
    const dir = join(project, '.gentle-mcp');
    mkdirSync(dir, { recursive: true });
    const lockPath = join(dir, 'state.lock');
    const holder = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    try {
      writeFileSync(lockPath, `${holder.pid}:live-token:${Date.now()}\n`);
      const store = new JsonStateStore();
      assert.throws(() => store.withLock!(project, () => 'never'), /state lock timeout/);
      assert.equal(existsSync(lockPath), true, 'a timed-out waiter must not delete the holder lock');
    } finally {
      holder.kill();
      if (existsSync(lockPath)) unlinkSync(lockPath);
    }
  });

  test('withLock steals a tokenless stale lock and a leaked own-pid lock', () => {
    const { project } = sandbox();
    const dir = join(project, '.gentle-mcp');
    mkdirSync(dir, { recursive: true });
    const lockPath = join(dir, 'state.lock');
    const store = new JsonStateStore();
    // Empty lock (crash between exclusive create and write), aged past stale.
    writeFileSync(lockPath, '');
    const staleTime = new Date(Date.now() - 60_000);
    utimesSync(lockPath, staleTime, staleTime);
    assert.equal(store.withLock!(project, () => 'stole-tokenless'), 'stole-tokenless');
    assert.equal(existsSync(lockPath), false);
    // Fresh lock naming our own pid but with no holder in this process: a
    // leaked release. Stealable immediately, no 30s wait.
    writeFileSync(lockPath, `${process.pid}:leaked-token:${Date.now()}\n`);
    assert.equal(store.withLock!(project, () => 'stole-leaked'), 'stole-leaked');
    assert.equal(existsSync(lockPath), false);
  });

  test('review-mode withLock reenters, saves valid JSON inside, and releases the lock file', () => {
    const { base } = sandbox();
    const dir = join(base, 'home', '.gentle-mcp');
    const store = new JsonReviewModeStore(dir);
    const result = store.withLock(() =>
      store.withLock(() => {
        store.save('on');
        return 'nested-ok';
      }),
    );
    assert.equal(result, 'nested-ok');
    assert.deepEqual(readJson(join(dir, 'review-mode.json')), { schemaVersion: 1, mode: 'on' }, 'a save inside the lock leaves valid JSON');
    assert.equal(existsSync(join(dir, 'review-mode.lock')), false, 'lock file must be removed on release');
  });

  test('review-mode withLock times out instead of stealing a fresh lock owned by a live pid', () => {
    const { base } = sandbox();
    const dir = join(base, 'home', '.gentle-mcp');
    mkdirSync(dir, { recursive: true });
    const lockPath = join(dir, 'review-mode.lock');
    const holder = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    try {
      writeFileSync(lockPath, `${holder.pid}:live-token:${Date.now()}\n`);
      const store = new JsonReviewModeStore(dir);
      assert.throws(() => store.withLock(() => 'never'), /review-mode lock timeout/);
      assert.equal(existsSync(lockPath), true, 'a timed-out waiter must not delete the holder lock');
    } finally {
      holder.kill();
      if (existsSync(lockPath)) unlinkSync(lockPath);
    }
  });

  test('review_start re-reads state after capture so a concurrent task write survives (separate store instances)', async () => {
    const { project } = sandbox();
    const storeA = new JsonStateStore();
    const storeB = new JsonStateStore();
    const fixedNow = () => '2026-01-01T00:00:00.000Z';
    let releaseCapture!: (value: { diffSha256: string; filesChanged: string[]; baseRef: string; patch: string }) => void;
    const pending = new Promise<{ diffSha256: string; filesChanged: string[]; baseRef: string; patch: string }>((resolvePromise) => {
      releaseCapture = resolvePromise;
    });
    const reviewsA = createReviewService(storeA, {
      now: fixedNow,
      captureDiff: async () => pending,
    });
    const tasksB = createTaskService(storeB, { now: fixedNow });
    const startPromise = reviewsA.start(project, {});
    // While A is parked in git capture, B (another instance = another
    // process) completes a full task mutation against the same state file.
    tasksB.create(project, { title: 'written by second process' });
    releaseCapture({ diffSha256: '0'.repeat(64), filesChanged: [], baseRef: 'HEAD', patch: '' });
    const summary = await startPromise;
    const reloaded = new JsonStateStore().load(project);
    assert.ok(reloaded);
    assert.deepEqual(reloaded.tasks.map((t) => t.title), ['written by second process'], 'second-process task must survive the review_start save');
    assert.equal(reloaded.reviews.length, 1);
    assert.equal(reloaded.reviews[0].id, summary.id);
  });

  test('two real child processes cannot lose increments under the file lock', async () => {
    const { base, project } = sandbox();
    const counterPath = join(base, 'counter.txt');
    writeFileSync(counterPath, '0');
    const scriptPath = join(base, 'counter-child.mjs');
    const storeUrl = pathToFileURL(join(root, 'dist', 'adapters', 'json-state-store.js')).href;
    writeFileSync(
      scriptPath,
      [
        `import { JsonStateStore } from ${JSON.stringify(storeUrl)};`,
        `import { readFileSync, writeFileSync } from 'node:fs';`,
        `const store = new JsonStateStore();`,
        `const root = process.argv[2];`,
        `const counter = process.argv[3];`,
        `for (let i = 0; i < 40; i++) {`,
        `  store.withLock(root, () => {`,
        `    const n = Number.parseInt(readFileSync(counter, 'utf8'), 10) || 0;`,
        `    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);`,
        `    writeFileSync(counter, String(n + 1));`,
        `  });`,
        `}`,
        '',
      ].join('\n'),
    );
    const runChild = () =>
      new Promise<number>((resolvePromise, reject) => {
        const child = spawn(process.execPath, [scriptPath, project, counterPath], { stdio: ['ignore', 'pipe', 'pipe'] });
        let stderr = '';
        child.stderr.on('data', (chunk: string) => {
          stderr += chunk;
        });
        child.on('error', reject);
        child.on('exit', (code) => (code === 0 ? resolvePromise(0) : reject(new Error(`counter child exited ${code}: ${stderr}`))));
      });
    await Promise.all([runChild(), runChild()]);
    assert.equal(readFileSync(counterPath, 'utf8'), '80', 'every increment from both processes must survive');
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
      ['testing', ['SKILL.md']],
      ['commits', ['SKILL.md']],
      ['slices', ['SKILL.md']],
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
    assert.deepEqual([...out.skillsRemoved].sort(), ['commits', 'review', 'slices', 'testing', 'workflow']);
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
    assert.deepEqual(out.skillsRemoved, ['commits', 'slices', 'testing', 'workflow']);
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

  test('ledger: setup records sha256 of every wholesale-owned file it installed, never the merged config', () => {
    const { base, project } = sandbox();
    const config = join(base, 'opencode.json');
    const pluginsDir = join(base, 'plugins');
    writeFileSync(config, '{"mcp":{"other":{"type":"local","command":["x"]}}}\n');
    const common = ['--project', project, '--config', config, '--plugins-dir', pluginsDir];
    assert.equal(runCli(['setup', 'opencode', ...common]).status, 0);

    const state = readJson(join(project, '.gentle-mcp', 'state.json'));
    const ledger = state.setups.opencode.installedFiles;
    assert.ok(Array.isArray(ledger), 'setup state must carry the installedFiles ledger');
    const byPath = new Map(ledger.map((r: any) => [r.path, r.sha256] as const));
    // The copied plugin and every copied skill file are owned wholesale.
    for (const expected of [
      join(pluginsDir, 'gentle-mcp.ts'),
      join(base, 'skills', 'workflow', 'SKILL.md'),
      join(base, 'skills', 'workflow', 'references', 'transitions.md'),
      join(base, 'skills', 'review', 'SKILL.md'),
      join(base, 'skills', 'testing', 'SKILL.md'),
    ]) {
      assert.ok(byPath.has(expected), `ledger must contain ${expected}`);
      const digest = createHash('sha256').update(readFileSync(expected)).digest('hex');
      assert.equal(byPath.get(expected), digest, `ledger hash for ${expected} must be sha256 of the installed bytes`);
    }
    assert.ok(!byPath.has(config), 'the merged shared config is not owned wholesale and must never be ledgered');
  });

  test('ledger: uninstall preserves a user-modified installed skill file and reports it kept-modified', () => {
    const { base, project } = sandbox();
    const config = join(base, 'opencode.json');
    const pluginsDir = join(base, 'plugins');
    writeFileSync(config, '{"mcp":{"other":{"type":"local","command":["x"]}}}\n');
    const common = ['--project', project, '--config', config, '--plugins-dir', pluginsDir];
    assert.equal(runCli(['setup', 'opencode', ...common]).status, 0);
    const stateBefore = readJson(join(project, '.gentle-mcp', 'state.json'));
    const expectedHash = stateBefore.setups.opencode.installedFiles.find((r: any) => r.path.endsWith(join('testing', 'SKILL.md'))).sha256;

    const testingSkill = join(base, 'skills', 'testing', 'SKILL.md');
    writeFileSync(testingSkill, 'user-edited testing skill\n');
    const actualHash = createHash('sha256').update(readFileSync(testingSkill)).digest('hex');

    const res = runCli(['uninstall', 'opencode', ...common]);
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.equal(readFileSync(testingSkill, 'utf8'), 'user-edited testing skill\n', 'user-modified ledgered bytes must survive uninstall byte-identical');
    assert.deepEqual(out.ledgerKeptModified, [{ path: testingSkill, expectedSha256: expectedHash, actualSha256: actualHash }]);
    assert.deepEqual(out.skillsKept, ['testing']);
    // Untouched ledgered files of untouched skills, and the plugin, are removed.
    assert.equal(existsSync(join(base, 'skills', 'workflow', 'SKILL.md')), false);
    assert.equal(existsSync(join(pluginsDir, 'gentle-mcp.ts')), false);
    assert.ok(out.ledgerRemoved.includes(join(pluginsDir, 'gentle-mcp.ts')), 'untouched ledgered plugin must be reported removed');
    assert.ok(out.ledgerRemoved.includes(join(base, 'skills', 'workflow', 'SKILL.md')));
    assert.deepEqual(out.ledgerAlreadyAbsent, []);
    // Host config entry removal still works, other servers survive.
    const parsed = readJson(config);
    assert.equal(parsed.mcp['gentle-mcp'], undefined);
    assert.deepEqual(parsed.mcp.other, { type: 'local', command: ['x'] });
  });

  test('ledger: uninstall keeps a user-modified plugin that still embeds our entrypoint (legacy removed it)', () => {
    const { base, project } = sandbox();
    const config = join(base, 'opencode.json');
    const pluginsDir = join(base, 'plugins');
    writeFileSync(config, '{"mcp":{}}\n');
    const common = ['--project', project, '--config', config, '--plugins-dir', pluginsDir];
    assert.equal(runCli(['setup', 'opencode', ...common]).status, 0);
    const pluginPath = join(pluginsDir, 'gentle-mcp.ts');
    const edited = `${readFileSync(pluginPath, 'utf8')}// user-added tweak (entrypoint still embedded)\n`;
    writeFileSync(pluginPath, edited);

    const res = runCli(['uninstall', 'opencode', ...common]);
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.equal(readFileSync(pluginPath, 'utf8'), edited, 'a hash-differing plugin must not be deleted just because it embeds our entrypoint');
    assert.equal(out.pluginRemoved, false);
    assert.equal(out.pluginKept, true);
    assert.deepEqual(out.ledgerKeptModified.map((r: any) => r.path), [pluginPath]);
    assert.equal(readJson(config).mcp['gentle-mcp'], undefined, 'config entry removal is unaffected by the kept plugin');
  });

  test('ledger: uninstall with a case-variant plugins dir still keeps a user-modified plugin', {
    skip: process.platform !== 'win32'
      ? 'win32 only: case-folded paths are significant on other platforms (a case variant is a different file there)'
      : false,
  }, () => {
    const { base, project } = sandbox();
    const config = join(base, 'opencode.json');
    const pluginsDir = join(base, 'plugins');
    writeFileSync(config, '{"mcp":{}}\n');
    const common = ['--project', project, '--config', config, '--plugins-dir', pluginsDir];
    assert.equal(runCli(['setup', 'opencode', ...common]).status, 0);
    const pluginPath = join(pluginsDir, 'gentle-mcp.ts');
    const edited = `${readFileSync(pluginPath, 'utf8')}// user-added tweak (entrypoint still embedded)\n`;
    writeFileSync(pluginPath, edited);

    // Uninstall invoked with an upper-cased --plugins-dir: on win32 this is
    // the same physical directory, so the ledger veto (keyed by the stored
    // record paths) must still hit — an exact-string join would miss it
    // and delete the user-modified plugin via the legacy embedded check.
    const res = runCli(['uninstall', 'opencode', '--project', project, '--config', config, '--plugins-dir', pluginsDir.toUpperCase()]);
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.equal(readFileSync(pluginPath, 'utf8'), edited, 'a hash-differing plugin must survive uninstall even when invoked with a case-variant plugins dir');
    assert.equal(out.pluginRemoved, false);
    assert.equal(out.pluginKept, true);
    assert.deepEqual(out.ledgerKeptModified.map((r: any) => r.path), [pluginPath]);
  });

  test('ledger: clean uninstall removes every ledgered file and reports the full removed set', () => {
    const { base, project } = sandbox();
    const config = join(base, 'opencode.json');
    const pluginsDir = join(base, 'plugins');
    writeFileSync(config, '{"mcp":{}}\n');
    const common = ['--project', project, '--config', config, '--plugins-dir', pluginsDir];
    assert.equal(runCli(['setup', 'opencode', ...common]).status, 0);
    const ledgerPaths = readJson(join(project, '.gentle-mcp', 'state.json')).setups.opencode.installedFiles.map((r: any) => r.path);

    const res = runCli(['uninstall', 'opencode', ...common]);
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.deepEqual(out.ledgerRemoved, ledgerPaths, 'every ledgered file must be reported removed, in ledger order');
    assert.deepEqual(out.ledgerKeptModified, []);
    assert.deepEqual(out.ledgerAlreadyAbsent, []);
    for (const path of ledgerPaths) assert.equal(existsSync(path), false, `${path} must be gone after a clean uninstall`);
  });

  test('ledger: re-running setup after a user edit refreshes the hash, so uninstall then removes the file', () => {
    const { base, project } = sandbox();
    const config = join(base, 'opencode.json');
    const pluginsDir = join(base, 'plugins');
    writeFileSync(config, '{"mcp":{}}\n');
    const common = ['--project', project, '--config', config, '--plugins-dir', pluginsDir];
    assert.equal(runCli(['setup', 'opencode', ...common]).status, 0);
    const testingSkill = join(base, 'skills', 'testing', 'SKILL.md');
    writeFileSync(testingSkill, 'user-edited testing skill\n');

    assert.equal(runCli(['setup', 'opencode', ...common]).status, 0, 're-setup must succeed and overwrite the edited copy');
    const refreshed = readJson(join(project, '.gentle-mcp', 'state.json')).setups.opencode.installedFiles.find((r: any) => r.path === testingSkill);
    assert.equal(refreshed.sha256, createHash('sha256').update(readFileSync(testingSkill)).digest('hex'), 're-setup must re-record the just-written bytes');

    const res = runCli(['uninstall', 'opencode', ...common]);
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.equal(existsSync(testingSkill), false, 'after re-setup refreshed the ledger, uninstall removes the file');
    assert.deepEqual(out.ledgerKeptModified, []);
  });

  test('ledger: a ledgered file already deleted by hand is reported already-absent on uninstall', () => {
    const { base, project } = sandbox();
    const config = join(base, 'opencode.json');
    const pluginsDir = join(base, 'plugins');
    writeFileSync(config, '{"mcp":{}}\n');
    const common = ['--project', project, '--config', config, '--plugins-dir', pluginsDir];
    assert.equal(runCli(['setup', 'opencode', ...common]).status, 0);
    const commitsSkill = join(base, 'skills', 'commits', 'SKILL.md');
    unlinkSync(commitsSkill);

    const res = runCli(['uninstall', 'opencode', ...common]);
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.deepEqual(out.ledgerAlreadyAbsent, [commitsSkill]);
    assert.deepEqual(out.ledgerKeptModified, []);
    assert.equal(existsSync(join(base, 'skills', 'workflow', 'SKILL.md')), false, 'other ledgered files are still removed');
  });

  test('ledger: legacy state without installedFiles uninstalls exactly as before (per-skill atomic keep, no ledger fields)', () => {
    const { base, project } = sandbox();
    const config = join(base, 'opencode.json');
    const pluginsDir = join(base, 'plugins');
    writeFileSync(config, '{"mcp":{}}\n');
    const common = ['--project', project, '--config', config, '--plugins-dir', pluginsDir];
    assert.equal(runCli(['setup', 'opencode', ...common]).status, 0);
    // Hand-written legacy fixture: drop the ledger from persisted state.
    const statePath = join(project, '.gentle-mcp', 'state.json');
    const legacy = readJson(statePath);
    delete legacy.setups.opencode.installedFiles;
    writeFileSync(statePath, `${JSON.stringify(legacy, null, 2)}\n`);
    const skillPath = join(base, 'skills', 'workflow', 'SKILL.md');
    const transitionsPath = join(base, 'skills', 'workflow', 'references', 'transitions.md');
    const canonicalTransitions = readFileSync(transitionsPath, 'utf8');
    writeFileSync(skillPath, 'modified by the user\n');

    const res = runCli(['uninstall', 'opencode', ...common]);
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.equal(out.ledgerRemoved, undefined, 'a legacy install has no ledger to report');
    assert.equal(out.ledgerKeptModified, undefined);
    assert.equal(out.ledgerAlreadyAbsent, undefined);
    assert.deepEqual(out.skillsKept, ['workflow'], 'legacy behaviour keeps the whole modified skill, byte-identical sibling included');
    assert.equal(readFileSync(transitionsPath, 'utf8'), canonicalTransitions);
    assert.equal(existsSync(join(base, 'skills', 'review', 'SKILL.md')), false, 'untouched skills are still removed under legacy state');
    assert.equal(readJson(config).mcp['gentle-mcp'], undefined);
  });

  test('ledger: claude setup ledgers its delivered subagents/commands and config entry removal still works', () => {
    const { base, project } = sandbox();
    const config = join(base, 'claude.json');
    writeFileSync(config, '{"theme":"dark","mcpServers":{}}\n');
    assert.equal(runCli(['setup', 'claude', '--project', project, '--config', config]).status, 0);
    const state = readJson(join(project, '.gentle-mcp', 'state.json'));
    const ledger = state.setups.claude.installedFiles as Array<{ path: string }>;
    assert.equal(ledger.length, 2, 'claude delivers one subagent and one command file');
    assert.ok(ledger.some((record) => record.path.endsWith(join('agents', 'explorer.md'))));
    assert.ok(ledger.some((record) => record.path.endsWith(join('commands', 'check.md'))));

    const res = runCli(['uninstall', 'claude', '--project', project, '--config', config]);
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.deepEqual([...out.ledgerRemoved].sort(), ledger.map((record) => record.path).sort());
    assert.deepEqual(out.ledgerKeptModified, []);
    assert.deepEqual(out.ledgerAlreadyAbsent, []);
    const parsed = readJson(config);
    assert.equal(parsed.theme, 'dark');
    assert.equal(parsed.mcpServers['gentle-mcp'], undefined);
  });
});

// Named-entry merge/remove moved to the per-host adapters (feature 0061);
// the bodies below are unchanged, they now call adapter methods.
const mergeServerEntry = (config: any, host: 'claude' | 'opencode' | 'pi', name: string, entry: any) =>
  getHostAdapter(host).mergeNamedEntry(config, name, entry);
const removeServerEntry = (config: any, host: 'claude' | 'opencode' | 'pi', name: string) =>
  getHostAdapter(host).removeNamedEntry(config, name);

describe('generic setup-plan merge/remove (engram-ready, gentle-mcp wrappers stay green above)', () => {
  test('mergeServerEntry for claude preserves others, never mutates input, and is idempotent', () => {
    const input = { theme: 'dark', mcpServers: { other: { command: 'other', args: [] }, 'gentle-mcp': { command: 'node' } } };
    const before = JSON.stringify(input);
    const entry = { type: 'stdio', command: 'engram', args: ['mcp'] };
    const { config, changed } = mergeServerEntry(input, 'claude', 'engram', entry);
    assert.equal(changed, true);
    assert.equal(JSON.stringify(input), before);
    assert.deepEqual((config.mcpServers as any).other, { command: 'other', args: [] });
    assert.deepEqual((config.mcpServers as any)['gentle-mcp'], { command: 'node' });
    assert.deepEqual((config.mcpServers as any).engram, entry);
    const again = mergeServerEntry(config, 'claude', 'engram', entry);
    assert.equal(again.changed, false);
    assert.deepEqual(again.config, config);
  });

  test('mergeServerEntry for opencode preserves others and removeServerEntry deletes only the named key', () => {
    const input = { mcp: { other: { type: 'local', command: ['x'], enabled: true } } };
    const entry = { type: 'local', command: ['engram', 'mcp'], enabled: true };
    const merged = mergeServerEntry(input, 'opencode', 'engram', entry);
    assert.equal(merged.changed, true);
    assert.deepEqual((merged.config.mcp as any).engram, entry);
    assert.equal(mergeServerEntry(merged.config, 'opencode', 'engram', entry).changed, false);
    const removed = removeServerEntry(merged.config, 'opencode', 'engram');
    assert.equal(removed.changed, true);
    assert.equal((removed.config.mcp as any).engram, undefined);
    assert.deepEqual((removed.config.mcp as any).other, { type: 'local', command: ['x'], enabled: true });
    assert.equal(removeServerEntry(removed.config, 'opencode', 'engram').changed, false);
    const claudeRemoved = removeServerEntry({ mcpServers: { engram: entry, keep: { command: 'k' } } }, 'claude', 'engram');
    assert.equal(claudeRemoved.changed, true);
    assert.deepEqual((claudeRemoved.config.mcpServers as any).keep, { command: 'k' });
  });

  test('mergeServerEntry for pi preserves foreign mcpServers and removeServerEntry deletes only the named key', () => {
    const input = { mcpServers: { other: { command: 'x', args: [] } } };
    const entry = { command: 'engram', args: ['mcp'] };
    const merged = mergeServerEntry(input, 'pi', 'engram', entry);
    assert.equal(merged.changed, true);
    assert.deepEqual((merged.config.mcpServers as any).engram, entry);
    assert.deepEqual((merged.config.mcpServers as any).other, { command: 'x', args: [] });
    const removed = removeServerEntry(merged.config, 'pi', 'engram');
    assert.equal(removed.changed, true);
    assert.equal((removed.config.mcpServers as any).engram, undefined);
    assert.deepEqual((removed.config.mcpServers as any).other, { command: 'x', args: [] });
  });
});

describe('per-host adapters (feature 0061)', () => {
  test('layout resolution honors home dir, env config overrides, and explicit overrides', () => {
    const home = join(sandbox().base, 'home');
    mkdirSync(home, { recursive: true });
    assert.equal(claudeAdapter.resolveLayout({ homeDir: home, env: {} }).configPath, join(home, '.claude.json'));
    assert.equal(
      claudeAdapter.resolveLayout({ homeDir: home, env: { CLAUDE_CONFIG_PATH: join(home, 'alt.json') } }).configPath,
      join(home, 'alt.json'),
    );
    assert.equal(
      claudeAdapter.resolveLayout({ homeDir: home, env: { CLAUDE_CONFIG_PATH: join(home, 'alt.json') }, configPath: join(home, 'explicit.json') }).configPath,
      join(home, 'explicit.json'),
    );
    const oc = opencodeAdapter.resolveLayout({ homeDir: home });
    assert.equal(oc.configPath, join(home, '.config', 'opencode', 'opencode.json'));
    assert.equal(oc.pluginsDir, join(home, '.config', 'opencode', 'plugins'));
    assert.equal(oc.skillsDir, join(home, '.config', 'opencode', 'skills'));
    assert.equal(
      opencodeAdapter.resolveLayout({ homeDir: home, env: { OPENCODE_CONFIG: join(home, 'oc.json') } }).configPath,
      join(home, 'oc.json'),
    );
    const custom = opencodeAdapter.resolveLayout({ homeDir: home, pluginsDir: join(home, 'p'), skillsDir: join(home, 's') });
    assert.equal(custom.pluginsDir, join(home, 'p'));
    assert.equal(custom.skillsDir, join(home, 's'));
  });

  test('pi layout resolves the agent directory default, PI_CODING_AGENT_DIR directory semantics, and explicit config precedence', () => {
    const home = join(sandbox().base, 'pi-home');
    mkdirSync(home, { recursive: true });
    const fallback = join(home, '.pi', 'agent', 'mcp.json');
    const def = piAdapter.resolveLayout({ homeDir: home, env: {} });
    assert.equal(def.configPath, fallback);
    assert.equal(def.configDir, join(home, '.pi', 'agent'));
    assert.equal(def.skillsDir, join(home, '.pi', 'agent', 'skills'));
    assert.equal(def.backupsRoot, join(home, '.pi', 'agent', '.gentle-mcp-backups', 'pi'));
    // Real-home guard (gentle-ai adapter.go semantics): absolute and
    // cwd-relative forms are honored ONLY when the resolved home is the
    // real user home. This sandbox home is not, so they all fall back.
    assert.equal(
      piAdapter.resolveLayout({ homeDir: home, env: { PI_CODING_AGENT_DIR: join(home, 'custom-agent') } }).configPath,
      fallback,
      'an absolute agent dir with a non-real home must fall back to the default',
    );
    assert.equal(
      piAdapter.resolveLayout({ homeDir: home, env: { PI_CODING_AGENT_DIR: 'rel-agent' } }).configPath,
      fallback,
      'a relative agent dir with a non-real home must fall back to the default',
    );
    // With the real user home, absolutes are honored even outside it
    // (the relocatable-home use case) and relatives resolve against cwd.
    // Resolution is pure: nothing here writes to the real home.
    const realHome = homedir();
    const absReal = piAdapter.resolveLayout({ homeDir: realHome, env: { PI_CODING_AGENT_DIR: join(realHome, '..', 'pi-outside-agent') } });
    assert.equal(absReal.configPath, join(realHome, '..', 'pi-outside-agent', 'mcp.json'));
    assert.equal(absReal.skillsDir, join(realHome, '..', 'pi-outside-agent', 'skills'));
    assert.equal(
      piAdapter.resolveLayout({ homeDir: realHome, env: { PI_CODING_AGENT_DIR: 'rel-agent' } }).configPath,
      join(process.cwd(), 'rel-agent', 'mcp.json'),
    );
    // ~/ expansion (forward slash) and trimming: always honored against
    // the resolved home, with no containment re-check (Go semantics).
    const tilde = piAdapter.resolveLayout({ homeDir: home, env: { PI_CODING_AGENT_DIR: '  ~/tilde-agent  ' } });
    assert.equal(tilde.configPath, join(home, 'tilde-agent', 'mcp.json'));
    assert.equal(tilde.skillsDir, join(home, 'tilde-agent', 'skills'));
    // Bare ~ is the home directory itself.
    assert.equal(piAdapter.resolveLayout({ homeDir: home, env: { PI_CODING_AGENT_DIR: '~' } }).configPath, join(home, 'mcp.json'));
    assert.equal(
      piAdapter.resolveLayout({ homeDir: home, env: { PI_CODING_AGENT_DIR: '~/../outside-agent' } }).configPath,
      join(home, '..', 'outside-agent', 'mcp.json'),
      'a tilde form escaping home stays honored, exactly as filepath.Join resolves it in Go',
    );
    // Blank env falls back to the default agent directory.
    assert.equal(piAdapter.resolveLayout({ homeDir: home, env: { PI_CODING_AGENT_DIR: '   ' } }).configPath, fallback);
    // Explicit configPath still wins above the env, as in the other adapters.
    const explicit = piAdapter.resolveLayout({
      homeDir: home,
      env: { PI_CODING_AGENT_DIR: join(home, 'custom-agent') },
      configPath: join(home, 'explicit-mcp.json'),
    });
    assert.equal(explicit.configPath, join(home, 'explicit-mcp.json'));
    assert.equal(explicit.skillsDir, join(home, 'skills'));
    // Explicit skillsDir wins over the layout default.
    assert.equal(
      piAdapter.resolveLayout({ homeDir: home, skillsDir: join(home, 'elsewhere') }).skillsDir,
      join(home, 'elsewhere'),
    );
  });

  test('claude layout honors CLAUDE_CONFIG_DIR directory semantics, with CLAUDE_CONFIG_PATH as the more specific alias', () => {
    const home = join(sandbox().base, 'claude-home');
    mkdirSync(home, { recursive: true });
    const fallback = join(home, '.claude.json');
    // Claude Code reads <dir>/.claude.json from CLAUDE_CONFIG_DIR (verified
    // live on 2.1.87), so the directory is the host's real semantics.
    assert.equal(
      claudeAdapter.resolveLayout({ homeDir: home, env: { CLAUDE_CONFIG_DIR: join(home, 'claude-dir') } }).configPath,
      join(home, 'claude-dir', '.claude.json'),
    );
    // A relative dir resolves against cwd, like the other adapters' env paths.
    assert.equal(
      claudeAdapter.resolveLayout({ homeDir: home, env: { CLAUDE_CONFIG_DIR: 'rel-claude-dir' } }).configPath,
      join(process.cwd(), 'rel-claude-dir', '.claude.json'),
    );
    // Blank means unset, as in the Pi adapter's env handling.
    assert.equal(claudeAdapter.resolveLayout({ homeDir: home, env: { CLAUDE_CONFIG_DIR: '   ' } }).configPath, fallback);
    // The legacy file-path alias still resolves to that exact file.
    assert.equal(
      claudeAdapter.resolveLayout({ homeDir: home, env: { CLAUDE_CONFIG_PATH: join(home, 'alt.json') } }).configPath,
      join(home, 'alt.json'),
    );
    // Most specific wins: the exact file path beats the directory.
    assert.equal(
      claudeAdapter.resolveLayout({
        homeDir: home,
        env: { CLAUDE_CONFIG_PATH: join(home, 'alt.json'), CLAUDE_CONFIG_DIR: join(home, 'claude-dir') },
      }).configPath,
      join(home, 'alt.json'),
    );
    // An explicit option beats both envs.
    assert.equal(
      claudeAdapter.resolveLayout({
        homeDir: home,
        env: { CLAUDE_CONFIG_PATH: join(home, 'alt.json'), CLAUDE_CONFIG_DIR: join(home, 'claude-dir') },
        configPath: join(home, 'explicit.json'),
      }).configPath,
      join(home, 'explicit.json'),
    );
    // Backups stay beside the resolved config, dir semantics included.
    assert.equal(
      claudeAdapter.resolveLayout({ homeDir: home, env: { CLAUDE_CONFIG_DIR: join(home, 'claude-dir') } }).backupsRoot,
      join(home, 'claude-dir', '.gentle-mcp-backups', 'claude'),
    );
  });

  test('backups root sits beside the config per host and honors the backupsDir override', () => {
    const home = join(sandbox().base, 'home2');
    mkdirSync(home, { recursive: true });
    const layout = claudeAdapter.resolveLayout({ homeDir: home, env: {} });
    assert.equal(layout.backupsRoot, join(home, '.gentle-mcp-backups', 'claude'));
    assert.equal(
      claudeAdapter.resolveLayout({ homeDir: home, env: {}, backupsDir: join(home, 'bk') }).backupsRoot,
      join(home, 'bk', 'claude'),
    );
    const piLayout = piAdapter.resolveLayout({ homeDir: home, env: {} });
    assert.equal(piLayout.backupsRoot, join(home, '.pi', 'agent', '.gentle-mcp-backups', 'pi'));
    assert.equal(
      piAdapter.resolveLayout({ homeDir: home, backupsDir: join(home, 'bk') }).backupsRoot,
      join(home, 'bk', 'pi'),
    );
    // With an explicit config, backups sit beside that config under the pi id.
    assert.equal(
      piAdapter.resolveLayout({ configPath: join(home, 'cfg', 'mcp.json') }).backupsRoot,
      join(home, 'cfg', '.gentle-mcp-backups', 'pi'),
    );
  });

  test('merge then remove round-trips per host without touching other entries', () => {
    const claudeMerged = claudeAdapter.mergeOwnEntry({ mcpServers: { other: { command: 'x' } } }, '/repo/dist/index.js');
    assert.deepEqual(claudeAdapter.removeOwnEntry(claudeMerged.config).config, { mcpServers: { other: { command: 'x' } } });
    assert.deepEqual(claudeAdapter.stdioEntry(['engram', 'mcp']), { type: 'stdio', command: 'engram', args: ['mcp'] });
    assert.deepEqual(claudeAdapter.remoteEntry('https://example.test/mcp'), { type: 'http', url: 'https://example.test/mcp' });
    assert.deepEqual(claudeAdapter.engramPluginSetupTokens(['engram', 'mcp']), ['engram', 'setup', 'claude-code']);
    const ocMerged = opencodeAdapter.mergeOwnEntry({ mcp: { other: { type: 'local', command: ['x'], enabled: true } } }, '/repo/dist/index.js');
    assert.deepEqual(opencodeAdapter.removeOwnEntry(ocMerged.config).config, { mcp: { other: { type: 'local', command: ['x'], enabled: true } } });
    assert.deepEqual(opencodeAdapter.stdioEntry(['engram', 'mcp']), { type: 'local', command: ['engram', 'mcp'], enabled: true });
    assert.deepEqual(opencodeAdapter.remoteEntry('https://example.test/mcp'), { type: 'remote', url: 'https://example.test/mcp', enabled: true });
    assert.deepEqual(opencodeAdapter.engramPluginSetupTokens(['engram', 'mcp']), ['engram', 'setup', 'opencode']);
    const piMerged = piAdapter.mergeOwnEntry({ mcpServers: { other: { command: 'x', args: [] } } }, '/repo/dist/index.js');
    assert.deepEqual((piMerged.config.mcpServers as any)['gentle-mcp'], { command: 'node', args: ['/repo/dist/index.js'] });
    assert.deepEqual(piAdapter.removeOwnEntry(piMerged.config).config, { mcpServers: { other: { command: 'x', args: [] } } });
    assert.deepEqual(piAdapter.stdioEntry(['engram', 'mcp']), { command: 'engram', args: ['mcp'] });
    assert.deepEqual(piAdapter.remoteEntry('https://example.test/mcp'), { url: 'https://example.test/mcp' });
    assert.deepEqual(piAdapter.engramPluginSetupTokens(['engram', 'mcp']), ['engram', 'setup', 'pi']);
    // Owned roots: exact config file and instruction file plus the skills
    // subtree, and no plugin.
    const piLayout = piAdapter.resolveLayout({ homeDir: '/home/tester' });
    const piRoots = piAdapter.ownedRoots(piLayout);
    assert.deepEqual(piRoots.exactFiles, [piLayout.configPath, piLayout.instructionsPath]);
    assert.equal(piLayout.instructionsPath, join(piLayout.configDir, 'AGENTS.md'));
    assert.ok(piLayout.instructionsPath?.endsWith(join('.pi', 'agent', 'AGENTS.md')));
    assert.deepEqual(piRoots.subtrees, [piLayout.skillsDir]);
  });

  test('owned-file enumeration equals the ledger set setup actually writes, and claude enumerates its subagents/commands', async () => {
    const { base, project } = sandbox();
    const config = join(base, 'opencode.json');
    const pluginsDir = join(base, 'plugins');
    writeFileSync(config, '{"mcp":{}}\n');
    await setupHost('opencode', {
      projectPath: project,
      configPath: config,
      pluginsDir,
      entrypoint: join(root, 'dist', 'index.js'),
      dryRun: false,
      now: new Date('2026-02-01T00:00:00.000Z'),
    });
    const state = readJson(join(project, '.gentle-mcp', 'state.json'));
    const ledgerPaths = (state.setups.opencode.installedFiles as Array<{ path: string }>).map((f) => f.path).sort();
    const layout = opencodeAdapter.resolveLayout({ configPath: config, pluginsDir });
    const owned = opencodeAdapter.ownedFilePaths(layout, root).sort();
    assert.deepEqual(owned, ledgerPaths);
    assert.ok(owned.includes(join(pluginsDir, 'gentle-mcp.ts')));
    const claudeLayout = claudeAdapter.resolveLayout({ configPath: config });
    const claudeOwned = claudeAdapter.ownedFilePaths(claudeLayout, root).sort();
    assert.deepEqual(
      claudeOwned,
      [
        join(claudeLayout.subagentsDir!, 'explorer.md'),
        join(claudeLayout.commandsDir!, 'check.md'),
      ].sort(),
    );
    const claudePlans = claudeAdapter.planOwnedFiles(claudeLayout, join(root, 'dist', 'index.js'), root);
    assert.deepEqual(claudePlans.map((plan) => plan.kind).sort(), ['command', 'subagent']);
    assert.deepEqual(claudePlans.map((plan) => plan.component).sort(), ['command/check', 'subagent/explorer']);
  });

  test('detectInstalledHosts reads probes without throwing on weird or failing probes', () => {
    const home = join(sandbox().base, 'detect-home');
    const ocDir = join(home, '.config', 'opencode');
    const withOc = {
      homeDir: () => home,
      exists: (p: string) => p === ocDir,
      env: {} as Record<string, string | undefined>,
      resolveBinary: () => null,
    };
    assert.deepEqual(detectInstalledHosts(withOc), ['opencode']);
    const piDir = join(home, '.pi', 'agent');
    assert.deepEqual(detectInstalledHosts({ ...withOc, exists: (p: string) => p === piDir }), ['pi']);
    // Env-redirected agent dir: home-relative descriptors miss it, but the
    // adapter layout check (probe env) still finds its mcp.json — when the
    // probe home is the real user home, the only case where absolute
    // redirection is honored (gentle-ai real-home guard). With a temp
    // home the same env is ignored and detection falls back.
    const customAgent = join(homedir(), 'custom-agent');
    const redirected = {
      ...withOc,
      homeDir: () => homedir(),
      env: { PI_CODING_AGENT_DIR: customAgent } as Record<string, string | undefined>,
      exists: (p: string) => p === join(customAgent, 'mcp.json'),
    };
    assert.deepEqual(detectInstalledHosts(redirected), ['pi']);
    const redirectedTempHome = {
      ...withOc,
      env: { PI_CODING_AGENT_DIR: join(home, 'custom-agent') } as Record<string, string | undefined>,
      exists: (p: string) => p === join(home, 'custom-agent', 'mcp.json'),
    };
    assert.deepEqual(detectInstalledHosts(redirectedTempHome), [], 'a non-real probe home must ignore ambient redirection');
    const empty = { ...withOc, exists: () => false };
    assert.deepEqual(detectInstalledHosts(empty), []);
    const hostile = { ...withOc, exists: () => { throw new Error('boom'); } };
    assert.deepEqual(detectInstalledHosts(hostile), []);
  });
});

describe('Pi host setup / uninstall (ADR 0048)', () => {
  test('setup pi twice: idempotent, foreign mcpServers survive, bare entry, wholesale skills, state record', () => {
    const { base, project } = sandbox();
    const config = join(base, 'mcp.json');
    writeFileSync(config, JSON.stringify({ mcpServers: { other: { command: 'other', args: ['--x'] } } }, null, 2) + '\n');
    const args = ['setup', 'pi', '--project', project, '--config', config];
    const first = runCli(args);
    assert.equal(first.status, 0, first.stderr);
    const parsed = readJson(config);
    assert.deepEqual(parsed.mcpServers.other, { command: 'other', args: ['--x'] });
    const entry = parsed.mcpServers['gentle-mcp'];
    assert.equal(entry.command, 'node');
    assert.equal(entry.type, undefined, 'pi stdio entries are bare {command,args} with no type field');
    assert.ok(String(entry.args[0]).replaceAll('\\', '/').endsWith('dist/index.js'));
    assert.ok(existsSync(entry.args[0]));
    const state = readJson(join(project, '.gentle-mcp', 'state.json'));
    assert.equal(state.setups.pi.configPath, config);
    assert.ok(
      (state.setups.pi.installedFiles as Array<{ path: string }>).some((f) => f.path === join(base, 'skills', 'workflow', 'SKILL.md')),
      'pi setup must ledger the wholesale-copied skill files',
    );
    assert.ok(
      !(state.setups.pi.installedFiles as Array<{ path: string }>).some((f) => f.path === config),
      'the merged mcp.json config must never be ledgered',
    );
    // Wholesale skills copy into <configDir>/skills, byte-identical (mirror opencode).
    for (const [name, rels] of [
      ['workflow', ['SKILL.md', join('references', 'transitions.md')]],
      ['review', ['SKILL.md', join('references', 'lenses.md')]],
      ['testing', ['SKILL.md']],
      ['commits', ['SKILL.md']],
      ['slices', ['SKILL.md']],
    ] as const) {
      for (const rel of rels) {
        const copiedSkill = readFileSync(join(base, 'skills', name, rel));
        const canonical = readFileSync(join(root, 'skills', name, rel));
        assert.ok(copiedSkill.equals(canonical), `${name}/${rel} copied by setup pi must match canonical bytes`);
      }
    }
    const bytesAfterFirst = readFileSync(config);
    const second = runCli(args);
    assert.equal(second.status, 0, second.stderr);
    assert.ok(readFileSync(config).equals(bytesAfterFirst), 'second pi setup must not rewrite identical config');
    assert.equal(backupsFor(config).length, 1, 'second pi setup must not create another backup');
  });

  test('setup pi honors PI_CODING_AGENT_DIR redirection end to end (no explicit --config)', () => {
    const { base, project } = sandbox();
    const home = join(base, 'home');
    const agentDir = join(home, 'custom-agent');
    const res = runCli(['setup', 'pi', '--project', project], {
      HOME: home,
      USERPROFILE: home,
      PI_CODING_AGENT_DIR: agentDir,
    });
    assert.equal(res.status, 0, res.stderr);
    const config = join(agentDir, 'mcp.json');
    assert.ok(existsSync(config), 'setup pi must write mcp.json inside the redirected agent directory');
    const parsed = readJson(config);
    assert.equal(parsed.mcpServers['gentle-mcp'].command, 'node');
    assert.ok(existsSync(join(agentDir, 'skills', 'workflow', 'SKILL.md')), 'skills must land under the redirected agent dir');
    assert.equal(readJson(join(project, '.gentle-mcp', 'state.json')).setups.pi.configPath, config);
  });

  test('uninstall pi removes only our entry and byte-identical skills, keeps foreign servers, repeat is a no-op', () => {
    const { base, project } = sandbox();
    const config = join(base, 'mcp.json');
    writeFileSync(config, JSON.stringify({ mcpServers: { other: { command: 'other', args: [] } } }, null, 2) + '\n');
    const setupArgs = ['setup', 'pi', '--project', project, '--config', config];
    assert.equal(runCli(setupArgs).status, 0);
    const uninstallArgs = ['uninstall', 'pi', '--project', project, '--config', config];
    const res = runCli(uninstallArgs);
    assert.equal(res.status, 0, res.stderr);
    const parsed = readJson(config);
    assert.deepEqual(parsed.mcpServers.other, { command: 'other', args: [] });
    assert.equal(parsed.mcpServers['gentle-mcp'], undefined);
    assert.equal(readJson(join(project, '.gentle-mcp', 'state.json')).setups.pi, undefined);
    assert.equal(existsSync(join(base, 'skills', 'workflow', 'SKILL.md')), false, 'byte-identical copied workflow skill must be removed');
    const out = JSON.parse(res.stdout);
    assert.equal(out.workflowSkillRemoved, true);
    assert.equal(out.workflowSkillKept, false);
    assert.deepEqual([...out.skillsRemoved].sort(), ['commits', 'review', 'slices', 'testing', 'workflow']);
    assert.deepEqual(out.skillsKept, []);
    const bytes = readFileSync(config);
    const again = runCli(uninstallArgs);
    assert.equal(again.status, 0, again.stderr);
    assert.ok(readFileSync(config).equals(bytes), 'repeat pi uninstall must not rewrite the config');
  });

  test('uninstall pi keeps a whole skill copy when any file of it was modified', () => {
    const { base, project } = sandbox();
    const config = join(base, 'mcp.json');
    writeFileSync(config, '{"mcpServers":{}}\n');
    const common = ['--project', project, '--config', config];
    assert.equal(runCli(['setup', 'pi', ...common]).status, 0);
    const skillPath = join(base, 'skills', 'workflow', 'SKILL.md');
    const transitionsPath = join(base, 'skills', 'workflow', 'references', 'transitions.md');
    const canonicalTransitions = readFileSync(join(root, 'skills', 'workflow', 'references', 'transitions.md'), 'utf8');
    writeFileSync(skillPath, 'modified by the user\n');
    const res = runCli(['uninstall', 'pi', ...common]);
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.equal(out.workflowSkillKept, true);
    assert.equal(out.workflowSkillRemoved, false);
    assert.equal(readFileSync(skillPath, 'utf8'), 'modified by the user\n');
    assert.equal(readFileSync(transitionsPath, 'utf8'), canonicalTransitions, 'byte-identical sibling must survive with the modified skill (all-or-nothing)');
    assert.equal(existsSync(join(base, 'skills', 'review', 'SKILL.md')), false, 'untouched skills are still removed');
  });
});

describe('named presets in setup (feature 0082)', () => {
  test('setup opencode --preset full installs every shipped component and the persona', () => {
    const { base, project } = sandbox();
    const config = join(base, 'opencode.json');
    const pluginsDir = join(base, 'plugins');
    const res = runCli(['setup', 'opencode', '--json', '--project', project, '--config', config, '--plugins-dir', pluginsDir, '--preset', 'full']);
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.deepEqual(out.skippedComponents, [], 'every catalogued kind is deliverable on opencode now');

    const skills = loadComponentCatalog({ skillsRoot: join(root, 'skills'), rootDir: root });
    assert.ok(skills.length > 0);
    for (const entry of skills) {
      assert.ok(existsSync(join(base, 'skills', entry.name, 'SKILL.md')), `${entry.id} must be installed by --preset full`);
    }
    const instructions = join(base, 'AGENTS.md');
    assert.match(readFileSync(instructions, 'utf8'), /<!-- gentle-mcp:begin persona\/neutral -->/, 'the persona lands as a managed block');
    const catalog = loadComponentCatalog({
      skillsRoot: join(root, 'skills'),
      personasRoot: join(root, 'personas'),
      subagentsRoot: join(root, 'subagents'),
      commandsRoot: join(root, 'commands'),
      rootDir: root,
    });
    const state = readJson(join(project, '.gentle-mcp', 'state.json'));
    assert.deepEqual(state.setups.opencode.components, catalog.map((entry) => entry.id).sort(), 'state records only what was installed');
    assert.equal(state.setups.opencode.components.length, catalog.length);
  });

  test('setup claude --preset full delivers the persona and skips the undeliverable skills', () => {
    const { base, project } = sandbox();
    const home = join(base, 'home');
    mkdirSync(home, { recursive: true });
    const config = join(base, 'claude.json');
    // Claude delivers instruction blocks but no skills, so --preset full
    // installs the persona and reports the skills as skipped, never refused.
    const res = runCli(['setup', 'claude', '--json', '--project', project, '--config', config, '--preset', 'full'], {
      HOME: home,
      USERPROFILE: home,
      CLAUDE_CONFIG_DIR: '',
    });
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    const catalog = loadComponentCatalog({
      skillsRoot: join(root, 'skills'),
      personasRoot: join(root, 'personas'),
      rootDir: root,
    });
    const skills = catalog.filter((entry) => entry.kind === 'skill');
    assert.deepEqual(out.skippedComponents, skills.map((entry) => entry.id).sort());
    assert.equal(out.skillPaths, undefined, 'no skill was installed');
    assert.ok(existsSync(join(home, '.claude', 'CLAUDE.md')), 'the persona lands in the instruction file');
    assert.deepEqual(
      readJson(join(project, '.gentle-mcp', 'state.json')).setups.claude.components,
      ['command/check', 'persona/neutral', 'subagent/explorer'],
      'state records only what was installed',
    );
  });

  test('--preset unions with --component and dedups: an id named by both installs once', () => {
    const { base, project } = sandbox();
    const config = join(base, 'opencode.json');
    const pluginsDir = join(base, 'plugins');
    const res = runCli([
      'setup', 'opencode', '--project', project, '--config', config, '--plugins-dir', pluginsDir,
      '--preset', 'minimal', '--component', 'skill/workflow', '--component', 'skill/testing',
    ]);
    assert.equal(res.status, 0, res.stderr);
    assert.ok(existsSync(join(base, 'skills', 'workflow', 'SKILL.md')));
    assert.ok(existsSync(join(base, 'skills', 'testing', 'SKILL.md')));
    assert.equal(existsSync(join(base, 'skills', 'review')), false, 'an unselected skill must not be installed');
    const state = readJson(join(project, '.gentle-mcp', 'state.json'));
    assert.deepEqual(state.setups.opencode.components, ['skill/testing', 'skill/workflow']);
  });

  test('an unknown preset id is refused before any write', () => {
    const { base, project } = sandbox();
    const config = join(base, 'opencode.json');
    const res = runCli(['setup', 'opencode', '--project', project, '--config', config, '--plugins-dir', join(base, 'plugins'), '--preset', 'ghost']);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /unknown_preset/);
    assert.equal(existsSync(config), false, 'no config may be written for an unknown preset');
    assert.equal(existsSync(join(base, '.gentle-mcp-backups')), false, 'no backup may be taken for an unknown preset');
    assert.equal(existsSync(join(project, '.gentle-mcp', 'state.json')), false);
  });

  test('a preset token that is not a preset id is refused by the same typed error before any write', () => {
    const { base, project } = sandbox();
    const config = join(base, 'opencode.json');
    const res = runCli(['setup', 'opencode', '--project', project, '--config', config, '--plugins-dir', join(base, 'plugins'), '--preset', 'Full']);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /unknown_preset/);
    assert.equal(existsSync(config), false);
    assert.equal(existsSync(join(project, '.gentle-mcp', 'state.json')), false);
  });

  test('setup claude --preset minimal skips the undeliverable skill instead of refusing', () => {
    const { base, project } = sandbox();
    const config = join(base, 'claude.json');
    const res = runCli(['setup', 'claude', '--json', '--project', project, '--config', config, '--preset', 'minimal']);
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.deepEqual(out.skippedComponents, ['skill/workflow']);
    assert.equal(out.skillPaths, undefined, 'nothing was installed');
    assert.deepEqual(
      readJson(join(project, '.gentle-mcp', 'state.json')).setups.claude.components,
      [],
      'state records only what was installed',
    );
  });

  test('--preset is setup-only: uninstall refuses it naming the setup usage', () => {
    const { project } = sandbox();
    const res = runCli(['uninstall', 'opencode', '--project', project, '--preset', 'minimal']);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /usage: gentle-mcp setup .*--preset/);
  });
});

describe('component selection in setup (feature 0078)', () => {
  test('setup opencode --component skill/workflow installs only workflow files and records the selection', () => {
    const { base, project } = sandbox();
    const config = join(base, 'opencode.json');
    const pluginsDir = join(base, 'plugins');
    const res = runCli(['setup', 'opencode', '--project', project, '--config', config, '--plugins-dir', pluginsDir, '--component', 'skill/workflow']);
    assert.equal(res.status, 0, res.stderr);

    assert.ok(existsSync(join(base, 'skills', 'workflow', 'SKILL.md')), 'the selected skill must be installed');
    assert.ok(existsSync(join(base, 'skills', 'workflow', 'references', 'transitions.md')), 'every file of the selected skill group must be installed');
    for (const name of ['review', 'testing', 'commits', 'slices']) {
      assert.equal(existsSync(join(base, 'skills', name)), false, `unselected skill ${name} must not be installed`);
    }
    assert.ok(existsSync(join(pluginsDir, 'gentle-mcp.ts')), 'the host plugin is not a catalog component and still installs');
    const state = readJson(join(project, '.gentle-mcp', 'state.json'));
    assert.deepEqual(state.setups.opencode.components, ['skill/workflow']);
  });

  test('setup opencode --component subagent/explorer --component command/check installs and ledgers both, and uninstall --component removes exactly one', () => {
    const { base, project } = sandbox();
    const config = join(base, 'opencode.json');
    const pluginsDir = join(base, 'plugins');
    const hostArgs = ['--project', project, '--config', config, '--plugins-dir', pluginsDir];
    const res = runCli([
      'setup', 'opencode', ...hostArgs,
      '--component', 'subagent/explorer', '--component', 'command/check',
    ]);
    assert.equal(res.status, 0, res.stderr);
    const subagent = join(base, 'agents', 'explorer.md');
    const command = join(base, 'commands', 'check.md');
    assert.ok(existsSync(subagent), 'the selected subagent lands in <configDir>/agents');
    assert.ok(existsSync(command), 'the selected command lands in <configDir>/commands');
    assert.equal(existsSync(join(base, 'skills', 'workflow')), false, 'an unselected skill is not installed');

    const state = readJson(join(project, '.gentle-mcp', 'state.json'));
    assert.deepEqual(state.setups.opencode.components, ['command/check', 'subagent/explorer']);
    const ledger = (state.setups.opencode.installedFiles as Array<{ path: string }>).map((record) => record.path);
    assert.ok(ledger.includes(subagent) && ledger.includes(command), 'both delivered files are ledgered');

    const un = runCli(['uninstall', 'opencode', ...hostArgs, '--component', 'subagent/explorer']);
    assert.equal(un.status, 0, un.stderr);
    assert.equal(existsSync(subagent), false, 'the named component’s file is removed');
    assert.equal(existsSync(command), true, 'the other component survives');
    assert.deepEqual(readJson(join(project, '.gentle-mcp', 'state.json')).setups.opencode.components, ['command/check']);
  });

  test('setup without --component keeps installing every shipped skill (regression pinned)', () => {
    const { base, project } = sandbox();
    const config = join(base, 'opencode.json');
    const pluginsDir = join(base, 'plugins');
    const res = runCli(['setup', 'opencode', '--project', project, '--config', config, '--plugins-dir', pluginsDir]);
    assert.equal(res.status, 0, res.stderr);
    for (const name of ['workflow', 'review', 'testing', 'commits', 'slices']) {
      assert.ok(existsSync(join(base, 'skills', name, 'SKILL.md')), `a full setup must still install ${name}`);
    }
    const state = readJson(join(project, '.gentle-mcp', 'state.json'));
    assert.equal(state.setups.opencode.components, undefined, 'no selection records no component list');
  });

  test('setup pi --component skill/workflow delivers into the Pi agent skills root', () => {
    const { base, project } = sandbox();
    const agentDir = join(base, 'agent');
    const config = join(agentDir, 'mcp.json');
    const res = runCli(['setup', 'pi', '--project', project, '--config', config, '--component', 'skill/workflow']);
    assert.equal(res.status, 0, res.stderr);
    assert.ok(existsSync(join(agentDir, 'skills', 'workflow', 'SKILL.md')), 'selected skill must land under the Pi agent skills root');
    assert.equal(existsSync(join(agentDir, 'skills', 'review')), false, 'unselected skills must not be delivered to Pi');
    const state = readJson(join(project, '.gentle-mcp', 'state.json'));
    assert.deepEqual(state.setups.pi.components, ['skill/workflow']);
  });

  test('setup claude --component skill/workflow is refused: Claude delivers no skills', () => {
    const { base, project } = sandbox();
    const config = join(base, 'claude.json');
    const res = runCli(['setup', 'claude', '--project', project, '--config', config, '--component', 'skill/workflow']);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /undeliverable_component/);
    assert.equal(existsSync(config), false, 'a refused selection must not write the config');
    assert.equal(existsSync(join(project, '.gentle-mcp', 'state.json')), false, 'a refused selection must not record state');
  });

  test('setup opencode --component persona/neutral delivers a managed block into AGENTS.md', () => {
    const { base, project } = sandbox();
    const config = join(base, 'opencode.json');
    const res = runCli([
      'setup', 'opencode', '--project', project, '--config', config, '--plugins-dir', join(base, 'plugins'),
      '--component', 'persona/neutral',
    ]);
    assert.equal(res.status, 0, res.stderr);
    assert.match(readFileSync(join(base, 'AGENTS.md'), 'utf8'), /<!-- gentle-mcp:begin persona\/neutral -->/);
    assert.deepEqual(readJson(join(project, '.gentle-mcp', 'state.json')).setups.opencode.components, ['persona/neutral']);
  });

  test('an unknown component id is refused before any write', () => {
    const { base, project } = sandbox();
    const config = join(base, 'opencode.json');
    const res = runCli(['setup', 'opencode', '--project', project, '--config', config, '--plugins-dir', join(base, 'plugins'), '--component', 'skill/ghost']);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /unknown_component/);
    assert.equal(existsSync(config), false, 'no config may be written for an unknown component');
    assert.equal(existsSync(join(base, '.gentle-mcp-backups')), false, 'no backup may be taken for an unknown component');
    assert.equal(existsSync(join(project, '.gentle-mcp', 'state.json')), false);
  });

  test('a component token with an unknown kind is refused by the same typed error before any write', () => {
    const { base, project } = sandbox();
    const config = join(base, 'opencode.json');
    const res = runCli(['setup', 'opencode', '--project', project, '--config', config, '--plugins-dir', join(base, 'plugins'), '--component', 'widget/thing']);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /unknown_component/);
    assert.equal(existsSync(config), false);
    assert.equal(existsSync(join(project, '.gentle-mcp', 'state.json')), false);
  });

  test('a duplicate component id is refused before any write', () => {
    const { base, project } = sandbox();
    const config = join(base, 'opencode.json');
    const res = runCli([
      'setup', 'opencode', '--project', project, '--config', config, '--plugins-dir', join(base, 'plugins'),
      '--component', 'skill/workflow', '--component', 'skill/workflow',
    ]);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /duplicate_component/);
    assert.equal(existsSync(config), false, 'no config may be written for a duplicate component');
    assert.equal(existsSync(join(base, '.gentle-mcp-backups')), false, 'no backup may be taken for a duplicate component');
    assert.equal(existsSync(join(project, '.gentle-mcp', 'state.json')), false);
  });

  test('a selected skill file overwritten by a later setup is snapshotted in a managed backup and restorable', async () => {
    const { base, project } = sandbox();
    const config = join(base, 'opencode.json');
    const pluginsDir = join(base, 'plugins');
    const common = ['--project', project, '--config', config, '--plugins-dir', pluginsDir, '--component', 'skill/workflow'];
    assert.equal(runCli(['setup', 'opencode', ...common]).status, 0);

    const skillFile = join(base, 'skills', 'workflow', 'SKILL.md');
    writeFileSync(skillFile, 'user-modified workflow\n');
    const second = runCli(['setup', 'opencode', ...common]);
    assert.equal(second.status, 0, second.stderr);
    const backupId = JSON.parse(second.stdout).backupId as string;
    assert.ok(backupId, 'overwriting a selected skill file must take a managed backup');

    const listed = await listBackups('opencode', { configPath: config, pluginsDir });
    const record = listed.find((backup) => backup.id === backupId);
    assert.ok(record, 'the managed backup must be listed');
    assert.ok(record!.files.some((file) => file.path === skillFile), 'the overwritten skill file must be snapshotted');

    const restored = await restoreBackup('opencode', { projectPath: project, configPath: config, pluginsDir, backupId });
    assert.ok(restored.restored.includes(skillFile));
    assert.equal(readFileSync(skillFile, 'utf8'), 'user-modified workflow\n', 'restore must bring the snapshot bytes back');
  });

  test('two setups with different selections accumulate the component list without duplicates; uninstall removes ledgered files and the record', () => {
    const { base, project } = sandbox();
    const config = join(base, 'opencode.json');
    const pluginsDir = join(base, 'plugins');
    const common = ['--project', project, '--config', config, '--plugins-dir', pluginsDir];
    assert.equal(runCli(['setup', 'opencode', ...common, '--component', 'skill/workflow']).status, 0);
    assert.equal(runCli(['setup', 'opencode', ...common, '--component', 'skill/testing']).status, 0);
    assert.equal(runCli(['setup', 'opencode', ...common, '--component', 'skill/workflow']).status, 0);

    const state = readJson(join(project, '.gentle-mcp', 'state.json'));
    assert.deepEqual(state.setups.opencode.components, ['skill/testing', 'skill/workflow'], 'selections accumulate sorted and unique');
    const ledgerPaths = state.setups.opencode.installedFiles.map((file: any) => file.path) as string[];

    const res = runCli(['uninstall', 'opencode', ...common]);
    assert.equal(res.status, 0, res.stderr);
    for (const path of ledgerPaths) {
      assert.equal(existsSync(path), false, `${path} must be removed by uninstall`);
    }
    assert.equal(existsSync(join(base, 'skills', 'testing', 'SKILL.md')), false, 'a file from an earlier selection is still removed');
    assert.equal(existsSync(join(base, 'skills', 'workflow', 'SKILL.md')), false);
    assert.equal(readJson(join(project, '.gentle-mcp', 'state.json')).setups.opencode, undefined, 'uninstall removes the host record, component list included');
  });
});

describe('component-aware uninstall (feature 0079)', () => {
  test('a later partial setup keeps the earlier component ledgered, and uninstall --component removes only that component', () => {
    const { base, project } = sandbox();
    const config = join(base, 'opencode.json');
    const pluginsDir = join(base, 'plugins');
    const common = ['--project', project, '--config', config, '--plugins-dir', pluginsDir];
    assert.equal(runCli(['setup', 'opencode', ...common, '--component', 'skill/workflow']).status, 0);
    assert.equal(runCli(['setup', 'opencode', ...common, '--component', 'skill/testing']).status, 0);

    const stateBefore = readJson(join(project, '.gentle-mcp', 'state.json'));
    assert.deepEqual(stateBefore.setups.opencode.components, ['skill/testing', 'skill/workflow']);
    const ledgerPaths = stateBefore.setups.opencode.installedFiles.map((record: any) => record.path) as string[];
    const workflowSkill = join(base, 'skills', 'workflow', 'SKILL.md');
    const testingSkill = join(base, 'skills', 'testing', 'SKILL.md');
    assert.ok(ledgerPaths.includes(workflowSkill), 'the earlier selection must stay ledgered after a later setup (0078 residual)');
    assert.ok(ledgerPaths.includes(testingSkill));

    const res = runCli(['uninstall', 'opencode', ...common, '--component', 'skill/workflow']);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(existsSync(workflowSkill), false, 'the named component’s file is removed');
    assert.equal(existsSync(join(base, 'skills', 'workflow', 'references', 'transitions.md')), false);
    assert.equal(existsSync(testingSkill), true, 'another installed component survives');
    assert.ok(existsSync(join(pluginsDir, 'gentle-mcp.ts')), 'the host plugin is not a component and survives');
    assert.notEqual(readJson(config).mcp['gentle-mcp'], undefined, 'the host entry stays installed');

    const stateAfter = readJson(join(project, '.gentle-mcp', 'state.json'));
    assert.deepEqual(stateAfter.setups.opencode.components, ['skill/testing']);
    const remainingPaths = stateAfter.setups.opencode.installedFiles.map((record: any) => record.path) as string[];
    assert.ok(!remainingPaths.includes(workflowSkill), 'a removed component leaves the ledger');
    assert.ok(remainingPaths.includes(testingSkill), 'the surviving component keeps its ledger');
  });

  test('uninstall --component of a component that was never installed refuses before any write', () => {
    const { base, project } = sandbox();
    const config = join(base, 'opencode.json');
    const pluginsDir = join(base, 'plugins');
    const common = ['--project', project, '--config', config, '--plugins-dir', pluginsDir];
    assert.equal(runCli(['setup', 'opencode', ...common, '--component', 'skill/workflow']).status, 0);
    const statePath = join(project, '.gentle-mcp', 'state.json');
    const stateBytes = readFileSync(statePath);
    const skillBytes = readFileSync(join(base, 'skills', 'workflow', 'SKILL.md'));

    const res = runCli(['uninstall', 'opencode', ...common, '--component', 'skill/commits']);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /unknown_component/);
    assert.ok(readFileSync(statePath).equals(stateBytes), 'a refused component uninstall must not rewrite state');
    assert.ok(readFileSync(join(base, 'skills', 'workflow', 'SKILL.md')).equals(skillBytes), 'a refused component uninstall must remove nothing');
  });

  test('uninstall without --component still removes every component (pinned regression)', () => {
    const { base, project } = sandbox();
    const config = join(base, 'opencode.json');
    const pluginsDir = join(base, 'plugins');
    const common = ['--project', project, '--config', config, '--plugins-dir', pluginsDir];
    assert.equal(runCli(['setup', 'opencode', ...common, '--component', 'skill/workflow']).status, 0);
    assert.equal(runCli(['setup', 'opencode', ...common, '--component', 'skill/testing']).status, 0);

    const res = runCli(['uninstall', 'opencode', ...common]);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(existsSync(join(base, 'skills', 'workflow', 'SKILL.md')), false);
    assert.equal(existsSync(join(base, 'skills', 'testing', 'SKILL.md')), false);
    assert.equal(readJson(join(project, '.gentle-mcp', 'state.json')).setups.opencode, undefined);
  });

  test('uninstall --component keeps a user-modified file, reports it kept-modified and preserves its ledger entry', () => {
    const { base, project } = sandbox();
    const config = join(base, 'opencode.json');
    const pluginsDir = join(base, 'plugins');
    const common = ['--project', project, '--config', config, '--plugins-dir', pluginsDir];
    assert.equal(runCli(['setup', 'opencode', ...common, '--component', 'skill/workflow']).status, 0);
    const skillFile = join(base, 'skills', 'workflow', 'SKILL.md');
    const expectedHash = readJson(join(project, '.gentle-mcp', 'state.json')).setups.opencode.installedFiles.find(
      (record: any) => record.path === skillFile,
    ).sha256;
    writeFileSync(skillFile, 'user-edited workflow\n');
    const actualHash = createHash('sha256').update(readFileSync(skillFile)).digest('hex');

    const res = runCli(['uninstall', 'opencode', ...common, '--component', 'skill/workflow']);
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.equal(readFileSync(skillFile, 'utf8'), 'user-edited workflow\n');
    assert.deepEqual(out.ledgerKeptModified, [{ path: skillFile, expectedSha256: expectedHash, actualSha256: actualHash }]);
    assert.equal(existsSync(join(base, 'skills', 'workflow', 'references', 'transitions.md')), false, 'unmodified files of the component are removed');
    const ledgerAfter = readJson(join(project, '.gentle-mcp', 'state.json')).setups.opencode.installedFiles;
    assert.ok(ledgerAfter.some((record: any) => record.path === skillFile), 'the kept-modified entry stays owned');
  });

  test('a repeat uninstall --component is a no-op', () => {
    const { base, project } = sandbox();
    const config = join(base, 'opencode.json');
    const pluginsDir = join(base, 'plugins');
    const hostArgs = ['--project', project, '--config', config, '--plugins-dir', pluginsDir];
    assert.equal(runCli(['setup', 'opencode', ...hostArgs, '--component', 'skill/workflow']).status, 0);
    const skillFile = join(base, 'skills', 'workflow', 'SKILL.md');
    writeFileSync(skillFile, 'user-edited workflow\n');
    const first = runCli(['uninstall', 'opencode', ...hostArgs, '--component', 'skill/workflow']);
    assert.equal(first.status, 0, first.stderr);

    const statePath = join(project, '.gentle-mcp', 'state.json');
    const stateBytes = readFileSync(statePath);
    const second = runCli(['uninstall', 'opencode', ...hostArgs, '--component', 'skill/workflow']);
    assert.equal(second.status, 0, second.stderr);
    const out = JSON.parse(second.stdout);
    assert.equal(out.changed, false);
    assert.deepEqual(out.ledgerRemoved, []);
    assert.equal(readFileSync(skillFile, 'utf8'), 'user-edited workflow\n');
    assert.ok(readFileSync(statePath).equals(stateBytes), 'a no-op repeat must not rewrite state');
  });

  test('uninstall --component refuses a component installed in state but missing from the shipped catalog, leaving state untouched', () => {
    const { base, project } = sandbox();
    const config = join(base, 'opencode.json');
    const pluginsDir = join(base, 'plugins');
    const common = ['--project', project, '--config', config, '--plugins-dir', pluginsDir];
    assert.equal(runCli(['setup', 'opencode', ...common, '--component', 'skill/workflow']).status, 0);

    // Catalog drift: state still lists a component the shipped tree no longer
    // defines (hand-edited here because the catalog is repository data).
    const statePath = join(project, '.gentle-mcp', 'state.json');
    const state = readJson(statePath);
    state.setups.opencode.components = ['skill/ghost', 'skill/workflow'];
    state.setups.opencode.installedFiles.push({ path: join(base, 'skills', 'ghost', 'SKILL.md'), sha256: 'a'.repeat(64) });
    writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`);
    const stateBytes = readFileSync(statePath);
    const workflowBytes = readFileSync(join(base, 'skills', 'workflow', 'SKILL.md'));

    const res = runCli(['uninstall', 'opencode', ...common, '--component', 'skill/ghost']);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /unknown_component/);
    assert.match(res.stderr, /skill\/ghost/);
    assert.ok(readFileSync(statePath).equals(stateBytes), 'the component and its ledger records stay in state');
    assert.ok(readFileSync(join(base, 'skills', 'workflow', 'SKILL.md')).equals(workflowBytes), 'nothing is removed');
  });

  test('uninstall --component --dry-run removes nothing, rewrites no state, and reports the planned removals', () => {
    const { base, project } = sandbox();
    const config = join(base, 'opencode.json');
    const pluginsDir = join(base, 'plugins');
    const common = ['--project', project, '--config', config, '--plugins-dir', pluginsDir];
    assert.equal(runCli(['setup', 'opencode', ...common, '--component', 'skill/workflow']).status, 0);
    assert.equal(runCli(['setup', 'opencode', ...common, '--component', 'skill/testing']).status, 0);
    const statePath = join(project, '.gentle-mcp', 'state.json');
    const stateBytes = readFileSync(statePath);
    const ledger = readJson(statePath).setups.opencode.installedFiles as Array<{ path: string }>;
    const workflowFiles = ledger.map((record) => record.path).filter((path) => path.includes(`${join('skills', 'workflow')}`));

    const res = runCli(['uninstall', 'opencode', ...common, '--component', 'skill/workflow', '--dry-run']);
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.equal(out.dryRun, true);
    assert.equal(out.changed, true);
    assert.deepEqual(out.ledgerRemoved, [], 'a dry-run never claims a removal');
    assert.deepEqual([...out.ledgerWouldRemove].sort(), [...workflowFiles].sort(), 'the planned removals are reported');
    for (const path of ledger.map((record) => record.path)) {
      assert.equal(existsSync(path), true, `${path} must survive a dry-run`);
    }
    assert.ok(readFileSync(statePath).equals(stateBytes), 'a dry-run must not rewrite state');
  });

  /**
   * Make the next state save fail deterministically on this platform and
   * return the restore function (call it in finally). The state store saves
   * by atomic temp+rename: on win32 renaming over a read-only state file fails
   * with EPERM, while on POSIX the containing directory governs both the
   * rename and the lock file, so it is made read-only instead.
   */
  function makeStateSaveFail(statePath: string): () => void {
    if (process.platform === 'win32') {
      chmodSync(statePath, 0o444);
      return () => chmodSync(statePath, 0o666);
    }
    const dir = dirname(statePath);
    chmodSync(dir, 0o555);
    return () => chmodSync(dir, 0o755);
  }

  test('uninstall --component rolls back earlier removals and saves no state when the state save fails', () => {
    const { base, project } = sandbox();
    const config = join(base, 'opencode.json');
    const pluginsDir = join(base, 'plugins');
    const common = ['--project', project, '--config', config, '--plugins-dir', pluginsDir];
    assert.equal(runCli(['setup', 'opencode', ...common, '--component', 'skill/workflow']).status, 0);
    assert.equal(runCli(['setup', 'opencode', ...common, '--component', 'skill/testing']).status, 0);
    const statePath = join(project, '.gentle-mcp', 'state.json');
    const stateBytes = readFileSync(statePath);
    const ledger = readJson(statePath).setups.opencode.installedFiles as Array<{ path: string }>;
    const bytesBefore = new Map(ledger.map((record) => [record.path, readFileSync(record.path)] as const));
    const restore = makeStateSaveFail(statePath);
    let status: number | null;
    try {
      status = runCli(['uninstall', 'opencode', ...common, '--component', 'skill/workflow', '--component', 'skill/testing']).status;
    } finally {
      restore();
    }
    assert.equal(status, 1, 'the failed state save must fail the run');
    for (const [path, bytes] of bytesBefore) {
      assert.ok(existsSync(path), `${path} must be restored by the rollback`);
      assert.ok(readFileSync(path).equals(bytes), `${path} must be byte-identical after the rollback`);
    }
    assert.ok(readFileSync(statePath).equals(stateBytes), 'a rolled-back run must not save state');
  });

  test('an empty component selection means no components for both setup and uninstall (exported API)', async () => {
    const { base, project } = sandbox();
    const config = join(base, 'opencode.json');
    const pluginsDir = join(base, 'plugins');
    const entrypoint = join(root, 'dist', 'index.js');
    const opts = { projectPath: project, configPath: config, pluginsDir, entrypoint, dryRun: false, componentSelection: [] };
    await setupHost('opencode', opts);
    assert.ok(existsSync(join(base, 'skills', 'workflow', 'SKILL.md')), 'setup with [] installs every skill, exactly like no selection');
    assert.equal(readJson(join(project, '.gentle-mcp', 'state.json')).setups.opencode.components, undefined);

    await uninstallHost('opencode', opts);
    assert.equal(readJson(join(project, '.gentle-mcp', 'state.json')).setups.opencode, undefined, 'uninstall with [] is the full uninstall, same meaning');
    assert.equal(existsSync(join(base, 'skills', 'workflow', 'SKILL.md')), false);
  });
});

describe('persona delivery as a managed block (feature 0085)', () => {
  const blockCount = (text: string, id = 'persona/neutral') =>
    (text.match(new RegExp(`<!-- gentle-mcp:begin ${id.replace('/', '\\/')} -->`, 'g')) ?? []).length;

  /** A temp home and the CLAUDE.md path Claude resolves from it. */
  function claudeHome(base: string) {
    const home = join(base, 'home');
    const configDir = join(home, '.claude');
    mkdirSync(configDir, { recursive: true });
    return { home, configDir, instructions: join(configDir, 'CLAUDE.md'), env: { HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: '' } };
  }

  test('setup claude splices a managed block into CLAUDE.md, preserving user text before and after it', () => {
    const { base, project } = sandbox();
    const { instructions, env } = claudeHome(base);
    const config = join(base, 'claude.json');
    const userText = 'user text before\n\nkeep me after\n';
    writeFileSync(instructions, userText);

    const res = runCli(['setup', 'claude', '--project', project, '--config', config, '--component', 'persona/neutral'], env);
    assert.equal(res.status, 0, res.stderr);
    const text = readFileSync(instructions, 'utf8');
    assert.ok(text.startsWith('user text before'), 'bytes before the block are preserved');
    assert.ok(text.includes('keep me after'), 'bytes after the block are preserved');
    assert.equal(blockCount(text), 1);
    assert.ok(text.includes(readFileSync(join(root, 'personas', 'neutral.md'), 'utf8').split('\n')[0]), 'the shipped persona text is inside the block');
    const state = readJson(join(project, '.gentle-mcp', 'state.json'));
    assert.deepEqual(state.setups.claude.components, ['persona/neutral']);
    const record = state.setups.claude.installedFiles.find((entry: any) => entry.path === instructions);
    assert.equal(record.kind, 'managed-block', 'the ledger never claims whole-file ownership');
    assert.deepEqual(record.blockIds, ['persona/neutral']);
  });

  test('setup opencode writes ~/.config/opencode/AGENTS.md, preserving user text', () => {
    const { base, project } = sandbox();
    const home = join(base, 'home');
    const instructions = join(home, '.config', 'opencode', 'AGENTS.md');
    mkdirSync(dirname(instructions), { recursive: true });
    const userText = '# My notes\n\nuser line\n';
    writeFileSync(instructions, userText);
    const res = runCli(['setup', 'opencode', '--project', project, '--component', 'persona/neutral'], {
      HOME: home,
      USERPROFILE: home,
    });
    assert.equal(res.status, 0, res.stderr);
    const text = readFileSync(instructions, 'utf8');
    assert.ok(text.startsWith('# My notes'), 'the user heading survives');
    assert.ok(text.includes('user line'));
    assert.equal(blockCount(text), 1);
  });

  test('setup pi writes AGENTS.md in its agent directory, preserving user text', () => {
    const { base, project } = sandbox();
    const agentDir = join(base, 'agent');
    mkdirSync(agentDir, { recursive: true });
    const instructions = join(agentDir, 'AGENTS.md');
    const userText = 'pi notes\n';
    writeFileSync(instructions, userText);
    const res = runCli(['setup', 'pi', '--project', project, '--config', join(agentDir, 'mcp.json'), '--component', 'persona/neutral']);
    assert.equal(res.status, 0, res.stderr);
    const text = readFileSync(instructions, 'utf8');
    assert.ok(text.startsWith('pi notes'));
    assert.equal(blockCount(text), 1);
  });

  test('re-setup is idempotent: one block, and no second managed backup', () => {
    const { base, project } = sandbox();
    const args = ['setup', 'opencode', '--json', '--project', project, '--config', join(base, 'opencode.json'), '--plugins-dir', join(base, 'plugins'), '--component', 'persona/neutral'];
    const first = JSON.parse(runCli(args).stdout);
    assert.ok(first.backupId, 'the first setup changes bytes and is backed up');
    const second = JSON.parse(runCli(args).stdout);
    assert.equal(second.backupId, undefined, 'an unchanged re-setup takes no backup');
    assert.equal(blockCount(readFileSync(join(base, 'AGENTS.md'), 'utf8')), 1, 'the block is never duplicated');
  });

  test('uninstall --component persona removes only the block and restores the user bytes exactly', () => {
    const { base, project } = sandbox();
    const config = join(base, 'opencode.json');
    const pluginsDir = join(base, 'plugins');
    const instructions = join(base, 'AGENTS.md');
    const original = 'line one\n\nline two\n';
    writeFileSync(instructions, original);
    const common = ['--project', project, '--config', config, '--plugins-dir', pluginsDir];
    assert.equal(runCli(['setup', 'opencode', ...common, '--component', 'persona/neutral']).status, 0);

    const res = runCli(['uninstall', 'opencode', ...common, '--component', 'persona/neutral']);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(readFileSync(instructions, 'utf8'), original, 'the surrounding bytes are byte-identical to before setup');
    assert.ok(!readJson(join(project, '.gentle-mcp', 'state.json')).setups.opencode.components.includes('persona/neutral'));
  });

  test('uninstall full keeps the instruction file when it has user content', () => {
    const { base, project } = sandbox();
    const config = join(base, 'opencode.json');
    const pluginsDir = join(base, 'plugins');
    const instructions = join(base, 'AGENTS.md');
    const original = 'user preamble\n';
    writeFileSync(instructions, original);
    const common = ['--project', project, '--config', config, '--plugins-dir', pluginsDir];
    assert.equal(runCli(['setup', 'opencode', ...common, '--component', 'persona/neutral']).status, 0);

    const res = runCli(['uninstall', 'opencode', ...common]);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(readFileSync(instructions, 'utf8'), original, 'only our block left the file');
  });

  test('uninstall full deletes the instruction file when only our block existed', () => {
    const { base, project } = sandbox();
    const config = join(base, 'opencode.json');
    const pluginsDir = join(base, 'plugins');
    const instructions = join(base, 'AGENTS.md');
    const common = ['--project', project, '--config', config, '--plugins-dir', pluginsDir];
    assert.equal(runCli(['setup', 'opencode', ...common, '--component', 'persona/neutral']).status, 0);
    assert.ok(existsSync(instructions));

    const res = runCli(['uninstall', 'opencode', ...common]);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(existsSync(instructions), false, 'a file that held only the managed block is removed');
  });

  test('a user-edited block is kept-modified on uninstall and stays owned', () => {
    const { base, project } = sandbox();
    const config = join(base, 'opencode.json');
    const pluginsDir = join(base, 'plugins');
    const instructions = join(base, 'AGENTS.md');
    const common = ['--project', project, '--config', config, '--plugins-dir', pluginsDir];
    assert.equal(runCli(['setup', 'opencode', ...common, '--component', 'persona/neutral']).status, 0);
    const edited = readFileSync(instructions, 'utf8').replace(
      /(<!-- gentle-mcp:begin persona\/neutral -->\n)/,
      '$1edited by the user\n',
    );
    writeFileSync(instructions, edited);

    const res = runCli(['uninstall', 'opencode', ...common, '--component', 'persona/neutral']);
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.equal(out.ledgerKeptModified.length, 1);
    assert.equal(out.ledgerKeptModified[0].path, instructions);
    assert.equal(readFileSync(instructions, 'utf8'), edited, 'the user edit is never deleted');
    assert.ok(readJson(join(project, '.gentle-mcp', 'state.json')).setups.opencode.components.includes('persona/neutral'), 'the kept block stays owned');
  });

  test('sync refreshes the block when the shipped persona text changes, keeping user bytes', async () => {
    const { base, project } = sandbox();
    const config = join(base, 'opencode.json');
    const pluginsDir = join(base, 'plugins');
    const instructions = join(base, 'AGENTS.md');
    const hostArgs = ['--project', project, '--config', config, '--plugins-dir', pluginsDir];
    assert.equal(runCli(['setup', 'opencode', ...hostArgs, '--component', 'persona/neutral']).status, 0);
    const withUserBytes = 'user intro\n' + readFileSync(instructions, 'utf8');
    writeFileSync(instructions, withUserBytes);

    // The "shipped" persona text changes: a fixture file stands in for the
    // catalog asset, named admin to tell it apart from neutral.
    const fixture = join(base, 'admin.md');
    writeFileSync(fixture, 'Admin persona: audit before acting.\n');
    const realCatalog = loadComponentCatalog({ skillsRoot: join(root, 'skills'), personasRoot: join(root, 'personas'), rootDir: root });
    const catalogLoader = () =>
      realCatalog.map((entry) => (entry.id === 'persona/neutral' ? { ...entry, assets: [fixture] } : entry));

    const report = await syncHost('opencode', {
      projectPath: project,
      configPath: config,
      pluginsDir,
      entrypoint: join(root, 'dist', 'index.js'),
      dryRun: false,
      catalogLoader,
    });
    assert.ok(report.refreshed.includes(instructions), 'the stale block is refreshed');
    const text = readFileSync(instructions, 'utf8');
    assert.ok(text.includes('Admin persona: audit before acting.'), 'the shipped text replaces the old block');
    assert.ok(!text.includes('Keep replies concise'), 'the old persona text is gone');
    assert.ok(text.startsWith('user intro'), 'the user bytes are untouched');
    assert.equal(blockCount(text), 1);
  });

  test('uninstall --component refuses a managed-block ledger path outside the owned roots and touches nothing', () => {
    const { base, project } = sandbox();
    const config = join(base, 'opencode.json');
    const pluginsDir = join(base, 'plugins');
    const common = ['--project', project, '--config', config, '--plugins-dir', pluginsDir];
    assert.equal(runCli(['setup', 'opencode', ...common, '--component', 'persona/neutral']).status, 0);
    const instructions = join(base, 'AGENTS.md');
    // A hand-edited ledger record claiming a managed block outside every owned
    // root; the bytes there are a real shipped-text block, so an unconfined
    // uninstall would splice it away and delete the file.
    const outside = join(base, 'outside', 'stray-agents.md');
    mkdirSync(dirname(outside), { recursive: true });
    writeFileSync(outside, readFileSync(instructions));
    const statePath = join(project, '.gentle-mcp', 'state.json');
    const state = readJson(statePath);
    state.setups.opencode.installedFiles = state.setups.opencode.installedFiles.map((record: any) =>
      record.kind === 'managed-block' ? { ...record, path: outside } : record,
    );
    writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`);
    const stateBytes = readFileSync(statePath);
    const outsideBytes = readFileSync(outside);

    const res = runCli(['uninstall', 'opencode', ...common, '--component', 'persona/neutral']);
    assert.equal(res.status, 1, 'a managed-block path outside the owned roots is refused');
    assert.match(res.stderr, /owned roots/);
    assert.ok(readFileSync(outside).equals(outsideBytes), 'the confined-out file is never read, rewritten or removed');
    assert.ok(readFileSync(statePath).equals(stateBytes), 'a refused uninstall saves no state');
  });

  test('uninstall full refuses a managed-block ledger path outside the owned roots and touches nothing', () => {
    const { base, project } = sandbox();
    const config = join(base, 'opencode.json');
    const pluginsDir = join(base, 'plugins');
    const common = ['--project', project, '--config', config, '--plugins-dir', pluginsDir];
    assert.equal(runCli(['setup', 'opencode', ...common, '--component', 'persona/neutral']).status, 0);
    const instructions = join(base, 'AGENTS.md');
    const outside = join(base, 'outside', 'stray-agents.md');
    mkdirSync(dirname(outside), { recursive: true });
    writeFileSync(outside, readFileSync(instructions));
    const statePath = join(project, '.gentle-mcp', 'state.json');
    const state = readJson(statePath);
    state.setups.opencode.installedFiles = state.setups.opencode.installedFiles.map((record: any) =>
      record.kind === 'managed-block' ? { ...record, path: outside } : record,
    );
    writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`);
    const stateBytes = readFileSync(statePath);
    const outsideBytes = readFileSync(outside);

    const res = runCli(['uninstall', 'opencode', ...common]);
    assert.equal(res.status, 1, 'a managed-block path outside the owned roots is refused');
    assert.match(res.stderr, /owned roots/);
    assert.ok(readFileSync(outside).equals(outsideBytes), 'the confined-out file is never read, rewritten or removed');
    assert.ok(readFileSync(statePath).equals(stateBytes), 'a refused uninstall saves no state');
  });

  test('a malformed marker layout refuses before any write', () => {
    const { base, project } = sandbox();
    const config = join(base, 'opencode.json');
    const instructions = join(base, 'AGENTS.md');
    writeFileSync(instructions, '<!-- gentle-mcp:begin persona/neutral -->\nhalf written\n');
    const before = readFileSync(instructions);

    const res = runCli([
      'setup', 'opencode', '--project', project, '--config', config, '--plugins-dir', join(base, 'plugins'),
      '--component', 'persona/neutral',
    ]);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /unterminated_begin/);
    assert.ok(readFileSync(instructions).equals(before), 'the ambiguous file is never repaired');
    assert.equal(existsSync(config), false, 'nothing was written');
    assert.equal(existsSync(join(project, '.gentle-mcp', 'state.json')), false, 'nothing was recorded');
  });
});

describe('sync verb (feature 0080)', () => {
  const statePath = (project: string) => join(project, '.gentle-mcp', 'state.json');
  const sha256 = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');

  function setupOpencodeComponent(project: string, base: string) {
    const config = join(base, 'opencode.json');
    const pluginsDir = join(base, 'plugins');
    const hostArgs = ['--project', project, '--config', config, '--plugins-dir', pluginsDir];
    const res = runCli(['setup', 'opencode', ...hostArgs, '--component', 'skill/workflow']);
    assert.equal(res.status, 0, res.stderr);
    return { config, pluginsDir, hostArgs };
  }

  function writeState(project: string, state: any) {
    writeFileSync(statePath(project), `${JSON.stringify(state, null, 2)}\n`);
  }

  test('a no-op sync reports every owned component file unchanged and takes no backup', async () => {
    const { base, project } = sandbox();
    const { config, pluginsDir, hostArgs } = setupOpencodeComponent(project, base);
    const backupsBefore = await listBackups('opencode', { configPath: config, pluginsDir });

    const res = runCli(['sync', 'opencode', '--json', ...hostArgs]);
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.equal(out.host, 'opencode');
    assert.equal(out.changed, false);
    assert.equal(out.dryRun, false);
    assert.deepEqual(out.added, []);
    assert.deepEqual(out.refreshed, []);
    assert.deepEqual(out.retired, []);
    assert.deepEqual(out.keptModified, []);
    assert.ok(out.unchanged.includes(join(base, 'skills', 'workflow', 'SKILL.md')), 'owned files at catalog bytes are reported unchanged');
    assert.equal(out.backupId, undefined, 'a no-op sync creates no managed backup');

    const backupsAfter = await listBackups('opencode', { configPath: config, pluginsDir });
    assert.deepEqual(backupsAfter.map((backup) => backup.id), backupsBefore.map((backup) => backup.id));
  });

  test('a deleted owned skill file is restored from the catalog', () => {
    const { base, project } = sandbox();
    const { hostArgs } = setupOpencodeComponent(project, base);
    const deleted = join(base, 'skills', 'workflow', 'references', 'transitions.md');
    const catalogBytes = readFileSync(join(root, 'skills', 'workflow', 'references', 'transitions.md'));
    unlinkSync(deleted);

    const res = runCli(['sync', 'opencode', '--json', ...hostArgs]);
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.equal(out.changed, true);
    assert.ok(out.refreshed.includes(deleted), 'the restored file is reported');
    assert.ok(readFileSync(deleted).equals(catalogBytes), 'the catalog bytes are back');
  });

  test('a catalog source change is refreshed and the previous bytes go to a managed backup', async () => {
    const { base, project } = sandbox();
    const { config, pluginsDir, hostArgs } = setupOpencodeComponent(project, base);
    const target = join(base, 'skills', 'workflow', 'SKILL.md');
    const stale = 'stale catalog bytes\n';
    // Simulate the catalog moving ahead: file and ledger agree on the old
    // bytes, the shipped catalog holds the new ones.
    writeFileSync(target, stale);
    const state = readJson(statePath(project));
    state.setups.opencode.installedFiles = state.setups.opencode.installedFiles.map((record: any) =>
      record.path === target ? { ...record, sha256: sha256(stale) } : record,
    );
    writeState(project, state);
    const catalogBytes = readFileSync(join(root, 'skills', 'workflow', 'SKILL.md'));

    const res = runCli(['sync', 'opencode', '--json', ...hostArgs]);
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.equal(out.changed, true);
    assert.deepEqual(out.refreshed, [target]);
    assert.ok(readFileSync(target).equals(catalogBytes), 'the catalog bytes replace the stale ones');

    const newest = (await listBackups('opencode', { configPath: config, pluginsDir }))[0];
    assert.equal(newest.id, out.backupId, 'the refresh is backed up');
    assert.equal(newest.files.find((file) => file.path === target)?.sha256, sha256(stale), 'the backup holds the previous bytes');
  });

  test('a user-modified file is kept and reported, and its ledger record survives', () => {
    const { base, project } = sandbox();
    const { hostArgs } = setupOpencodeComponent(project, base);
    const target = join(base, 'skills', 'workflow', 'SKILL.md');
    const expectedSha256 = readJson(statePath(project)).setups.opencode.installedFiles.find(
      (record: any) => record.path === target,
    ).sha256;
    writeFileSync(target, 'user-edited workflow\n');
    const actualSha256 = sha256('user-edited workflow\n');

    const res = runCli(['sync', 'opencode', '--json', ...hostArgs]);
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.deepEqual(out.keptModified, [{ path: target, expectedSha256, actualSha256 }]);
    assert.deepEqual(out.refreshed, [], 'user bytes are never overwritten');
    assert.equal(readFileSync(target, 'utf8'), 'user-edited workflow\n');
    assert.ok(
      readJson(statePath(project)).setups.opencode.installedFiles.some((record: any) => record.path === target && record.sha256 === expectedSha256),
      'the kept-modified entry stays owned by the ledger',
    );
  });

  test('sync refreshes a stale subagent file and retires a command whose component left the selection', () => {
    const { base, project } = sandbox();
    const config = join(base, 'opencode.json');
    const pluginsDir = join(base, 'plugins');
    const hostArgs = ['--project', project, '--config', config, '--plugins-dir', pluginsDir];
    assert.equal(
      runCli(['setup', 'opencode', ...hostArgs, '--component', 'subagent/explorer', '--component', 'command/check']).status,
      0,
    );
    const subagent = join(base, 'agents', 'explorer.md');
    const command = join(base, 'commands', 'check.md');
    const stale = 'stale subagent bytes\n';
    writeFileSync(subagent, stale);
    const state = readJson(statePath(project));
    state.setups.opencode.installedFiles = state.setups.opencode.installedFiles.map((record: any) =>
      record.path === subagent ? { ...record, sha256: sha256(stale) } : record,
    );
    state.setups.opencode.components = ['subagent/explorer']; // command dropped
    writeState(project, state);

    const res = runCli(['sync', 'opencode', '--json', ...hostArgs]);
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.ok(out.refreshed.includes(subagent), 'the stale subagent is refreshed from the catalog');
    assert.ok(out.retired.some((entry: any) => entry.path === command), 'the dropped command is retired');
    assert.equal(existsSync(command), false, 'the retired command file is removed');
    assert.ok(readFileSync(subagent).equals(readFileSync(join(root, 'subagents', 'explorer.md'))));
  });

  test('a retired component is backed up, removed and dropped from state', async () => {
    const { base, project } = sandbox();
    const { config, pluginsDir, hostArgs } = setupOpencodeComponent(project, base);
    const ghost = join(base, 'skills', 'ghost', 'SKILL.md');
    mkdirSync(dirname(ghost), { recursive: true });
    writeFileSync(ghost, 'ghost skill\n');
    const state = readJson(statePath(project));
    state.setups.opencode.components = ['skill/ghost', 'skill/workflow'];
    state.setups.opencode.installedFiles.push({ path: ghost, sha256: sha256('ghost skill\n') });
    writeState(project, state);

    const res = runCli(['sync', 'opencode', '--json', ...hostArgs]);
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.equal(out.changed, true);
    assert.deepEqual(out.retired, [{ path: ghost, backupId: out.backupId }]);
    assert.equal(existsSync(ghost), false, 'the retired component files are removed');
    assert.deepEqual(readJson(statePath(project)).setups.opencode.components, ['skill/workflow'], 'the retired id is dropped from state');
    const ledgerPaths = readJson(statePath(project)).setups.opencode.installedFiles.map((record: any) => record.path);
    assert.ok(!ledgerPaths.includes(ghost), 'the retired files leave the ledger');

    const newest = (await listBackups('opencode', { configPath: config, pluginsDir }))[0];
    assert.equal(newest.id, out.backupId);
    assert.equal(newest.files.find((file) => file.path === ghost)?.sha256, sha256('ghost skill\n'), 'the removed bytes are restorable');
  });

  test('a dry-run writes nothing and reports the same planned lists', () => {
    const { base, project } = sandbox();
    const { hostArgs } = setupOpencodeComponent(project, base);
    const deleted = join(base, 'skills', 'workflow', 'references', 'transitions.md');
    unlinkSync(deleted);
    const stateBytes = readFileSync(statePath(project));

    const res = runCli(['sync', 'opencode', '--json', '--dry-run', ...hostArgs]);
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.equal(out.dryRun, true);
    assert.equal(out.changed, true);
    assert.ok(out.refreshed.includes(deleted), 'the plan is reported');
    assert.equal(out.backupId, undefined, 'a dry-run takes no backup');
    assert.equal(existsSync(deleted), false, 'a dry-run writes nothing');
    assert.ok(readFileSync(statePath(project)).equals(stateBytes), 'a dry-run saves no state');

    const real = JSON.parse(runCli(['sync', 'opencode', '--json', ...hostArgs]).stdout);
    assert.deepEqual(real.refreshed, out.refreshed, 'the real run does what the dry-run planned');
  });

  test('sync without a host reconciles every host record in registry order', () => {
    const { base, project } = sandbox();
    setupOpencodeComponent(project, base);
    assert.equal(
      runCli(['setup', 'pi', '--project', project, '--config', join(base, 'agent', 'mcp.json'), '--component', 'skill/workflow']).status,
      0,
    );

    const res = runCli(['sync', '--json', '--project', project, '--plugins-dir', join(base, 'plugins')]);
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.ok(Array.isArray(out), 'the multi-host form is an array');
    assert.deepEqual(out.map((report: any) => report.host), ['opencode', 'pi'], 'HOST_ADAPTERS registry order');
    for (const report of out) assert.equal(report.changed, false);
  });

  test('sync with no setup record at all fails and names the setup continuation', () => {
    const { project } = sandbox();
    const res = runCli(['sync', '--project', project]);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /gentle-mcp setup/);
  });

  test('a no-op sync with the persona catalogued but unselected retires nothing', () => {
    const { base, project } = sandbox();
    const { hostArgs } = setupOpencodeComponent(project, base);
    const componentsBefore = readJson(statePath(project)).setups.opencode.components;
    const res = runCli(['sync', 'opencode', '--json', ...hostArgs]);
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.equal(out.changed, false, 'an unselected persona changes nothing');
    assert.deepEqual(out.retired, [], 'the catalogued persona is not an orphan to retire');
    assert.deepEqual(readJson(statePath(project)).setups.opencode.components, componentsBefore);
    assert.ok(existsSync(join(base, 'skills', 'workflow', 'SKILL.md')), 'no installed skill is removed');
  });

  test('the default output prints one summary line per host', () => {
    const { base, project } = sandbox();
    const { hostArgs } = setupOpencodeComponent(project, base);
    const res = runCli(['sync', 'opencode', ...hostArgs]);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /^sync opencode: unchanged \(0 added, 0 refreshed, 0 retired, 0 kept-modified, \d+ unchanged\)/m);
  });

  test('a traversal component id in state is refused before any path is derived', () => {
    const { base, project } = sandbox();
    const { hostArgs } = setupOpencodeComponent(project, base);
    const state = readJson(statePath(project));
    state.setups.opencode.components = ['skill/../../escape', 'skill/workflow'];
    writeState(project, state);
    const stateBytes = readFileSync(statePath(project));
    const skill = join(base, 'skills', 'workflow', 'SKILL.md');
    const skillBytes = readFileSync(skill);

    const res = runCli(['sync', 'opencode', ...hostArgs]);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /invalid component id in state: skill\/\.\.\/\.\.\/escape/);
    assert.ok(readFileSync(statePath(project)).equals(stateBytes), 'a refused sync saves no state');
    assert.ok(readFileSync(skill).equals(skillBytes), 'a refused sync removes nothing');
  });

  test('a retired file whose ledgered path resolves outside the owned roots through a junction is refused', (t) => {
    const { base, project } = sandbox();
    const { hostArgs } = setupOpencodeComponent(project, base);
    const skillsRoot = join(base, 'skills');
    const victimDir = join(base, 'outside-victim');
    mkdirSync(victimDir, { recursive: true });
    const victim = join(victimDir, 'victim.txt');
    writeFileSync(victim, 'victim bytes\n');
    const link = join(skillsRoot, 'link');
    try {
      symlinkSync(victimDir, link, 'junction');
    } catch (error) {
      t.skip(`junction creation unavailable on this host (probed symlinkSync(target, link, 'junction') failed: ${error instanceof Error ? error.message : String(error)})`);
      return;
    }
    const throughJunction = join(link, 'victim.txt');
    const state = readJson(statePath(project));
    state.setups.opencode.components = ['skill/link', 'skill/workflow'];
    state.setups.opencode.installedFiles.push({ path: throughJunction, sha256: sha256('victim bytes\n') });
    writeState(project, state);

    const res = runCli(['sync', 'opencode', ...hostArgs]);
    assert.equal(res.status, 1, 'a path that resolves outside the owned roots is refused');
    assert.match(res.stderr, /owned roots/);
    assert.equal(readFileSync(victim, 'utf8'), 'victim bytes\n', 'the confined-out file is never removed');
  });

  test('a user-modified retired file is kept and reported instead of removed', () => {
    const { base, project } = sandbox();
    const { hostArgs } = setupOpencodeComponent(project, base);
    const ghost = join(base, 'skills', 'ghost', 'SKILL.md');
    mkdirSync(dirname(ghost), { recursive: true });
    writeFileSync(ghost, 'user ghost bytes\n');
    const state = readJson(statePath(project));
    state.setups.opencode.components = ['skill/ghost', 'skill/workflow'];
    state.setups.opencode.installedFiles.push({ path: ghost, sha256: sha256('original ghost bytes\n') });
    writeState(project, state);

    const res = runCli(['sync', 'opencode', '--json', ...hostArgs]);
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.deepEqual(out.retired, [], 'a kept-modified orphan is reported as kept, not retired');
    assert.deepEqual(out.keptModified, [
      { path: ghost, expectedSha256: sha256('original ghost bytes\n'), actualSha256: sha256('user ghost bytes\n') },
    ]);
    assert.equal(readFileSync(ghost, 'utf8'), 'user ghost bytes\n', 'user bytes are preserved');
    assert.ok(
      readJson(statePath(project)).setups.opencode.installedFiles.some((record: any) => record.path === ghost),
      'the kept record survives',
    );
  });

  test('a full setup (no component list) restores a deleted skill file and keeps the list undefined', () => {
    const { base, project } = sandbox();
    const config = join(base, 'opencode.json');
    const pluginsDir = join(base, 'plugins');
    const hostArgs = ['--project', project, '--config', config, '--plugins-dir', pluginsDir];
    assert.equal(runCli(['setup', 'opencode', ...hostArgs]).status, 0);
    assert.equal(readJson(statePath(project)).setups.opencode.components, undefined);
    const deleted = join(base, 'skills', 'workflow', 'SKILL.md');
    unlinkSync(deleted);

    const res = runCli(['sync', 'opencode', '--json', ...hostArgs]);
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.ok(out.refreshed.includes(deleted), 'a full install restores what it owns');
    assert.ok(existsSync(deleted));
    assert.equal(
      readJson(statePath(project)).setups.opencode.components,
      undefined,
      'a full install never gains a component list',
    );
  });

  test('a full setup refreshes stale bytes against the catalog', () => {
    const { base, project } = sandbox();
    const config = join(base, 'opencode.json');
    const pluginsDir = join(base, 'plugins');
    const hostArgs = ['--project', project, '--config', config, '--plugins-dir', pluginsDir];
    assert.equal(runCli(['setup', 'opencode', ...hostArgs]).status, 0);
    const target = join(base, 'skills', 'workflow', 'SKILL.md');
    const stale = 'stale catalog bytes\n';
    writeFileSync(target, stale);
    const state = readJson(statePath(project));
    state.setups.opencode.installedFiles = state.setups.opencode.installedFiles.map((record: any) =>
      record.path === target ? { ...record, sha256: sha256(stale) } : record,
    );
    writeState(project, state);

    const res = runCli(['sync', 'opencode', '--json', ...hostArgs]);
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.ok(out.refreshed.includes(target));
    assert.ok(readFileSync(target).equals(readFileSync(join(root, 'skills', 'workflow', 'SKILL.md'))));
    assert.equal(readJson(statePath(project)).setups.opencode.components, undefined);
  });

  test('an empty catalog with recorded components is refused and removes nothing', async () => {
    const { base, project } = sandbox();
    const { config, pluginsDir } = setupOpencodeComponent(project, base);
    const stateBytes = readFileSync(statePath(project));
    const skill = join(base, 'skills', 'workflow', 'SKILL.md');
    const skillBytes = readFileSync(skill);

    await assert.rejects(
      syncHost('opencode', {
        projectPath: project,
        configPath: config,
        pluginsDir,
        entrypoint: join(root, 'dist', 'index.js'),
        dryRun: false,
        catalogLoader: () => [],
      }),
      /component catalog .* is empty/,
    );
    assert.ok(readFileSync(statePath(project)).equals(stateBytes), 'state is untouched');
    assert.ok(readFileSync(skill).equals(skillBytes), 'nothing is removed');
  });

  test('a catalog with only a persona entry is refused when the host records components or files', async () => {
    const { base, project } = sandbox();
    const { config, pluginsDir } = setupOpencodeComponent(project, base);
    const stateBytes = readFileSync(statePath(project));
    const skill = join(base, 'skills', 'workflow', 'SKILL.md');
    const skillBytes = readFileSync(skill);

    await assert.rejects(
      syncHost('opencode', {
        projectPath: project,
        configPath: config,
        pluginsDir,
        entrypoint: join(root, 'dist', 'index.js'),
        dryRun: false,
        catalogLoader: () => [
          {
            id: 'persona/biggz',
            kind: 'persona',
            name: 'biggz',
            description: 'the persona',
            assets: ['personas/biggz.md'],
          },
        ],
      }),
      /host opencode can deliver no file-backed component from the catalog .* but records installed components or files; restore the shipped trees or run gentle-mcp setup opencode/,
    );
    assert.ok(readFileSync(statePath(project)).equals(stateBytes), 'state is untouched');
    assert.ok(readFileSync(skill).equals(skillBytes), 'nothing is removed');
  });

  test('a recorded component with no ledger records is installed, backing up a pre-existing file', async () => {
    const { base, project } = sandbox();
    const { config, pluginsDir, hostArgs } = setupOpencodeComponent(project, base);
    const preexisting = join(base, 'skills', 'testing', 'SKILL.md');
    mkdirSync(dirname(preexisting), { recursive: true });
    writeFileSync(preexisting, 'pre-existing user bytes\n');
    const state = readJson(statePath(project));
    state.setups.opencode.components = ['skill/testing', 'skill/workflow'];
    writeState(project, state);

    const res = runCli(['sync', 'opencode', '--json', ...hostArgs]);
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.ok(out.added.includes(preexisting), 'the missing component is installed');
    assert.ok(readFileSync(preexisting).equals(readFileSync(join(root, 'skills', 'testing', 'SKILL.md'))));
    const newest = (await listBackups('opencode', { configPath: config, pluginsDir }))[0];
    assert.equal(newest.id, out.backupId);
    assert.equal(
      newest.files.find((file) => file.path === preexisting)?.sha256,
      sha256('pre-existing user bytes\n'),
      'the overwritten bytes are restorable',
    );
  });

  test('a failed state save rolls the written files back', async () => {
    const { base, project } = sandbox();
    const { config, pluginsDir } = setupOpencodeComponent(project, base);
    const target = join(base, 'skills', 'workflow', 'SKILL.md');
    const stale = 'stale catalog bytes\n';
    writeFileSync(target, stale);
    const state = readJson(statePath(project));
    state.setups.opencode.installedFiles = state.setups.opencode.installedFiles.map((record: any) =>
      record.path === target ? { ...record, sha256: sha256(stale) } : record,
    );
    writeState(project, state);
    const stateBytes = readFileSync(statePath(project));
    const real = new JsonStateStore();
    const failingStore = {
      load: (rootPath: string) => real.load(rootPath),
      save: () => {
        throw new Error('injected state save failure');
      },
      withLock: <T>(_rootPath: string, fn: () => T) => fn(),
    };

    await assert.rejects(
      syncHost('opencode', {
        projectPath: project,
        configPath: config,
        pluginsDir,
        entrypoint: join(root, 'dist', 'index.js'),
        dryRun: false,
        store: failingStore,
      }),
      /injected state save failure/,
    );
    assert.equal(readFileSync(target, 'utf8'), stale, 'the refresh is rolled back to the previous bytes');
    assert.ok(readFileSync(statePath(project)).equals(stateBytes), 'the failed save leaves state untouched');
  });

  test('a managed backup is kept and named when a rollback cannot restore a path', async () => {
    const { base, project } = sandbox();
    const { config, pluginsDir } = setupOpencodeComponent(project, base);
    const target = join(base, 'skills', 'workflow', 'SKILL.md');
    const stale = 'stale catalog bytes\n';
    writeFileSync(target, stale);
    const state = readJson(statePath(project));
    state.setups.opencode.installedFiles = state.setups.opencode.installedFiles.map((record: any) =>
      record.path === target ? { ...record, sha256: sha256(stale) } : record,
    );
    writeState(project, state);
    const real = new JsonStateStore();
    const sabotagingStore = {
      load: (rootPath: string) => real.load(rootPath),
      save: () => {
        // Make the rollback of this path impossible, then fail the save.
        unlinkSync(target);
        mkdirSync(target);
        throw new Error('injected state save failure');
      },
      withLock: <T>(_rootPath: string, fn: () => T) => fn(),
    };

    let message = '';
    await assert.rejects(
      syncHost('opencode', {
        projectPath: project,
        configPath: config,
        pluginsDir,
        entrypoint: join(root, 'dist', 'index.js'),
        dryRun: false,
        store: sabotagingStore,
      }),
      (error: unknown) => {
        message = error instanceof Error ? error.message : String(error);
        return /managed backup .* kept/.test(message);
      },
    );
    assert.ok(message.includes(target), 'the unrestored path is named');
    const kept = (await listBackups('opencode', { configPath: config, pluginsDir }))[0];
    assert.ok(message.includes(kept.id), 'the kept backup id is reported');
    assert.equal(
      kept.files.find((file) => file.path === target)?.sha256,
      sha256(stale),
      'the kept backup holds the previous bytes',
    );
  });

  test('one failing host does not abort the others and the run exits 1', () => {
    const { base, project } = sandbox();
    setupOpencodeComponent(project, base);
    const piConfig = join(base, 'agent', 'mcp.json');
    assert.equal(runCli(['setup', 'pi', '--project', project, '--config', piConfig, '--component', 'skill/workflow']).status, 0);
    const piSkill = join(base, 'agent', 'skills', 'workflow', 'SKILL.md');
    unlinkSync(piSkill);
    const state = readJson(statePath(project));
    state.setups.opencode.components = ['skill/../../escape', 'skill/workflow'];
    writeState(project, state);

    const res = runCli(['sync', '--json', '--project', project, '--plugins-dir', join(base, 'plugins')]);
    assert.equal(res.status, 1, 'a failed host makes the aggregate exit 1');
    const out = JSON.parse(res.stdout);
    const opencode = out.find((report: any) => report.host === 'opencode');
    const pi = out.find((report: any) => report.host === 'pi');
    assert.ok(opencode.error, 'the corrupt host reports its failure');
    assert.equal(pi.error, undefined);
    assert.ok(pi.refreshed.includes(piSkill), 'the healthy host still synced');
    assert.ok(existsSync(piSkill));
  });

  test('a full setup retires a component that left the catalog, backing up and reporting its unmodified files', async () => {
    const { base, project } = sandbox();
    const config = join(base, 'opencode.json');
    const pluginsDir = join(base, 'plugins');
    assert.equal(runCli(['setup', 'opencode', '--project', project, '--config', config, '--plugins-dir', pluginsDir]).status, 0);
    const testingSkill = join(base, 'skills', 'testing', 'SKILL.md');
    const testingBytes = readFileSync(testingSkill);
    const shrunkCatalog = (repoRoot: string) =>
      loadComponentCatalog({
        skillsRoot: join(repoRoot, 'skills'),
        subagentsRoot: join(repoRoot, 'subagents'),
        commandsRoot: join(repoRoot, 'commands'),
        rootDir: repoRoot,
      }).filter((entry) => entry.id !== 'skill/testing');

    const report = await syncHost('opencode', {
      projectPath: project,
      configPath: config,
      pluginsDir,
      entrypoint: join(root, 'dist', 'index.js'),
      dryRun: false,
      catalogLoader: shrunkCatalog,
    });
    assert.equal(existsSync(testingSkill), false, 'the unmodified file of the vanished component is removed');
    const retired = report.retired.find((entry) => entry.path === testingSkill);
    assert.ok(retired, 'the retired path is reported, never kept silently');
    assert.equal(retired!.backupId, report.backupId, 'the retired entry names the managed backup');
    const state = readJson(statePath(project));
    assert.equal(
      state.setups.opencode.installedFiles.some((entry: any) => entry.path === testingSkill),
      false,
      'the retired record is dropped',
    );
    assert.equal(state.setups.opencode.components, undefined, 'a full install stays undefined');
    const backup = (await listBackups('opencode', { configPath: config, pluginsDir })).find(
      (candidate) => candidate.id === report.backupId,
    );
    assert.equal(backup!.files.find((file) => file.path === testingSkill)?.sha256, sha256(testingBytes));
  });

  test('a full setup keeps a user-modified file of a catalog-dropped component and reports it', async () => {
    const { base, project } = sandbox();
    const config = join(base, 'opencode.json');
    const pluginsDir = join(base, 'plugins');
    assert.equal(runCli(['setup', 'opencode', '--project', project, '--config', config, '--plugins-dir', pluginsDir]).status, 0);
    const testingSkill = join(base, 'skills', 'testing', 'SKILL.md');
    const expectedSha256 = readJson(statePath(project)).setups.opencode.installedFiles.find(
      (entry: any) => entry.path === testingSkill,
    ).sha256;
    writeFileSync(testingSkill, 'user testing bytes\n');
    const shrunkCatalog = (repoRoot: string) =>
      loadComponentCatalog({
        skillsRoot: join(repoRoot, 'skills'),
        subagentsRoot: join(repoRoot, 'subagents'),
        commandsRoot: join(repoRoot, 'commands'),
        rootDir: repoRoot,
      }).filter((entry) => entry.id !== 'skill/testing');

    const report = await syncHost('opencode', {
      projectPath: project,
      configPath: config,
      pluginsDir,
      entrypoint: join(root, 'dist', 'index.js'),
      dryRun: false,
      catalogLoader: shrunkCatalog,
    });
    assert.equal(readFileSync(testingSkill, 'utf8'), 'user testing bytes\n', 'user bytes are never deleted');
    assert.deepEqual(report.retired, [], 'a modified orphan is not retired');
    assert.deepEqual(report.keptModified, [
      { path: testingSkill, expectedSha256, actualSha256: sha256('user testing bytes\n') },
    ]);
    assert.ok(
      readJson(statePath(project)).setups.opencode.installedFiles.some((entry: any) => entry.path === testingSkill),
      'the kept record survives',
    );
  });

  test('a component dropped from the selected list is retired like a catalog drift', async () => {
    const { base, project } = sandbox();
    const { config, pluginsDir, hostArgs } = setupOpencodeComponent(project, base);
    const workflowSkill = join(base, 'skills', 'workflow', 'SKILL.md');
    const workflowBytes = readFileSync(workflowSkill);
    const state = readJson(statePath(project));
    state.setups.opencode.components = ['skill/testing']; // workflow dropped, testing selected
    writeState(project, state);

    const res = runCli(['sync', 'opencode', '--json', ...hostArgs]);
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.equal(existsSync(workflowSkill), false, 'the dropped component’s files are retired');
    assert.ok(out.retired.some((entry: any) => entry.path === workflowSkill && entry.backupId === out.backupId));
    assert.deepEqual(readJson(statePath(project)).setups.opencode.components, ['skill/testing']);
    const backup = (await listBackups('opencode', { configPath: config, pluginsDir })).find(
      (candidate) => candidate.id === out.backupId,
    );
    assert.equal(backup!.files.find((file) => file.path === workflowSkill)?.sha256, sha256(workflowBytes));
  });

  test('an orphaned ledger path outside the owned roots is refused before any write', () => {
    const { base, project } = sandbox();
    const { hostArgs } = setupOpencodeComponent(project, base);
    const outside = join(base, 'outside', 'stray.txt');
    mkdirSync(dirname(outside), { recursive: true });
    writeFileSync(outside, 'stray bytes\n');
    const state = readJson(statePath(project));
    state.setups.opencode.installedFiles.push({ path: outside, sha256: sha256('stray bytes\n') });
    writeState(project, state);
    const stateBytes = readFileSync(statePath(project));

    const res = runCli(['sync', 'opencode', ...hostArgs]);
    assert.equal(res.status, 1, 'an orphan outside the owned roots is refused');
    assert.match(res.stderr, /owned roots/);
    assert.equal(readFileSync(outside, 'utf8'), 'stray bytes\n', 'nothing outside the owned roots is removed');
    assert.ok(readFileSync(statePath(project)).equals(stateBytes), 'a refused sync saves no state');
  });

  test('a managed-block ledger path outside the owned roots is refused before sync reads or unlinks it', () => {
    const { base, project } = sandbox();
    const config = join(base, 'opencode.json');
    const pluginsDir = join(base, 'plugins');
    const hostArgs = ['--project', project, '--config', config, '--plugins-dir', pluginsDir];
    assert.equal(runCli(['setup', 'opencode', ...hostArgs, '--component', 'persona/neutral']).status, 0);
    const instructions = join(base, 'AGENTS.md');
    // A hand-edited ledger: the record claims a managed block outside every
    // owned root. The bytes there are a real block holding the shipped text,
    // so without confinement sync would retire (unlink) this file.
    const outside = join(base, 'outside', 'stray-agents.md');
    mkdirSync(dirname(outside), { recursive: true });
    writeFileSync(outside, readFileSync(instructions));
    const state = readJson(statePath(project));
    state.setups.opencode.installedFiles = state.setups.opencode.installedFiles.map((record: any) =>
      record.kind === 'managed-block' ? { ...record, path: outside } : record,
    );
    state.setups.opencode.components = [];
    writeState(project, state);
    const outsideBytes = readFileSync(outside);
    const stateBytes = readFileSync(statePath(project));

    const res = runCli(['sync', 'opencode', ...hostArgs]);
    assert.equal(res.status, 1, 'a managed-block path outside the owned roots is refused');
    assert.match(res.stderr, /owned roots/);
    assert.ok(readFileSync(outside).equals(outsideBytes), 'the confined-out file is never read, rewritten or removed');
    assert.ok(readFileSync(statePath(project)).equals(stateBytes), 'a refused sync saves no state');
  });
});

// Fake Engram MCP server over stdio: initialize (+ optional failure) and
// tools/list containing mem_save. Lives in a directory with a space so the
// --engram-bin template quoting is exercised.
function writeFakeEngram(base: string, opts: { failInitialize?: boolean } = {}): string {
  const dir = join(base, 'fake engram dir');
  mkdirSync(dir, { recursive: true });
  const fakePath = join(dir, opts.failInitialize ? 'fake-engram-fail.mjs' : 'fake-engram.mjs');
  const initReply = opts.failInitialize
    ? 'process.stdout.write(JSON.stringify({jsonrpc:"2.0",id:msg.id,error:{code:-32000,message:"fake engram initialize failed"}})+"\\n")'
    : 'process.stdout.write(JSON.stringify({jsonrpc:"2.0",id:msg.id,result:{protocolVersion:"2025-06-18",capabilities:{tools:{}},serverInfo:{name:"fake-engram",version:"0.0.0"}}})+"\\n")';
  writeFileSync(fakePath, [
    'import { appendFileSync } from "node:fs";',
    'if (process.argv[2] === "setup") {',
    '  if (process.env.FAKE_ENGRAM_SETUP_LOG) appendFileSync(process.env.FAKE_ENGRAM_SETUP_LOG, process.argv.slice(2).join(" ") + "\\n");',
    '  if (process.env.FAKE_ENGRAM_SETUP_FAIL) { process.stderr.write("fake engram setup failed\\n"); process.exit(3); }',
    '  process.exit(0);',
    '}',
    'let buffer = "";',
    'process.stdin.setEncoding("utf8");',
    'process.stdin.on("data", (chunk) => {',
    '  buffer += chunk;',
    '  let nl = buffer.indexOf("\\n");',
    '  while (nl >= 0) {',
    '    const line = buffer.slice(0, nl).trim(); buffer = buffer.slice(nl + 1);',
    '    if (line) { try { handle(JSON.parse(line)); } catch {} }',
    '    nl = buffer.indexOf("\\n");',
    '  }',
    '});',
    'function handle(msg) {',
    '  if (msg.method === "initialize") { ' + initReply + ' }',
    '  else if (msg.method === "tools/list") { process.stdout.write(JSON.stringify({jsonrpc:"2.0",id:msg.id,result:{tools:[{name:"mem_save"},{name:"mem_search"}]}})+"\\n"); }',
    '  else if (msg.method === "tools/call") { process.stdout.write(JSON.stringify({jsonrpc:"2.0",id:msg.id,result:{content:[{type:"text",text:"{}"}]}})+"\\n"); }',
    '}',
    '',
  ].join('\n'));
  return fakePath;
}

const engramTemplate = (fakePath: string) => `"${process.execPath}" "${fakePath}" mcp`;

// Fake CodeGraph MCP server over stdio: initialize (+ optional failure) and
// tools/list containing codegraph_explore.
function writeFakeCodegraph(base: string, opts: { failInitialize?: boolean; wrongTools?: boolean } = {}): string {
  const fakePath = join(base, opts.failInitialize ? 'fake-codegraph-fail.mjs' : opts.wrongTools ? 'fake-codegraph-wrong.mjs' : 'fake-codegraph.mjs');
  const initReply = opts.failInitialize
    ? 'process.stdout.write(JSON.stringify({jsonrpc:"2.0",id:msg.id,error:{code:-32000,message:"fake codegraph initialize failed"}})+"\\n")'
    : 'process.stdout.write(JSON.stringify({jsonrpc:"2.0",id:msg.id,result:{protocolVersion:"2024-11-05",capabilities:{tools:{}},serverInfo:{name:"codegraph",version:"0.0.0"}}})+"\\n")';
  writeFileSync(fakePath, [
    'let buffer = "";',
    'process.stdin.setEncoding("utf8");',
    'process.stdin.on("data", (chunk) => {',
    '  buffer += chunk;',
    '  let nl = buffer.indexOf("\\n");',
    '  while (nl >= 0) {',
    '    const line = buffer.slice(0, nl).trim(); buffer = buffer.slice(nl + 1);',
    '    if (line) { try { handle(JSON.parse(line)); } catch {} }',
    '    nl = buffer.indexOf("\\n");',
    '  }',
    '});',
    'function handle(msg) {',
    '  if (msg.method === "initialize") { ' + initReply + ' }',
    '  else if (msg.method === "tools/list") { process.stdout.write(JSON.stringify({jsonrpc:"2.0",id:msg.id,result:{tools:[{name:' + (opts.wrongTools ? '"something_else"' : '"codegraph_explore"') + '}]}})+"\\n"); }',
    '}',
    '',
  ].join('\n'));
  return fakePath;
}

const codegraphTemplate = (fakePath: string) => `"${process.execPath}" "${fakePath}" serve --mcp`;

// Fake Context7 HTTP endpoint (Streamable HTTP shape): initialize,
// notifications/initialized, tools/list with resolve-library-id.
async function startFakeContext7(opts: { sseHoldOpen?: boolean } = {}): Promise<{ url: string; close: () => Promise<void> }> {
  const heldResponses = new Set<any>();
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      let msg: any;
      try {
        msg = JSON.parse(body);
      } catch {
        res.writeHead(400).end();
        return;
      }
      if (msg.id === undefined) {
        res.writeHead(202).end();
        return;
      }
      let result: any;
      if (msg.method === 'initialize') {
        result = { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'Context7', version: '0.0.0' } };
      } else if (msg.method === 'tools/list') {
        result = { tools: [{ name: 'resolve-library-id' }, { name: 'query-docs' }] };
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'method not found' } }));
        return;
      }
      if (opts.sseHoldOpen) {
        heldResponses.add(res);
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })}\n\n`);
        return; // stream intentionally stays open; the client must stop at our frame
      }
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
    });
  });
  await new Promise<void>((resolvePromise) => server.listen(0, '127.0.0.1', resolvePromise));
  const address = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
    close: () =>
      new Promise<void>((resolvePromise) => {
        for (const held of heldResponses) held.end();
        server.close(() => resolvePromise());
      }),
  };
}

describe('CLI setup --register-engram (fake Engram through --engram-bin)', () => {
  test('setup claude --register-engram writes both entries in one backup transaction, idempotent on rerun', () => {
    const { base, project } = sandbox();
    const fakePath = writeFakeEngram(base);
    const config = join(base, 'claude.json');
    writeFileSync(config, JSON.stringify({ theme: 'dark', mcpServers: { other: { command: 'other', args: [] } } }, null, 2) + '\n');
    const args = ['setup', 'claude', '--project', project, '--config', config, '--register-engram', '--engram-bin', engramTemplate(fakePath)];

    const first = runCli(args);
    assert.equal(first.status, 0, first.stderr);
    const parsed = readJson(config);
    assert.deepEqual(parsed.mcpServers.other, { command: 'other', args: [] });
    assert.equal(parsed.mcpServers['gentle-mcp'].type, 'stdio');
    assert.deepEqual(parsed.mcpServers.engram, { type: 'stdio', command: process.execPath, args: [fakePath, 'mcp'] });
    assert.equal(backupsFor(config).length, 1, 'both entries must land under a single backup');
    const state = readJson(join(project, '.gentle-mcp', 'state.json'));
    assert.deepEqual(state.setups.claude.engram.command, [process.execPath, fakePath, 'mcp']);
    assert.equal(typeof state.setups.claude.engram.registeredAt, 'string');

    const bytesAfterFirst = readFileSync(config);
    const second = runCli(args);
    assert.equal(second.status, 0, second.stderr);
    assert.ok(readFileSync(config).equals(bytesAfterFirst), 'second engram setup must not rewrite identical config');
    assert.equal(backupsFor(config).length, 1, 'second engram setup must not create another backup');
  });

  test('setup opencode --register-engram writes the local engram entry alongside gentle-mcp', () => {
    const { base, project } = sandbox();
    const fakePath = writeFakeEngram(base);
    const config = join(base, 'opencode.json');
    writeFileSync(config, JSON.stringify({ mcp: { other: { type: 'local', command: ['other'], enabled: true } } }, null, 2) + '\n');
    const res = runCli(['setup', 'opencode', '--project', project, '--config', config, '--plugins-dir', join(base, 'plugins'), '--register-engram', '--engram-bin', engramTemplate(fakePath)]);
    assert.equal(res.status, 0, res.stderr);
    const parsed = readJson(config);
    assert.deepEqual(parsed.mcp.engram, { type: 'local', command: [process.execPath, fakePath, 'mcp'], enabled: true });
    assert.equal(parsed.mcp['gentle-mcp'].type, 'local');
    assert.equal(backupsFor(config).length, 1);
  });

  test('setup pi --register-engram writes bare split entries and runs engram setup pi', () => {
    const { base, project } = sandbox();
    const fakePath = writeFakeEngram(base);
    const setupLog = join(base, 'setup.log');
    const config = join(base, 'mcp.json');
    writeFileSync(config, JSON.stringify({ mcpServers: { other: { command: 'other', args: [] } } }, null, 2) + '\n');
    const res = runCli(
      ['setup', 'pi', '--project', project, '--config', config, '--register-engram', '--engram-bin', engramTemplate(fakePath)],
      { FAKE_ENGRAM_SETUP_LOG: setupLog },
    );
    assert.equal(res.status, 0, res.stderr);
    assert.equal(JSON.parse(res.stdout).engramPluginSetup, true);
    const parsed = readJson(config);
    assert.deepEqual(parsed.mcpServers.other, { command: 'other', args: [] });
    assert.deepEqual(parsed.mcpServers.engram, { command: process.execPath, args: [fakePath, 'mcp'] });
    const gentle = parsed.mcpServers['gentle-mcp'];
    assert.equal(gentle.command, 'node');
    assert.ok(String(gentle.args[0]).replaceAll('\\', '/').endsWith('dist/index.js'));
    assert.equal(backupsFor(config).length, 1, 'both pi entries must land under a single backup');
    assert.equal(readFileSync(setupLog, 'utf8'), 'setup pi\n', 'engram setup must run for the pi agent token');
    const state = readJson(join(project, '.gentle-mcp', 'state.json'));
    assert.deepEqual(state.setups.pi.engram.command, [process.execPath, fakePath, 'mcp']);
    assert.deepEqual(state.setups.pi.engram.pluginSetupCommand, [process.execPath, fakePath, 'setup', 'pi']);
    assert.equal(typeof state.setups.pi.engram.pluginSetupAt, 'string');
  });

  test('uninstall removes the engram entry only when state recorded it for that host', () => {
    // Recorded: setup registered engram, uninstall removes both entries.
    const a = sandbox();
    const fakePath = writeFakeEngram(a.base);
    const configA = join(a.base, 'claude.json');
    writeFileSync(configA, '{"mcpServers":{}}\n');
    assert.equal(runCli(['setup', 'claude', '--project', a.project, '--config', configA, '--register-engram', '--engram-bin', engramTemplate(fakePath)]).status, 0);
    const unA = runCli(['uninstall', 'claude', '--project', a.project, '--config', configA]);
    assert.equal(unA.status, 0, unA.stderr);
    const parsedA = readJson(configA);
    assert.equal(parsedA.mcpServers.engram, undefined, 'recorded engram entry must be removed on uninstall');
    assert.equal(parsedA.mcpServers['gentle-mcp'], undefined);
    assert.equal(JSON.parse(unA.stdout).engramRemoved, true, 'a recorded engram entry deleted by this uninstall must report engramRemoved=true');
    assert.equal(readJson(join(a.project, '.gentle-mcp', 'state.json')).setups.claude, undefined);

    // Not recorded: a hand-added engram entry survives uninstall untouched.
    const b = sandbox();
    const configB = join(b.base, 'claude.json');
    writeFileSync(configB, '{"mcpServers":{}}\n');
    assert.equal(runCli(['setup', 'claude', '--project', b.project, '--config', configB]).status, 0);
    const withManual = readJson(configB);
    withManual.mcpServers.engram = { type: 'stdio', command: 'someone-elses-engram', args: ['mcp'] };
    writeFileSync(configB, JSON.stringify(withManual, null, 2) + '\n');
    assert.equal(runCli(['uninstall', 'claude', '--project', b.project, '--config', configB]).status, 0);
    const parsedB = readJson(configB);
    assert.deepEqual(parsedB.mcpServers.engram, { type: 'stdio', command: 'someone-elses-engram', args: ['mcp'] }, 'unrecorded engram entry must survive uninstall');
    assert.equal(parsedB.mcpServers['gentle-mcp'], undefined);
  });

  test('uninstall reports engramRemoved=false when a hand-added engram entry survives (no state record)', () => {
    const { base, project } = sandbox();
    const config = join(base, 'claude.json');
    writeFileSync(config, '{"mcpServers":{}}\n');
    assert.equal(runCli(['setup', 'claude', '--project', project, '--config', config]).status, 0);
    const withManual = readJson(config);
    withManual.mcpServers.engram = { type: 'stdio', command: 'someone-elses-engram', args: ['mcp'] };
    writeFileSync(config, JSON.stringify(withManual, null, 2) + '\n');
    const res = runCli(['uninstall', 'claude', '--project', project, '--config', config]);
    assert.equal(res.status, 0, res.stderr);
    const result = JSON.parse(res.stdout);
    assert.equal(result.engramRemoved, false, 'engramRemoved must stay false when the surviving entry was never recorded as ours');
    assert.deepEqual(readJson(config).mcpServers.engram, { type: 'stdio', command: 'someone-elses-engram', args: ['mcp'] });
  });

  test('dry-run uninstall reports engramRemoved=false and removes nothing, even for a recorded engram entry', () => {
    const { base, project } = sandbox();
    const fakePath = writeFakeEngram(base);
    const config = join(base, 'claude.json');
    writeFileSync(config, '{"mcpServers":{}}\n');
    assert.equal(runCli(['setup', 'claude', '--project', project, '--config', config, '--register-engram', '--engram-bin', engramTemplate(fakePath)]).status, 0);
    const before = readFileSync(config, 'utf8');
    const res = runCli(['uninstall', 'claude', '--project', project, '--config', config, '--dry-run']);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(JSON.parse(res.stdout).engramRemoved, false, 'dry-run deletes nothing, so engramRemoved must be false');
    assert.equal(readFileSync(config, 'utf8'), before, 'dry-run uninstall must not rewrite the config');
    assert.ok(readJson(join(project, '.gentle-mcp', 'state.json')).setups.claude.engram, 'dry-run uninstall must keep the engram record');
  });

  test('plain re-setup without --register-engram preserves the recorded engram ownership, and uninstall then removes both entries', () => {
    const { base, project } = sandbox();
    const fakePath = writeFakeEngram(base);
    const config = join(base, 'claude.json');
    writeFileSync(config, '{"mcpServers":{}}\n');
    assert.equal(runCli(['setup', 'claude', '--project', project, '--config', config, '--register-engram', '--engram-bin', engramTemplate(fakePath)]).status, 0);
    const recorded = readJson(join(project, '.gentle-mcp', 'state.json')).setups.claude.engram;
    assert.deepEqual(recorded.command, [process.execPath, fakePath, 'mcp']);

    const plain = runCli(['setup', 'claude', '--project', project, '--config', config]);
    assert.equal(plain.status, 0, plain.stderr);
    const afterPlain = readJson(join(project, '.gentle-mcp', 'state.json'));
    assert.deepEqual(afterPlain.setups.claude.engram, recorded, 'plain setup must neither register nor unregister Engram: the recorded ownership survives');
    assert.deepEqual(readJson(config).mcpServers.engram, { type: 'stdio', command: process.execPath, args: [fakePath, 'mcp'] }, 'plain setup must leave the config engram entry in place');

    const un = runCli(['uninstall', 'claude', '--project', project, '--config', config]);
    assert.equal(un.status, 0, un.stderr);
    assert.equal(JSON.parse(un.stdout).engramRemoved, true);
    const parsed = readJson(config);
    assert.equal(parsed.mcpServers.engram, undefined, 'uninstall after plain re-setup must still remove the recorded engram entry');
    assert.equal(parsed.mcpServers['gentle-mcp'], undefined);
    assert.equal(readJson(join(project, '.gentle-mcp', 'state.json')).setups.claude, undefined);
  });

  test('a fake engram failing initialize rolls the config bytes back and records nothing', () => {
    const { base, project } = sandbox();
    const fakePath = writeFakeEngram(base, { failInitialize: true });
    const config = join(base, 'claude.json');
    const original = JSON.stringify({ theme: 'dark', mcpServers: { other: { command: 'other' } } }, null, 2) + '\n';
    writeFileSync(config, original);
    const res = runCli(['setup', 'claude', '--project', project, '--config', config, '--register-engram', '--engram-bin', engramTemplate(fakePath)]);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /^gentle-mcp: /m);
    assert.equal(readFileSync(config, 'utf8'), original, 'failed engram verification must restore the original config bytes');
    assert.equal(existsSync(join(project, '.gentle-mcp', 'state.json')), false, 'no state may be recorded after engram verify failure');
  });

  test('an unresolvable --engram-bin errors BEFORE any write: config untouched, no backup, no state', () => {
    const { base, project } = sandbox();
    const config = join(base, 'claude.json');
    const original = JSON.stringify({ mcpServers: { other: { command: 'other' } } }, null, 2) + '\n';
    writeFileSync(config, original);
    const bogus = join(base, 'no-such-dir', 'no-such-engram.exe');
    const res = runCli(['setup', 'claude', '--project', project, '--config', config, '--register-engram', '--engram-bin', `"${bogus}" mcp`]);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /engram binary not found/);
    assert.equal(readFileSync(config, 'utf8'), original);
    assert.equal(backupsFor(config).length, 0, 'unresolvable engram must fail before the backup is taken');
    assert.equal(existsSync(join(project, '.gentle-mcp', 'state.json')), false);
  });

  test('dry-run with --register-engram plans both entries and writes nothing', () => {
    const { base, project } = sandbox();
    const fakePath = writeFakeEngram(base);
    const config = join(base, 'claude.json');
    const original = '{"mcpServers":{}}\n';
    writeFileSync(config, original);
    const res = runCli(['setup', 'claude', '--project', project, '--config', config, '--register-engram', '--engram-bin', engramTemplate(fakePath), '--dry-run']);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(readFileSync(config, 'utf8'), original);
    assert.equal(backupsFor(config).length, 0);
    assert.equal(existsSync(join(project, '.gentle-mcp', 'state.json')), false);
  });

  test('a state-save failure after writes rolls back config, plugin and skills (setup transaction is all-or-nothing)', async () => {
    const { base, project } = sandbox();
    const fakePath = writeFakeEngram(base);
    const configDir = join(base, 'opencode');
    mkdirSync(configDir, { recursive: true });
    const config = join(configDir, 'opencode.json');
    const original = JSON.stringify({ theme: 'dark', mcp: { other: { type: 'local', command: ['other'], enabled: true } } }, null, 2) + '\n';
    writeFileSync(config, original);
    const pluginsDir = join(base, 'plugins');
    const real = new JsonStateStore();
    const failingStore = {
      load: (root: string) => real.load(root),
      save: () => {
        throw new Error('simulated state save failure');
      },
    };
    await assert.rejects(
      setupHost('opencode', {
        projectPath: project,
        configPath: config,
        pluginsDir,
        entrypoint: join(root, 'dist', 'index.js'),
        dryRun: false,
        registerEngram: true,
        engramCommand: [process.execPath, fakePath, 'mcp'],
        store: failingStore,
      }),
      /simulated state save failure/,
    );
    assert.equal(readFileSync(config, 'utf8'), original, 'config bytes must be restored when the state save fails');
    assert.equal(existsSync(join(pluginsDir, 'gentle-mcp.ts')), false, 'copied plugin must be rolled back');
    assert.equal(existsSync(join(configDir, 'skills', 'workflow', 'SKILL.md')), false, 'copied skills must be rolled back');
    assert.equal(existsSync(join(project, '.gentle-mcp', 'state.json')), false, 'no state record may survive the failed transaction');
  });

  test('setup verifies an Engram entry given as a .cmd shim on Windows', { skip: process.platform !== 'win32' }, async () => {
    const { base, project } = sandbox();
    const fakePath = writeFakeEngram(base);
    const shimPath = join(dirname(fakePath), 'fake-engram.cmd');
    writeFileSync(shimPath, `@echo off\r\n"${process.execPath}" "${fakePath}" %*\r\n`);
    const config = join(base, 'claude.json');
    writeFileSync(config, '{"mcpServers":{}}\n');
    const result = await setupHost('claude', {
      projectPath: project,
      configPath: config,
      entrypoint: join(root, 'dist', 'index.js'),
      dryRun: false,
      registerEngram: true,
      engramCommand: [shimPath, 'mcp'],
    });
    assert.equal(result.changed, true);
    assert.deepEqual(readJson(config).mcpServers.engram, { type: 'stdio', command: shimPath, args: ['mcp'] });
    assert.ok(readJson(join(project, '.gentle-mcp', 'state.json')).setups.claude.engram, 'shim-registered engram must be recorded');
  });

  test('setup verifies a bare-name Engram shim resolved through PATH on Windows', { skip: process.platform !== 'win32' }, async () => {
    const { base, project } = sandbox();
    const fakePath = writeFakeEngram(base);
    const shimDir = join(base, 'shim bin');
    mkdirSync(shimDir, { recursive: true });
    writeFileSync(join(shimDir, 'engram.cmd'), `@echo off\r\n"${process.execPath}" "${fakePath}" %*\r\n`);
    const config = join(base, 'claude.json');
    writeFileSync(config, '{"mcpServers":{}}\n');
    const previousPath = process.env.PATH;
    process.env.PATH = `${shimDir};${previousPath ?? ''}`;
    try {
      const result = await setupHost('claude', {
        projectPath: project,
        configPath: config,
        entrypoint: join(root, 'dist', 'index.js'),
        dryRun: false,
        registerEngram: true,
        engramCommand: ['engram', 'mcp'],
      });
      assert.equal(result.changed, true);
      assert.ok(readJson(join(project, '.gentle-mcp', 'state.json')).setups.claude.engram, 'bare-name shim registration must be recorded');
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
    }
  });

  test('setup verifies a .cmd shim under a path containing a cmd metacharacter', { skip: process.platform !== 'win32' }, async () => {
    const { base, project } = sandbox();
    const fakePath = writeFakeEngram(base);
    const shimDir = join(base, 'a&b');
    mkdirSync(shimDir, { recursive: true });
    const shimPath = join(shimDir, 'engram.cmd');
    writeFileSync(shimPath, `@echo off\r\n"${process.execPath}" "${fakePath}" %*\r\n`);
    const config = join(base, 'claude.json');
    writeFileSync(config, '{"mcpServers":{}}\n');
    const result = await setupHost('claude', {
      projectPath: project,
      configPath: config,
      entrypoint: join(root, 'dist', 'index.js'),
      dryRun: false,
      registerEngram: true,
      engramCommand: [shimPath, 'mcp'],
    });
    assert.equal(result.changed, true);
  });

  test('a plugin-write failure during setup rolls the config back and records no state', async () => {
    const { base, project } = sandbox();
    const configDir = join(base, 'opencode');
    mkdirSync(configDir, { recursive: true });
    const config = join(configDir, 'opencode.json');
    const original = JSON.stringify({ theme: 'dark', mcp: {} }, null, 2) + '\n';
    writeFileSync(config, original);
    const pluginsFile = join(base, 'plugins-is-a-file');
    writeFileSync(pluginsFile, 'not a directory\n');
    await assert.rejects(
      setupHost('opencode', {
        projectPath: project,
        configPath: config,
        pluginsDir: pluginsFile,
        entrypoint: join(root, 'dist', 'index.js'),
        dryRun: false,
      }),
    );
    assert.equal(readFileSync(config, 'utf8'), original, 'config must be restored when a later write fails');
    assert.equal(existsSync(join(project, '.gentle-mcp', 'state.json')), false, 'no state may be recorded after a write failure');
  });

  test('a state-save failure during uninstall rolls config, plugin and skills back', async () => {
    const { base, project } = sandbox();
    const configDir = join(base, 'opencode');
    mkdirSync(configDir, { recursive: true });
    const config = join(configDir, 'opencode.json');
    const pluginsDir = join(base, 'plugins');
    writeFileSync(config, '{"mcp":{}}\n');
    assert.equal(runCli(['setup', 'opencode', '--project', project, '--config', config, '--plugins-dir', pluginsDir]).status, 0);
    const configAfterSetup = readFileSync(config, 'utf8');
    const pluginBytes = readFileSync(join(pluginsDir, 'gentle-mcp.ts'), 'utf8');
    const skillBytes = readFileSync(join(configDir, 'skills', 'workflow', 'SKILL.md'), 'utf8');
    const real = new JsonStateStore();
    const failingStore = {
      load: (rootPath: string) => real.load(rootPath),
      save: () => {
        throw new Error('simulated uninstall save failure');
      },
    };
    await assert.rejects(
      uninstallHost('opencode', {
        projectPath: project,
        configPath: config,
        pluginsDir,
        entrypoint: join(root, 'dist', 'index.js'),
        dryRun: false,
        store: failingStore,
      }),
      /simulated uninstall save failure/,
    );
    assert.equal(readFileSync(config, 'utf8'), configAfterSetup, 'config entries must be restored after uninstall save failure');
    assert.equal(readFileSync(join(pluginsDir, 'gentle-mcp.ts'), 'utf8'), pluginBytes, 'plugin file must be restored');
    assert.equal(readFileSync(join(configDir, 'skills', 'workflow', 'SKILL.md'), 'utf8'), skillBytes, 'skill files must be restored');
    assert.ok(readJson(join(project, '.gentle-mcp', 'state.json')).setups.opencode, 'prior state record must remain intact');
  });

  test('setup --register-engram also runs engram setup for the host plugin and records it', () => {
    const { base, project } = sandbox();
    const fakePath = writeFakeEngram(base);
    const setupLog = join(base, 'setup.log');
    const config = join(base, 'claude.json');
    writeFileSync(config, '{"mcpServers":{}}\n');
    process.env.FAKE_ENGRAM_SETUP_LOG = setupLog;
    try {
      const res = runCli(['setup', 'claude', '--project', project, '--config', config, '--register-engram', '--engram-bin', engramTemplate(fakePath)]);
      assert.equal(res.status, 0, res.stderr);
      assert.equal(JSON.parse(res.stdout).engramPluginSetup, true);
    } finally {
      delete process.env.FAKE_ENGRAM_SETUP_LOG;
    }
    assert.equal(readFileSync(setupLog, 'utf8'), 'setup claude-code\n', 'engram setup must run for the claude-code agent');
    const engram = readJson(join(project, '.gentle-mcp', 'state.json')).setups.claude.engram;
    assert.equal(typeof engram.pluginSetupAt, 'string');
    assert.deepEqual(engram.pluginSetupCommand, [process.execPath, fakePath, 'setup', 'claude-code']);
    const state = readJson(join(project, '.gentle-mcp', 'state.json'));
    assert.throws(
      () => parseProjectState({ ...state, setups: { claude: { ...state.setups.claude, engram: { ...engram, pluginSetupCommand: 'x' } } } }),
      /pluginSetupCommand/,
    );
  });

  test('a failing engram plugin setup rolls back the whole setup transaction', () => {
    const { base, project } = sandbox();
    const fakePath = writeFakeEngram(base);
    const config = join(base, 'claude.json');
    const original = '{"mcpServers":{"other":{"command":"other"}}}\n';
    writeFileSync(config, original);
    process.env.FAKE_ENGRAM_SETUP_FAIL = '1';
    try {
      const res = runCli(['setup', 'claude', '--project', project, '--config', config, '--register-engram', '--engram-bin', engramTemplate(fakePath)]);
      assert.equal(res.status, 1);
      assert.match(res.stderr, /engram plugin setup failed/);
    } finally {
      delete process.env.FAKE_ENGRAM_SETUP_FAIL;
    }
    assert.equal(readFileSync(config, 'utf8'), original, 'config must be restored when engram plugin setup fails');
    assert.equal(existsSync(join(project, '.gentle-mcp', 'state.json')), false, 'no state may be recorded after plugin setup failure');
  });

  test('--skip-engram-plugin registers only the MCP entry and records no plugin setup', () => {
    const { base, project } = sandbox();
    const fakePath = writeFakeEngram(base);
    const setupLog = join(base, 'setup.log');
    const config = join(base, 'claude.json');
    writeFileSync(config, '{"mcpServers":{}}\n');
    process.env.FAKE_ENGRAM_SETUP_LOG = setupLog;
    try {
      const res = runCli(['setup', 'claude', '--project', project, '--config', config, '--register-engram', '--skip-engram-plugin', '--engram-bin', engramTemplate(fakePath)]);
      assert.equal(res.status, 0, res.stderr);
      assert.equal(JSON.parse(res.stdout).engramPluginSetup, false);
    } finally {
      delete process.env.FAKE_ENGRAM_SETUP_LOG;
    }
    assert.equal(existsSync(setupLog), false, 'engram setup must not run when skipped');
    const engram = readJson(join(project, '.gentle-mcp', 'state.json')).setups.claude.engram;
    assert.deepEqual(engram.command, [process.execPath, fakePath, 'mcp']);
    assert.equal(engram.pluginSetupAt, undefined);
  });

  test('setup --register-codegraph registers the stdio entry and records it in state', () => {
    const { base, project } = sandbox();
    const fakePath = writeFakeCodegraph(base);
    const config = join(base, 'claude.json');
    writeFileSync(config, '{"mcpServers":{}}\n');
    const res = runCli(['setup', 'claude', '--project', project, '--config', config, '--register-codegraph', '--codegraph-bin', codegraphTemplate(fakePath)]);
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(readJson(config).mcpServers.codegraph, { type: 'stdio', command: process.execPath, args: [fakePath, 'serve', '--mcp'] });
    const record = readJson(join(project, '.gentle-mcp', 'state.json')).setups.claude.codegraph;
    assert.deepEqual(record.command, [process.execPath, fakePath, 'serve', '--mcp']);
    assert.equal(typeof record.registeredAt, 'string');
  });

  test('a failing codegraph initialize rolls the whole setup back', () => {
    const { base, project } = sandbox();
    const fakePath = writeFakeCodegraph(base, { failInitialize: true });
    const config = join(base, 'claude.json');
    const original = '{"mcpServers":{"other":{"command":"other"}}}\n';
    writeFileSync(config, original);
    const res = runCli(['setup', 'claude', '--project', project, '--config', config, '--register-codegraph', '--codegraph-bin', codegraphTemplate(fakePath)]);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /codegraph verification failed/);
    assert.equal(readFileSync(config, 'utf8'), original);
    assert.equal(existsSync(join(project, '.gentle-mcp', 'state.json')), false);
  });

  test('setup --register-context7 registers the remote entry on both hosts and records it', async () => {
    const fake = await startFakeContext7();
    try {
      const a = sandbox();
      const configA = join(a.base, 'claude.json');
      writeFileSync(configA, '{"mcpServers":{}}\n');
      const resA = await runCliAsync(['setup', 'claude', '--project', a.project, '--config', configA, '--register-context7', '--context7-url', fake.url]);
      assert.equal(resA.status, 0, resA.stderr);
      assert.deepEqual(readJson(configA).mcpServers.context7, { type: 'http', url: fake.url });
      assert.equal(readJson(join(a.project, '.gentle-mcp', 'state.json')).setups.claude.context7.url, fake.url);

      const b = sandbox();
      const configB = join(b.base, 'opencode.json');
      writeFileSync(configB, '{"mcp":{}}\n');
      const resB = await runCliAsync(['setup', 'opencode', '--project', b.project, '--config', configB, '--plugins-dir', join(b.base, 'plugins'), '--register-context7', '--context7-url', fake.url]);
      assert.equal(resB.status, 0, resB.stderr);
      assert.deepEqual(readJson(configB).mcp.context7, { type: 'remote', url: fake.url, enabled: true });
    } finally {
      await fake.close();
    }
  });

  test('an unreachable context7 url rolls the config back and records nothing', () => {
    const { base, project } = sandbox();
    const config = join(base, 'claude.json');
    const original = '{"mcpServers":{}}\n';
    writeFileSync(config, original);
    const res = runCli(['setup', 'claude', '--project', project, '--config', config, '--register-context7', '--context7-url', 'http://127.0.0.1:1/mcp']);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /^gentle-mcp: /m);
    assert.equal(readFileSync(config, 'utf8'), original);
    assert.equal(existsSync(join(project, '.gentle-mcp', 'state.json')), false);
  });

  test('uninstall removes recorded codegraph/context7 entries and keeps hand-added ones', async () => {
    const fake = await startFakeContext7();
    try {
      const a = sandbox();
      const fakePath = writeFakeCodegraph(a.base);
      const configA = join(a.base, 'claude.json');
      writeFileSync(configA, '{"mcpServers":{}}\n');
      assert.equal(
        (await runCliAsync(['setup', 'claude', '--project', a.project, '--config', configA, '--register-codegraph', '--codegraph-bin', codegraphTemplate(fakePath), '--register-context7', '--context7-url', fake.url])).status,
        0,
      );
      const unA = runCli(['uninstall', 'claude', '--project', a.project, '--config', configA]);
      assert.equal(unA.status, 0, unA.stderr);
      const outA = JSON.parse(unA.stdout);
      assert.equal(outA.codegraphRemoved, true);
      assert.equal(outA.context7Removed, true);
      const parsedA = readJson(configA);
      assert.equal(parsedA.mcpServers.codegraph, undefined);
      assert.equal(parsedA.mcpServers.context7, undefined);

      const b = sandbox();
      const configB = join(b.base, 'claude.json');
      writeFileSync(configB, '{"mcpServers":{}}\n');
      assert.equal(runCli(['setup', 'claude', '--project', b.project, '--config', configB]).status, 0);
      const withManual = readJson(configB);
      withManual.mcpServers.context7 = { type: 'http', url: 'https://example.invalid/mcp' };
      withManual.mcpServers.codegraph = { type: 'stdio', command: 'someone-elses-codegraph', args: ['serve'] };
      writeFileSync(configB, JSON.stringify(withManual, null, 2) + '\n');
      const unB = runCli(['uninstall', 'claude', '--project', b.project, '--config', configB]);
      assert.equal(unB.status, 0, unB.stderr);
      const outB = JSON.parse(unB.stdout);
      assert.equal(outB.codegraphRemoved, false);
      assert.equal(outB.context7Removed, false);
      assert.deepEqual(readJson(configB).mcpServers.context7, { type: 'http', url: 'https://example.invalid/mcp' });
      assert.deepEqual(readJson(configB).mcpServers.codegraph, { type: 'stdio', command: 'someone-elses-codegraph', args: ['serve'] });
    } finally {
      await fake.close();
    }
  });

  test('dry-run with --register-codegraph/--register-context7 plans both and writes nothing', async () => {
    const fake = await startFakeContext7();
    try {
      const { base, project } = sandbox();
      const fakePath = writeFakeCodegraph(base);
      const config = join(base, 'claude.json');
      const original = '{"mcpServers":{}}\n';
      writeFileSync(config, original);
      const res = runCli(['setup', 'claude', '--project', project, '--config', config, '--register-codegraph', '--codegraph-bin', codegraphTemplate(fakePath), '--register-context7', '--context7-url', fake.url, '--dry-run']);
      assert.equal(res.status, 0, res.stderr);
      const planned = JSON.parse(res.stdout);
      assert.equal(planned.changed, true, 'dry-run must report the planned change');
      assert.deepEqual(planned.codegraphCommand, [process.execPath, fakePath, 'serve', '--mcp']);
      assert.equal(planned.context7Url, fake.url);
      assert.equal(readFileSync(config, 'utf8'), original);
      assert.equal(backupsFor(config).length, 0);
      assert.equal(existsSync(join(project, '.gentle-mcp', 'state.json')), false);
    } finally {
      await fake.close();
    }
  });

  test('persisted external-server records roundtrip and malformed ones reject', () => {
    const state = initialState('/work/p', '2026-01-01T00:00:00.000Z');
    const record = {
      configPath: '/x.json',
      entrypoint: '/dist/index.js',
      registeredAt: '2026-01-01T00:00:00.000Z',
      codegraph: { command: ['codegraph', 'serve', '--mcp'], registeredAt: '2026-01-01T00:00:00.000Z' },
      context7: { url: 'https://mcp.context7.com/mcp', registeredAt: '2026-01-01T00:00:00.000Z' },
    };
    const parsed = parseProjectState({ ...state, setups: { claude: record } });
    assert.deepEqual(parsed.setups.claude?.codegraph, record.codegraph);
    assert.deepEqual(parsed.setups.claude?.context7, record.context7);
    assert.throws(
      () => parseProjectState({ ...state, setups: { claude: { ...record, context7: { command: [], registeredAt: 'x' } } } }),
      /context7\.command/,
    );
    assert.throws(
      () => parseProjectState({ ...state, setups: { claude: { ...record, codegraph: { url: 'ftp://x', registeredAt: 'x' } } } }),
      /codegraph\.url/,
    );
    assert.throws(
      () =>
        parseProjectState({
          ...state,
          setups: { claude: { ...record, codegraph: { ...record.codegraph, extra: 1 }, context7: record.context7 } },
          reviews: [
            {
              id: 'r-dup',
              baseRef: 'HEAD',
              diffSha256: 'a'.repeat(64),
              filesChanged: ['x.txt'],
              frozenFiles: [
                { path: 'x.txt', sha256: 'b'.repeat(64), size: 1, lineCount: 1 },
                { path: 'x.txt', sha256: 'b'.repeat(64), size: 1, lineCount: 1 },
              ],
              findings: [],
              status: 'capturing',
              createdAt: '2026-01-01T00:00:00.000Z',
              updatedAt: '2026-01-01T00:00:00.000Z',
            },
          ],
        }),
      /duplicate frozen file path/,
    );
    assert.throws(
      () =>
        parseProjectState({
          ...state,
          reviews: [
            {
              id: 'r-bad-evidence',
              baseRef: 'HEAD',
              diffSha256: 'a'.repeat(64),
              filesChanged: ['x.txt'],
              frozenFiles: [{ path: 'x.txt', sha256: 'b'.repeat(64), size: 1, lineCount: 1 }],
              findings: [],
              status: 'capturing',
              createdAt: '2026-01-01T00:00:00.000Z',
              updatedAt: '2026-01-01T00:00:00.000Z',
              evidence: [
                {
                  seq: 0,
                  kind: 'started',
                  at: '2026-01-01T00:00:00.000Z',
                  prevHash: '0'.repeat(64),
                  hash: 'not-a-hash',
                  diffSha256: 'a'.repeat(64),
                },
              ],
            },
          ],
        }),
      /reviews\[0\]\.evidence\[0\]\.hash/,
    );
    const correctingReview = {
      id: 'r-correcting',
      baseRef: 'HEAD',
      diffSha256: 'a'.repeat(64),
      filesChanged: ['x.txt'],
      frozenFiles: [{ path: 'x.txt', sha256: 'b'.repeat(64), size: 1, lineCount: 1 }],
      findings: [],
      status: 'correcting',
      verdict: 'changes_requested',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    assert.equal(parseProjectState({ ...state, reviews: [correctingReview] }).reviews[0].status, 'correcting');
    assert.throws(
      () =>
        parseProjectState({
          ...state,
          reviews: [
            {
              ...correctingReview,
              risk: { tier: 'medium', reasons: ['source code'], requiredLenses: ['risk', 'readability'] },
            },
          ],
        }),
      /risk\.requiredLenses does not match the tier/,
    );
    assert.throws(
      () =>
        parseProjectState({
          ...state,
          reviews: [
            {
              ...correctingReview,
              risk: { tier: 'medium', reasons: ['source code', 'auth path'], requiredLenses: ['risk'] },
            },
          ],
        }),
      /risk\.reasons must be sorted and unique/,
    );
    assert.throws(
      () =>
        parseProjectState({
          ...state,
          reviews: [
            {
              ...correctingReview,
              frozenFiles: [{ ...correctingReview.frozenFiles[0], binary: 'yes' }],
            },
          ],
        }),
      /binary must be a boolean/,
    );
    assert.throws(
      () =>
        parseProjectState({
          ...state,
          reviews: [
            {
              ...correctingReview,
              evidence: [],
              risk: { tier: 'medium', reasons: ['source code'], requiredLenses: ['risk'] },
            },
          ],
        }),
      /risk requires an evidence chain/,
    );
    const { verdict: _correctingVerdict, ...correctingWithoutVerdict } = correctingReview;
    assert.throws(
      () => parseProjectState({ ...state, reviews: [correctingWithoutVerdict] }),
      /correcting review must carry the changes_requested verdict/,
    );
    assert.throws(
      () => parseProjectState({ ...state, reviews: [{ ...correctingReview, verdict: 'approved' }] }),
      /correcting review must carry the changes_requested verdict/,
    );
  });

  test('a codegraph server without codegraph_* tools fails verification and rolls back', () => {
    const { base, project } = sandbox();
    const fakePath = writeFakeCodegraph(base, { wrongTools: true });
    const config = join(base, 'claude.json');
    const original = '{"mcpServers":{}}\n';
    writeFileSync(config, original);
    const res = runCli(['setup', 'claude', '--project', project, '--config', config, '--register-codegraph', '--codegraph-bin', codegraphTemplate(fakePath)]);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /codegraph verification failed/);
    assert.equal(readFileSync(config, 'utf8'), original);
    assert.equal(existsSync(join(project, '.gentle-mcp', 'state.json')), false);
  });

  test('context7 verification stops at the SSE frame instead of waiting for stream close', async () => {
    const fake = await startFakeContext7({ sseHoldOpen: true });
    try {
      const { base, project } = sandbox();
      const config = join(base, 'claude.json');
      writeFileSync(config, '{"mcpServers":{}}\n');
      const startedAt = Date.now();
      const res = await runCliAsync(['setup', 'claude', '--project', project, '--config', config, '--register-context7', '--context7-url', fake.url]);
      assert.equal(res.status, 0, res.stderr);
      assert.ok(Date.now() - startedAt < 10_000, 'SSE verification must resolve at the frame, not at stream close');
      assert.deepEqual(readJson(config).mcpServers.context7, { type: 'http', url: fake.url });
    } finally {
      await fake.close();
    }
  });
});

describe('CLI gate command', () => {
  // Git project with one committed file, driven through the real git binary
  // (sync, so the temp project is ready before any assertion).
  const git = (cwd: string, ...args: string[]) => {
    const res = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 60_000 });
    assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
    return String(res.stdout ?? '').trim();
  };
  function tempGitProject() {
    const { base, project } = sandbox();
    git(project, 'init', '-q');
    git(project, 'config', 'user.email', 'test@gentle-mcp.local');
    git(project, 'config', 'user.name', 'gentle-mcp test');
    git(project, 'config', 'commit.gpgsign', 'false');
    writeFileSync(join(project, 'app.txt'), 'v1\n');
    git(project, 'add', '.');
    git(project, 'commit', '-q', '-m', 'initial');
    writeFileSync(join(project, 'app.txt'), 'v2\n');
    return { base, project };
  }

  // Build one genuine acknowledged review for the project's CURRENT diff
  // through the domain API, so coverage's evidence/manifest/receipt checks all
  // verify against real bytes instead of hand-written state.
  async function approvedReview(project: string, baseRef?: string): Promise<string> {
    const captured = await captureDiff(project, baseRef);
    let review = createReview({
      id: 'r-gate',
      baseRef: captured.baseRef,
      diffSha256: captured.diffSha256,
      filesChanged: captured.filesChanged,
      frozenFiles: captured.frozenFiles,
      now: '2026-01-01T00:00:00.000Z',
    });
    for (const lens of REVIEW_LENSES) {
      review = captureFinding(review, { lens, severity: 'suggestion', message: `${lens} ok` }, '2026-01-01T00:00:01.000Z');
    }
    review = sealReview(review, '2026-01-01T00:00:02.000Z');
    review = acknowledgeReview(review, { now: '2026-01-01T00:00:03.000Z' });
    new JsonStateStore().save(project, withReviews(initialState(project, '2026-01-01T00:00:00.000Z'), [review]));
    return review.id;
  }

  test('gate reports not covered with exit 1 when the project has no review state', () => {
    const { project } = tempGitProject();
    const res = runCli(['gate', '--project', project]);
    assert.equal(res.status, 1, res.stderr);
    assert.match(res.stdout, /not covered/);
    assert.match(res.stdout, /run a review/);
  });

  test('gate exits 0 and names the review, receipt and lineage when an approved receipt covers the diff', async () => {
    const { project } = tempGitProject();
    const reviewId = await approvedReview(project);
    const res = runCli(['gate', '--project', project]);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, new RegExp(`covered by ${reviewId}`));
    assert.match(res.stdout, /receipt [0-9a-f]{64}/);
    assert.match(res.stdout, new RegExp(`lineage ${reviewId}`));
  });

  test('gate human output omits the receipt segment for a legacy acknowledged review without one', async () => {
    // A covered review normally carries a receipt, but coverage also accepts a
    // legacy acknowledged review whose evidence chain verifies. The human line
    // must then stay truthful: name the lineage, never a receipt it does not have.
    const { project } = tempGitProject();
    await approvedReview(project);
    const store = new JsonStateStore();
    const state = store.load(project);
    assert.ok(state !== null);
    store.save(project, {
      ...state,
      reviews: state.reviews.map(({ receipt: _receipt, ...legacy }) => legacy),
    });
    const res = runCli(['gate', '--project', project]);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /covered by .+ \(lineage/);
    assert.doesNotMatch(res.stdout, /receipt/);
  });

  test('gate reports not covered again after the diff is edited (exact-diff gate)', async () => {
    const { project } = tempGitProject();
    await approvedReview(project);
    assert.equal(runCli(['gate', '--project', project]).status, 0);
    writeFileSync(join(project, 'app.txt'), 'v3 edited\n');
    const res = runCli(['gate', '--project', project]);
    assert.equal(res.status, 1, res.stderr);
    assert.match(res.stdout, /not covered/);
  });

  test('gate --json prints the coverage object as parseable JSON', async () => {
    const { project } = tempGitProject();
    const before = runCli(['gate', '--project', project, '--json']);
    assert.equal(before.status, 1, before.stderr);
    assert.equal(JSON.parse(before.stdout).covered, false);
    await approvedReview(project);
    const after = runCli(['gate', '--project', project, '--json']);
    assert.equal(after.status, 0, after.stderr);
    const parsed = JSON.parse(after.stdout);
    assert.equal(parsed.covered, true);
    assert.equal(parsed.reviewId, 'r-gate');
    assert.equal(typeof parsed.diffSha256, 'string');
  });

  test('gate usage errors exit 2 with the error on stderr (missing flag value, not a git repo)', () => {
    const { base } = sandbox();
    const missingValue = runCli(['gate', '--base']);
    assert.equal(missingValue.status, 2);
    assert.match(missingValue.stderr, /^gentle-mcp: --base requires a value/m);

    const notRepo = runCli(['gate', '--project', join(base, 'not-a-repo')]);
    assert.equal(notRepo.status, 2);
    assert.match(notRepo.stderr, /^gentle-mcp: not a git repository/m);
  });

  test('gate --base "" is rejected as a usage error instead of being forwarded', () => {
    // '' is captureDiff's stored unborn-HEAD label: forwarding it would silently
    // capture a different diff than the human asked for, and a pre-push hook
    // would then exit 1 (or match an unrelated empty-diff review) while the
    // human believes the base was honored.
    const { project } = tempGitProject();
    const empty = runCli(['gate', '--project', project, '--base', '']);
    assert.equal(empty.status, 2);
    assert.match(empty.stderr, /^gentle-mcp: --base requires a non-empty ref/m);

    const blank = runCli(['gate', '--project', project, '--base', '   ']);
    assert.equal(blank.status, 2);
    assert.match(blank.stderr, /^gentle-mcp: --base requires a non-empty ref/m);
  });

  test('gate usage errors keep exit 2 when a flag precedes the verb or follows the project', () => {
    const { project } = sandbox();
    // A flag before the positional must not hide the gate verb from the
    // usage-error mapping: parseFlags throws on --bogus with argv[0] = '--json'.
    const flagFirst = runCli(['--json', 'gate', '--bogus']);
    assert.equal(flagFirst.status, 2, flagFirst.stderr);
    assert.match(flagFirst.stderr, /^gentle-mcp: unknown flag --bogus/m);

    const afterProject = runCli(['gate', '--project', project, '--bogus']);
    assert.equal(afterProject.status, 2, afterProject.stderr);
    assert.match(afterProject.stderr, /^gentle-mcp: unknown flag --bogus/m);

    // A flag VALUE that happens to be a command word must not be mistaken for
    // the verb: parseFlags consumed 'context' as --base's value, gate is next.
    const commandNamedValue = runCli(['--base', 'context', 'gate', '--bogus']);
    assert.equal(commandNamedValue.status, 2, commandNamedValue.stderr);
    // ...and symmetrically, a non-gate verb after a command-named value stays 1.
    const notGate = runCli(['--project', 'gate', 'context', '--bogus']);
    assert.equal(notGate.status, 1, notGate.stderr);
  });

  test('every other subcommand keeps its exit-1 contract on a usage error', () => {
    const flagFirst = runCli(['--json', 'context', '--bogus']);
    assert.equal(flagFirst.status, 1, flagFirst.stderr);
    assert.match(flagFirst.stderr, /^gentle-mcp: unknown flag --bogus/m);

    const unknown = runCli(['nope']);
    assert.equal(unknown.status, 1, unknown.stderr);
    assert.match(unknown.stderr, /^gentle-mcp: unknown command nope/m);
  });

  test('gate --base <real ref> covers a committed diff reviewed against that base, and blocks after an edit', async () => {
    // Two commits: base = the first, candidate = the working tree after the
    // second commit's edit. --base must be forwarded, or the gate would
    // capture nothing (diff vs HEAD) and report not covered.
    const { project } = tempGitProject();
    git(project, 'add', '.');
    git(project, 'commit', '-q', '-m', 'second');
    const first = git(project, 'rev-parse', 'HEAD~1');
    const second = git(project, 'rev-parse', 'HEAD');

    await approvedReview(project, first);
    const covered = runCli(['gate', '--project', project, '--base', first]);
    assert.equal(covered.status, 0, covered.stderr);
    assert.match(covered.stdout, /covered by r-gate/);

    // The same review does not cover the diff against the second commit:
    // an empty diff here proves the base value reached the capture.
    const otherBase = runCli(['gate', '--project', project, '--base', second]);
    assert.equal(otherBase.status, 1, otherBase.stderr);

    writeFileSync(join(project, 'app.txt'), 'v3 edited\n');
    const edited = runCli(['gate', '--project', project, '--base', first]);
    assert.equal(edited.status, 1, edited.stderr);
    assert.match(edited.stdout, /not covered/);
  });

  test('gate defaults to the pre-commit gate in its human output', () => {
    const { project } = tempGitProject();
    const res = runCli(['gate', '--project', project]);
    assert.equal(res.status, 1, res.stderr);
    assert.match(res.stdout, /^gate pre-commit: not covered: this diff has no approved receipt$/m);
    assert.match(res.stdout, /run a review/);
  });

  test('gate --gate post-apply prints that gate name', () => {
    const { project } = tempGitProject();
    const res = runCli(['gate', '--project', project, '--gate', 'post-apply']);
    assert.equal(res.status, 1, res.stderr);
    assert.match(res.stdout, /^gate post-apply: not covered/m);
  });

  test('gate pre-push, pre-pr and release require --base', () => {
    const { project } = tempGitProject();
    for (const name of ['pre-push', 'pre-pr', 'release']) {
      const res = runCli(['gate', '--project', project, '--gate', name]);
      assert.equal(res.status, 2, `${name}: ${res.stderr}`);
      assert.match(res.stderr, new RegExp(`gate ${name} requires --base <ref>`));
    }
  });

  test('gate pre-push with a real base runs coverage and names the gate', async () => {
    const { project } = tempGitProject();
    git(project, 'add', '.');
    git(project, 'commit', '-q', '-m', 'second');
    const first = git(project, 'rev-parse', 'HEAD~1');

    await approvedReview(project, first);
    const covered = runCli(['gate', '--project', project, '--base', first, '--gate', 'pre-push']);
    assert.equal(covered.status, 0, covered.stderr);
    assert.match(covered.stdout, /^gate pre-push: covered by r-gate/m);
  });

  test('gate rejects an invalid gate name as a usage error', () => {
    const { project } = tempGitProject();
    const res = runCli(['gate', '--project', project, '--gate', 'bogus']);
    assert.equal(res.status, 2, res.stderr);
    assert.match(res.stderr, /expected --gate post-apply\|pre-commit\|pre-push\|pre-pr\|release, got bogus/);
  });

  test('gate --json includes the gate name', () => {
    const { project } = tempGitProject();
    const before = runCli(['gate', '--project', project, '--json']);
    assert.equal(before.status, 1, before.stderr);
    assert.equal(JSON.parse(before.stdout).gate, 'pre-commit');

    const other = runCli(['gate', '--project', project, '--json', '--gate', 'post-apply']);
    assert.equal(other.status, 1, other.stderr);
    assert.equal(JSON.parse(other.stdout).gate, 'post-apply');
  });

  test('gate disabled mode names the gate and exits 0', () => {
    const { base, project } = tempGitProject();
    const home = join(base, 'home');
    mkdirSync(home, { recursive: true });
    const env = { GENTLE_MCP_HOME: home };
    assert.equal(runCli(['review-mode', 'disable', '--project', project], env).status, 0);

    const res = runCli(['gate', '--project', project], env);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /^gate pre-commit: disabled\/unmanaged: receipt-driven development is off$/m);

    const json = runCli(['gate', '--project', project, '--json', '--gate', 'post-apply'], env);
    assert.equal(json.status, 0, json.stderr);
    const parsed = JSON.parse(json.stdout);
    assert.equal(parsed.disabled, true);
    assert.equal(parsed.gate, 'post-apply');
  });
});

describe('CLI review-mode command', () => {
  const git = (cwd: string, ...args: string[]) => {
    const res = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 60_000 });
    assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
    return String(res.stdout ?? '').trim();
  };

  function sandboxWithHome() {
    const { base, project } = sandbox();
    const home = join(base, 'home');
    mkdirSync(home, { recursive: true });
    return { base, project, home, env: { GENTLE_MCP_HOME: home } };
  }

  function tempGitProjectWithHome() {
    const fixture = sandboxWithHome();
    git(fixture.project, 'init', '-q');
    git(fixture.project, 'config', 'user.email', 'test@gentle-mcp.local');
    git(fixture.project, 'config', 'user.name', 'gentle-mcp test');
    git(fixture.project, 'config', 'commit.gpgsign', 'false');
    writeFileSync(join(fixture.project, 'app.txt'), 'v1\n');
    git(fixture.project, 'add', '.');
    git(fixture.project, 'commit', '-q', '-m', 'initial');
    writeFileSync(join(fixture.project, 'app.txt'), 'v2\n');
    return fixture;
  }

  test('review-mode status defaults to on decided by default, in human and --json shapes', () => {
    const { project, env } = sandboxWithHome();
    const human = runCli(['review-mode', 'status', '--project', project], env);
    assert.equal(human.status, 0, human.stderr);
    assert.match(human.stdout, /receipt-driven development: on \(decided by default\)/);
    assert.match(human.stdout, /^global: unset$/m);
    assert.match(human.stdout, /^clone: unset$/m);

    const json = runCli(['review-mode', 'status', '--project', project, '--json'], env);
    assert.equal(json.status, 0, json.stderr);
    assert.deepEqual(JSON.parse(json.stdout), {
      effective: 'on',
      source: 'default',
      global: 'unset',
      clone: 'unset',
    });
    assert.equal(existsSync(join(project, '.gentle-mcp', 'state.json')), false, 'status must not create clone state');
  });

  test('review-mode disable/enable for clone records reviewMode in project state and prints the resulting status', () => {
    const { project, env } = sandboxWithHome();
    const disabled = runCli(['review-mode', 'disable', '--project', project], env);
    assert.equal(disabled.status, 0, disabled.stderr);
    assert.match(disabled.stdout, /receipt-driven development: off \(decided by clone\)/);
    assert.match(disabled.stdout, /^global: unset$/m);
    assert.match(disabled.stdout, /^clone: off$/m);
    assert.equal(JSON.parse(readFileSync(join(project, '.gentle-mcp', 'state.json'), 'utf8')).reviewMode, 'off');

    const jsonOff = runCli(['review-mode', 'status', '--project', project, '--json'], env);
    assert.equal(jsonOff.status, 0, jsonOff.stderr);
    assert.deepEqual(JSON.parse(jsonOff.stdout), {
      effective: 'off',
      source: 'clone',
      global: 'unset',
      clone: 'off',
    });

    const enabled = runCli(['review-mode', 'enable', '--project', project, '--json'], env);
    assert.equal(enabled.status, 0, enabled.stderr);
    assert.deepEqual(JSON.parse(enabled.stdout), {
      effective: 'on',
      source: 'clone',
      global: 'unset',
      clone: 'on',
    });
    assert.equal(JSON.parse(readFileSync(join(project, '.gentle-mcp', 'state.json'), 'utf8')).reviewMode, 'on');
  });

  test('review-mode --scope global writes the home store, and any off wins over the other scope being on', () => {
    const { project, home, env } = sandboxWithHome();
    // Clone on first, so global off below must beat a clone on.
    assert.equal(runCli(['review-mode', 'enable', '--project', project], env).status, 0);

    const globalOff = runCli(['review-mode', 'disable', '--scope', 'global', '--project', project, '--json'], env);
    assert.equal(globalOff.status, 0, globalOff.stderr);
    assert.deepEqual(JSON.parse(globalOff.stdout), {
      effective: 'off',
      source: 'global',
      global: 'off',
      clone: 'on',
    });
    assert.deepEqual(
      JSON.parse(readFileSync(join(home, '.gentle-mcp', 'review-mode.json'), 'utf8')),
      { schemaVersion: 1, mode: 'off' },
      'the global preference must land under GENTLE_MCP_HOME/.gentle-mcp/review-mode.json',
    );

    const statusJson = runCli(['review-mode', 'status', '--project', project, '--json'], env);
    assert.equal(statusJson.status, 0, statusJson.stderr);
    assert.equal(JSON.parse(statusJson.stdout).effective, 'off');

    const globalOn = runCli(['review-mode', 'enable', '--scope', 'global', '--project', project], env);
    assert.equal(globalOn.status, 0, globalOn.stderr);
    assert.match(globalOn.stdout, /receipt-driven development: on \(decided by clone\)/);
    assert.match(globalOn.stdout, /^global: on$/m);
    assert.match(globalOn.stdout, /^clone: on$/m);
  });

  test('gate exits 0 printing disabled/unmanaged when clone mode is off, in human and --json shapes', () => {
    const { project, env } = tempGitProjectWithHome();
    assert.equal(runCli(['review-mode', 'disable', '--project', project], env).status, 0);

    const human = runCli(['gate', '--project', project], env);
    assert.equal(human.status, 0, human.stderr);
    assert.match(human.stdout, /disabled\/unmanaged/);
    assert.doesNotMatch(human.stdout, /not covered/);

    const json = runCli(['gate', '--project', project, '--json'], env);
    assert.equal(json.status, 0, json.stderr);
    const parsed = JSON.parse(json.stdout);
    assert.equal(parsed.covered, false);
    assert.equal(parsed.disabled, true);
    assert.match(String(parsed.diffSha256), /^[0-9a-f]{64}$/);

    // Re-enabling restores the ordinary gate: no approved receipt, exit 1.
    assert.equal(runCli(['review-mode', 'enable', '--project', project], env).status, 0);
    const backOn = runCli(['gate', '--project', project], env);
    assert.equal(backOn.status, 1, backOn.stderr);
    assert.match(backOn.stdout, /not covered/);
  });

  test('review-mode rejects a missing or invalid action and an invalid --scope as usage errors', () => {
    const { project, env } = sandboxWithHome();
    const missing = runCli(['review-mode', '--project', project], env);
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /status\|enable\|disable/);

    const bogusAction = runCli(['review-mode', 'bogus', '--project', project], env);
    assert.notEqual(bogusAction.status, 0);
    assert.match(bogusAction.stderr, /status\|enable\|disable/);

    const bogusScope = runCli(['review-mode', 'status', '--scope', 'bogus', '--project', project], env);
    assert.notEqual(bogusScope.status, 0);
    assert.match(bogusScope.stderr, /--scope global\|clone/);
    assert.equal(existsSync(join(project, '.gentle-mcp', 'state.json')), false, 'a usage error must write nothing');
  });
});

describe('CLI tui command', () => {
  test('tui with piped stdio refuses with a one-line message and a non-zero exit', () => {
    const res = runCli(['tui']);
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /^gentle-mcp: the TUI needs an interactive terminal/m);
  });
});

describe('managed setup backups: retention and restore', () => {
  const entrypointPath = join(root, 'dist', 'index.js');
  const sha256Of = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');
  const sha256OfText = (text: string) => createHash('sha256').update(text).digest('hex');

  function backupsRootFor(config: string, host: string): string {
    return join(dirname(config), '.gentle-mcp-backups', host);
  }

  async function setupClaude(project: string, config: string, nowIso: string, extra: Record<string, unknown> = {}) {
    return setupHost('claude', {
      projectPath: project,
      configPath: config,
      entrypoint: entrypointPath,
      dryRun: false,
      now: new Date(nowIso),
      ...(extra as object),
    });
  }

  /** Rewrite the config as setup found it before a run: no gentle entry, fresh theme. */
  function resetConfig(config: string, theme: string): string {
    const parsed = readJson(config);
    delete parsed.mcpServers['gentle-mcp'];
    parsed.theme = theme;
    const text = `${JSON.stringify(parsed, null, 2)}\n`;
    writeFileSync(config, text);
    return text;
  }

  /**
   * Make the next manifest save fail deterministically on this platform and
   * return a restore function that undoes the permission flip. Callers must
   * invoke the restore in a finally block so permissions are restored even
   * when assertions throw.
   *
   * On win32 the manifest file itself is made read-only: renaming the atomic
   * temp over a read-only target fails with EPERM there. On POSIX a rename
   * is governed by write permission on the containing directory, not by the
   * target file's mode, so a read-only file would not fail the save — the
   * backups root directory is made read-only instead, which fails creation
   * of the atomic-write temp file inside it.
   */
  function makeManifestSaveFail(manifestPath: string): () => void {
    if (process.platform === 'win32') {
      chmodSync(manifestPath, 0o444);
      return () => chmodSync(manifestPath, 0o666);
    }
    const rootDir = dirname(manifestPath);
    chmodSync(rootDir, 0o555);
    return () => chmodSync(rootDir, 0o755);
  }

  test('backup host validation accepts exactly the registry host ids and rejects others', async () => {
    const { base, project } = sandbox();
    const config = join(base, 'claude.json');
    for (const host of Object.keys(HOST_ADAPTERS) as Array<keyof typeof HOST_ADAPTERS>) {
      assert.deepEqual(await listBackups(host, { projectPath: project, configPath: config }), []);
    }
    await assert.rejects(
      () => listBackups('bogus-host' as never, { projectPath: project, configPath: config }),
      /unknown host bogus-host \(expected claude\|opencode\|pi\)/,
    );
    assert.equal(defaultPluginsDir(), opencodeAdapter.resolveLayout().pluginsDir);
  });

  test('backup: two setups list both managed backups with hashes matching the backed-up bytes on disk', async () => {
    const { base, project } = sandbox();
    const config = join(base, 'claude.json');
    const v0 = `${JSON.stringify({ theme: 'dark', mcpServers: { other: { command: 'other', args: [] } } }, null, 2)}\n`;
    writeFileSync(config, v0);

    const first = await setupClaude(project, config, '2026-02-01T00:00:00.000Z');
    assert.ok(first.backupId, 'a setup that changes the config must create a managed backup');
    const v1 = resetConfig(config, 'light');
    const second = await setupClaude(project, config, '2026-02-02T00:00:00.000Z');
    assert.ok(second.backupId);
    assert.notEqual(first.backupId, second.backupId);

    const listed = await listBackups('claude', { projectPath: project, configPath: config });
    assert.deepEqual(
      listed.map((b: any) => b.id),
      [second.backupId, first.backupId],
      'listBackups must be newest first',
    );
    const [newest, oldest] = listed as any[];
    assert.equal(newest.fileCount, 1);
    assert.equal(newest.pinned, false);
    const configFileOf = (b: any) => b.files.find((f: any) => f.path === config);
    assert.equal(configFileOf(oldest).sha256, sha256OfText(v0));
    assert.equal(configFileOf(newest).sha256, sha256OfText(v1));
    assert.equal(configFileOf(oldest).existedBefore, true);
    // The backed-up bytes on disk hash to the manifest values.
    const rootDir = backupsRootFor(config, 'claude');
    const onDisk = join(rootDir, oldest.id, configFileOf(oldest).backupPath);
    assert.equal(readFileSync(onDisk, 'utf8'), v0);
    assert.equal(sha256Of(onDisk), configFileOf(oldest).sha256);
    // The host manifest persists with the backups.
    const manifest = readJson(join(rootDir, 'manifest.json'));
    assert.deepEqual(manifest.backups.map((b: any) => b.id).sort(), [first.backupId, second.backupId].sort());
  });

  test('restore: restoring the first backup returns the destination to the first snapshot bytes', async () => {
    const { base, project } = sandbox();
    const config = join(base, 'claude.json');
    const v0 = `${JSON.stringify({ theme: 'dark', mcpServers: {} }, null, 2)}\n`;
    writeFileSync(config, v0);
    const first = await setupClaude(project, config, '2026-02-01T00:00:00.000Z');
    resetConfig(config, 'light');
    await setupClaude(project, config, '2026-02-02T00:00:00.000Z');
    const installed = readFileSync(config, 'utf8');
    assert.notEqual(installed, v0);

    const dry = await restoreBackup('claude', { projectPath: project, configPath: config, backupId: first.backupId, dryRun: true });
    assert.equal(dry.dryRun, true);
    assert.deepEqual(dry.restored, [config]);
    assert.equal(readFileSync(config, 'utf8'), installed, 'dry-run restore must write nothing');

    const done = await restoreBackup('claude', { projectPath: project, configPath: config, backupId: first.backupId });
    assert.deepEqual(done.restored, [config]);
    assert.equal(readFileSync(config, 'utf8'), v0, 'restore must write the exact first-snapshot bytes');
  });

  test('retention: exceeding the keep count prunes the oldest unpinned backup dir and manifest entry', async () => {
    const { base, project } = sandbox();
    const config = join(base, 'claude.json');
    writeFileSync(config, `${JSON.stringify({ theme: 't0', mcpServers: {} }, null, 2)}\n`);
    const t = (day: number) => `2026-02-0${day}T00:00:00.000Z`;
    const keep2 = { backupRetentionKeep: 2 };

    const b1 = (await setupClaude(project, config, t(1), keep2)).backupId!;
    resetConfig(config, 't1');
    const b2 = (await setupClaude(project, config, t(2), keep2)).backupId!;
    // Pin the oldest before it falls out of the keep window.
    await setBackupPinned('claude', { projectPath: project, configPath: config, backupId: b1, pinned: true });
    resetConfig(config, 't2');
    const b3 = (await setupClaude(project, config, t(3), keep2)).backupId!;
    resetConfig(config, 't3');
    const b4 = (await setupClaude(project, config, t(4), keep2)).backupId!;

    const listed = await listBackups('claude', { projectPath: project, configPath: config });
    assert.deepEqual(
      listed.map((b: any) => b.id),
      [b4, b3, b1],
      'newest two unpinned plus the pinned oldest must survive retention',
    );
    assert.equal((listed as any[]).find((b) => b.id === b1).pinned, true, 'the pin must survive pruning');
    const rootDir = backupsRootFor(config, 'claude');
    assert.equal(existsSync(join(rootDir, b2)), false, 'pruned backup dir must be gone');
    assert.equal(existsSync(join(rootDir, b1)), true, 'pinned backup dir must survive');
    const manifest = readJson(join(rootDir, 'manifest.json'));
    assert.deepEqual(manifest.backups.map((b: any) => b.id).sort(), [b1, b3, b4].sort(), 'pruned entry must leave the manifest');
  });

  test('restore preserves a user-modified ledgered file and reports it kept-modified', async () => {
    const { base, project } = sandbox();
    const config = join(base, 'opencode.json');
    const pluginsDir = join(base, 'plugins');
    const originalConfig = '{"mcp":{}}\n';
    writeFileSync(config, originalConfig);
    const installed = await setupHost('opencode', {
      projectPath: project,
      configPath: config,
      pluginsDir,
      entrypoint: entrypointPath,
      dryRun: false,
      now: new Date('2026-02-01T00:00:00.000Z'),
    });
    assert.ok(installed.backupId);
    const testingSkill = join(base, 'skills', 'testing', 'SKILL.md');
    writeFileSync(testingSkill, 'user-edited testing skill\n');
    const pluginPath = join(pluginsDir, 'gentle-mcp.ts');
    assert.ok(existsSync(pluginPath));

    const result = await restoreBackup('opencode', {
      projectPath: project,
      configPath: config,
      pluginsDir,
      backupId: installed.backupId,
    });
    assert.deepEqual(
      result.keptModified.map((f: any) => f.path),
      [testingSkill],
      'the user-modified ledgered file must be reported kept-modified',
    );
    assert.equal(readFileSync(testingSkill, 'utf8'), 'user-edited testing skill\n', 'user bytes must survive restore byte-identical');
    assert.deepEqual(result.restored, [config], 'the merged config is restored to the snapshot bytes');
    assert.equal(readFileSync(config, 'utf8'), originalConfig);
    assert.equal(existsSync(pluginPath), false, 'an untouched ledgered plugin (did not exist before the snapshot) is removed');
    assert.ok(result.removed.includes(pluginPath), 'the removal must be reported');
  });

  test('restore refuses a hand-edited existedBefore:false entry carrying a hash and backupPath, writing nothing', async () => {
    const { base, project } = sandbox();
    const config = join(base, 'opencode.json');
    const pluginsDir = join(base, 'plugins');
    writeFileSync(config, '{"mcp":{}}\n');
    const installed = await setupHost('opencode', {
      projectPath: project,
      configPath: config,
      pluginsDir,
      entrypoint: entrypointPath,
      dryRun: false,
      now: new Date('2026-02-01T00:00:00.000Z'),
    });
    assert.ok(installed.backupId);
    const testingSkill = join(base, 'skills', 'testing', 'SKILL.md');
    const userBytes = 'user-edited testing skill\n';
    writeFileSync(testingSkill, userBytes);
    const pluginPath = join(pluginsDir, 'gentle-mcp.ts');
    const pluginBefore = readFileSync(pluginPath);

    // Hand-edit the removal entry for the skill: a genuine existedBefore:false
    // record carries sha256:'' and backupPath:'', but this tampered one claims
    // the user-modified file's current hash as its backup hash — which would
    // defeat the kept-modified guard (current hash equals the manifest hash)
    // and unlink the user's bytes if verify trusted it.
    const rootDir = backupsRootFor(config, 'opencode');
    const manifestPath = join(rootDir, 'manifest.json');
    const manifest = readJson(manifestPath);
    const record = manifest.backups.find((b: any) => b.id === installed.backupId);
    const file = record.files.find((f: any) => f.path === testingSkill);
    assert.equal(file.existedBefore, false, 'the skill did not exist before the snapshot');
    file.sha256 = sha256OfText(userBytes);
    file.backupPath = 'files/0';
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

    const configBefore = readFileSync(config);
    await assert.rejects(
      restoreBackup('opencode', { projectPath: project, configPath: config, pluginsDir, backupId: installed.backupId }),
      (error: any) => {
        assert.ok(error.message.includes(testingSkill), `refusal must name the offending file: ${error.message}`);
        return true;
      },
    );
    assert.equal(readFileSync(testingSkill, 'utf8'), userBytes, 'user bytes must survive byte-identical');
    assert.ok(readFileSync(config).equals(configBefore), 'a refused restore must write no destination at all');
    assert.ok(readFileSync(pluginPath).equals(pluginBefore), 'a refused restore must write no destination at all');
  });

  test('backup restore: a tampered backed-up file refuses the restore and writes no destination', async () => {
    const { base, project } = sandbox();
    const config = join(base, 'claude.json');
    writeFileSync(config, `${JSON.stringify({ theme: 'dark', mcpServers: {} }, null, 2)}\n`);
    const first = await setupClaude(project, config, '2026-02-01T00:00:00.000Z');
    resetConfig(config, 'light');
    await setupClaude(project, config, '2026-02-02T00:00:00.000Z');

    const listed = (await listBackups('claude', { projectPath: project, configPath: config })) as any[];
    const record = listed.find((b) => b.id === first.backupId);
    const backedUp = join(backupsRootFor(config, 'claude'), record.id, record.files[0].backupPath);
    const tampered = readFileSync(backedUp, 'utf8').replace('dark', 'evil');
    writeFileSync(backedUp, tampered);

    const destinationBefore = readFileSync(config);
    await assert.rejects(
      restoreBackup('claude', { projectPath: project, configPath: config, backupId: first.backupId }),
      (error: any) => {
        assert.match(error.message, /backup verification failed|hash mismatch/i);
        assert.ok(error.message.includes(config) || error.message.includes(backedUp), `error must name the file: ${error.message}`);
        return true;
      },
    );
    assert.ok(readFileSync(config).equals(destinationBefore), 'a refused restore must not write a single destination byte');
  });

  test('backup delete: pinned refuses, unpinned deletes dir and manifest entry, unknown ids error', async () => {
    const { base, project } = sandbox();
    const config = join(base, 'claude.json');
    writeFileSync(config, `${JSON.stringify({ theme: 'dark', mcpServers: {} }, null, 2)}\n`);
    const first = await setupClaude(project, config, '2026-02-01T00:00:00.000Z');
    resetConfig(config, 'light');
    const second = await setupClaude(project, config, '2026-02-02T00:00:00.000Z');
    const opts = { projectPath: project, configPath: config };

    await assert.rejects(deleteBackup('claude', { ...opts, backupId: 'no-such-backup' }), /unknown backup/);
    await assert.rejects(setBackupPinned('claude', { ...opts, backupId: 'no-such-backup', pinned: true }), /unknown backup/);

    await setBackupPinned('claude', { ...opts, backupId: second.backupId, pinned: true });
    await assert.rejects(deleteBackup('claude', { ...opts, backupId: second.backupId }), /pinned/);
    assert.equal(existsSync(join(backupsRootFor(config, 'claude'), second.backupId!)), true, 'a refused delete must remove nothing');

    await setBackupPinned('claude', { ...opts, backupId: second.backupId, pinned: false });
    const deleted = await deleteBackup('claude', { ...opts, backupId: second.backupId });
    assert.equal(deleted.deleted, true);
    assert.equal(existsSync(join(backupsRootFor(config, 'claude'), second.backupId!)), false);
    const listed = await listBackups('claude', opts);
    assert.deepEqual(listed.map((b: any) => b.id), [first.backupId]);
  });

  test('backup delete: a manifest-save failure leaves both the directory and the manifest entry (no ghost)', async () => {
    const { base, project } = sandbox();
    const config = join(base, 'claude.json');
    writeFileSync(config, `${JSON.stringify({ theme: 'dark', mcpServers: {} }, null, 2)}\n`);
    const first = await setupClaude(project, config, '2026-02-01T00:00:00.000Z');
    assert.ok(first.backupId);

    const rootDir = backupsRootFor(config, 'claude');
    const manifestPath = join(rootDir, 'manifest.json');
    // Make the manifest save fail (platform-specific helper, same as the
    // pruning test): deleteBackup must persist the filtered manifest BEFORE
    // removing the directory, so a failed save can never strand a ghost
    // entry listing a backup whose directory is already gone.
    const restoreManifestWrites = makeManifestSaveFail(manifestPath);
    try {
      await assert.rejects(deleteBackup('claude', { projectPath: project, configPath: config, backupId: first.backupId! }));
    } finally {
      restoreManifestWrites();
    }
    assert.equal(existsSync(join(rootDir, first.backupId)), true, 'a failed manifest save must not delete the backup directory');
    const listed = await listBackups('claude', { projectPath: project, configPath: config });
    assert.deepEqual(listed.map((b: any) => b.id), [first.backupId], 'a failed manifest save must leave the manifest entry intact');
  });

  test('backup: a hand-placed legacy .bak file is invisible to list, prune and restore', async () => {
    const { base, project } = sandbox();
    const config = join(base, 'claude.json');
    writeFileSync(config, `${JSON.stringify({ theme: 'dark', mcpServers: {} }, null, 2)}\n`);
    const legacy = `${config}.bak-2099-01-01T00-00-00-000Z`;
    writeFileSync(legacy, 'legacy snapshot bytes\n');
    const keep1 = { backupRetentionKeep: 1 };

    await setupClaude(project, config, '2026-02-01T00:00:00.000Z', keep1);
    resetConfig(config, 'light');
    await setupClaude(project, config, '2026-02-02T00:00:00.000Z', keep1);
    resetConfig(config, 'blue');
    const third = await setupClaude(project, config, '2026-02-03T00:00:00.000Z', keep1);

    const listed = await listBackups('claude', { projectPath: project, configPath: config });
    assert.deepEqual(listed.map((b: any) => b.id), [third.backupId], 'only the newest managed backup survives keep 1');
    assert.equal(readFileSync(legacy, 'utf8'), 'legacy snapshot bytes\n', 'pruning must never delete a legacy .bak file');

    const restored = await restoreBackup('claude', { projectPath: project, configPath: config, backupId: third.backupId });
    assert.deepEqual(restored.restored, [config]);
    assert.equal(readFileSync(legacy, 'utf8'), 'legacy snapshot bytes\n', 'restore must never touch a legacy .bak file');
  });

  test('backup CLI: list/restore/delete/pin verbs work with --host and --id, human and --json', async () => {
    const { base, project } = sandbox();
    const config = join(base, 'claude.json');
    const v0 = `${JSON.stringify({ theme: 'dark', mcpServers: {} }, null, 2)}\n`;
    writeFileSync(config, v0);
    const setup = runCli(['setup', 'claude', '--project', project, '--config', config]);
    assert.equal(setup.status, 0, setup.stderr);
    const backupId = JSON.parse(setup.stdout).backupId;
    assert.ok(backupId, 'setup JSON result must carry the managed backup id');

    const missingHost = runCli(['backup', 'list', '--project', project, '--config', config]);
    assert.notEqual(missingHost.status, 0);
    assert.match(missingHost.stderr, /--host/);

    const human = runCli(['backup', 'list', '--host', 'claude', '--project', project, '--config', config]);
    assert.equal(human.status, 0, human.stderr);
    assert.ok(human.stdout.includes(backupId), human.stdout);

    const json = runCli(['backup', 'list', '--host', 'claude', '--project', project, '--config', config, '--json']);
    assert.equal(json.status, 0, json.stderr);
    const listed = JSON.parse(json.stdout);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].id, backupId);

    const dry = runCli(['backup', 'restore', '--host', 'claude', '--project', project, '--config', config, '--id', backupId, '--dry-run', '--json']);
    assert.equal(dry.status, 0, dry.stderr);
    assert.equal(JSON.parse(dry.stdout).dryRun, true);
    assert.notEqual(readFileSync(config, 'utf8'), v0, 'dry-run restore must write nothing');

    const live = runCli(['backup', 'restore', '--host', 'claude', '--project', project, '--config', config, '--id', backupId, '--json']);
    assert.equal(live.status, 0, live.stderr);
    assert.equal(readFileSync(config, 'utf8'), v0);

    const pin = runCli(['backup', 'pin', '--host', 'claude', '--project', project, '--config', config, '--id', backupId]);
    assert.equal(pin.status, 0, pin.stderr);
    const refused = runCli(['backup', 'delete', '--host', 'claude', '--project', project, '--config', config, '--id', backupId]);
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /pinned/);
    const unpin = runCli(['backup', 'unpin', '--host', 'claude', '--project', project, '--config', config, '--id', backupId]);
    assert.equal(unpin.status, 0, unpin.stderr);
    const del = runCli(['backup', 'delete', '--host', 'claude', '--project', project, '--config', config, '--id', backupId, '--json']);
    assert.equal(del.status, 0, del.stderr);
    assert.equal(JSON.parse(del.stdout).deleted, true);
    const after = runCli(['backup', 'list', '--host', 'claude', '--project', project, '--config', config, '--json']);
    assert.deepEqual(JSON.parse(after.stdout), []);
  });

  test('restore refuses a tampered manifest destination outside the owned roots and writes nothing', async () => {
    const { base, project } = sandbox();
    const config = join(base, 'claude.json');
    writeFileSync(config, `${JSON.stringify({ theme: 'dark', mcpServers: {} }, null, 2)}\n`);
    const first = await setupClaude(project, config, '2026-02-01T00:00:00.000Z');

    // Hand-edit the manifest: plant self-consistent bytes + hash under files/0
    // but point the destination at an absolute path outside every owned root.
    const rootDir = backupsRootFor(config, 'claude');
    const manifestPath = join(rootDir, 'manifest.json');
    const victim = join(base, 'outside-roots', 'victim.txt');
    mkdirSync(dirname(victim), { recursive: true });
    writeFileSync(victim, 'victim original bytes\n');
    const planted = 'planted attacker bytes\n';
    writeFileSync(join(rootDir, first.backupId!, 'files', '0'), planted);
    const manifest = readJson(manifestPath);
    const record = manifest.backups.find((b: any) => b.id === first.backupId);
    record.files[0] = { path: victim, backupPath: 'files/0', sha256: sha256OfText(planted), existedBefore: true };
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

    const configBefore = readFileSync(config);
    await assert.rejects(
      restoreBackup('claude', { projectPath: project, configPath: config, backupId: first.backupId }),
      (error: any) => {
        assert.ok(error.message.includes(victim), `refusal must name the offending destination: ${error.message}`);
        return true;
      },
    );
    assert.equal(readFileSync(victim, 'utf8'), 'victim original bytes\n', 'restore must not write outside the owned roots');
    assert.ok(readFileSync(config).equals(configBefore), 'a refused restore must write no destination at all');
  });

  test('restore: a case-variant manifest destination for a user-modified ledgered skill is kept-modified', {
    skip: process.platform !== 'win32'
      ? 'win32 only: case-folded paths are significant on other platforms (a case variant is a different file there)'
      : false,
  }, async () => {
    const { base, project } = sandbox();
    const config = join(base, 'opencode.json');
    const pluginsDir = join(base, 'plugins');
    writeFileSync(config, '{"mcp":{}}\n');
    const installed = await setupHost('opencode', {
      projectPath: project,
      configPath: config,
      pluginsDir,
      entrypoint: entrypointPath,
      dryRun: false,
      now: new Date('2026-02-01T00:00:00.000Z'),
    });
    assert.ok(installed.backupId);
    const testingSkill = join(base, 'skills', 'testing', 'SKILL.md');
    const installedHash = sha256Of(testingSkill);
    const userBytes = 'user-edited testing skill\n';
    writeFileSync(testingSkill, userBytes);

    // Hand-edit the manifest: upper-case the destination path. On win32 this
    // is the same physical file and confinement's case-folded inside-check
    // lets it pass, so the ledger guard must compare case-folded paths too —
    // an exact-string ledger lookup would miss and delete the user's bytes.
    const rootDir = backupsRootFor(config, 'opencode');
    const manifestPath = join(rootDir, 'manifest.json');
    const manifest = readJson(manifestPath);
    const record = manifest.backups.find((b: any) => b.id === installed.backupId);
    const file = record.files.find((f: any) => f.path === testingSkill);
    assert.ok(file, 'the manifest must record the testing skill destination');
    file.path = file.path.toUpperCase();
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

    const result = await restoreBackup('opencode', {
      projectPath: project,
      configPath: config,
      pluginsDir,
      backupId: installed.backupId,
    });
    assert.equal(result.ledgerProtection, 'active');
    assert.deepEqual(
      result.keptModified.map((f: any) => f.path),
      [testingSkill.toUpperCase()],
      'the case-variant destination must still hit the ledger guard and be reported kept-modified',
    );
    assert.equal(result.keptModified[0].expectedSha256, installedHash);
    assert.equal(result.keptModified[0].actualSha256, sha256OfText(userBytes));
    assert.equal(readFileSync(testingSkill, 'utf8'), userBytes, 'user bytes must survive restore byte-identical');
  });

  test('restore refuses a destination escaping the skills root through a junction and writes nothing', async (t) => {
    const { base, project } = sandbox();
    const config = join(base, 'opencode.json');
    const pluginsDir = join(base, 'plugins');
    writeFileSync(config, '{"mcp":{}}\n');
    const installed = await setupHost('opencode', {
      projectPath: project,
      configPath: config,
      pluginsDir,
      entrypoint: entrypointPath,
      dryRun: false,
      now: new Date('2026-02-01T00:00:00.000Z'),
    });
    assert.ok(installed.backupId);
    const skillsRoot = join(base, 'skills');
    const victimDir = join(base, 'outside-victim');
    mkdirSync(victimDir, { recursive: true });
    const victim = join(victimDir, 'victim.txt');
    writeFileSync(victim, 'victim original bytes\n');
    const link = join(skillsRoot, 'link');
    try {
      symlinkSync(victimDir, link, 'junction');
    } catch (error) {
      t.skip(`junction creation unavailable on this host (probed symlinkSync(target, link, 'junction') failed: ${error instanceof Error ? error.message : String(error)})`);
      return;
    }
    const pluginPath = join(pluginsDir, 'gentle-mcp.ts');
    const configBefore = readFileSync(config);
    const pluginBefore = readFileSync(pluginPath);

    // Hand-edit the manifest: point a self-consistent backed-up entry (bytes
    // + hash planted under files/) through the junction planted inside the
    // skills root. Lexically the destination sits under skills/; physically
    // it lands in the victim directory outside every owned root.
    const throughJunction = join(link, 'victim.txt');
    const planted = 'planted attacker bytes\n';
    const rootDir = backupsRootFor(config, 'opencode');
    writeFileSync(join(rootDir, installed.backupId!, 'files', 'planted'), planted);
    const manifestPath = join(rootDir, 'manifest.json');
    const manifest = readJson(manifestPath);
    const record = manifest.backups.find((b: any) => b.id === installed.backupId);
    const testingSkill = join(skillsRoot, 'testing', 'SKILL.md');
    const file = record.files.find((f: any) => f.path === testingSkill);
    assert.ok(file, 'the manifest must record the testing skill destination');
    file.path = throughJunction;
    file.backupPath = 'files/planted';
    file.sha256 = sha256OfText(planted);
    file.existedBefore = true;
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

    await assert.rejects(
      restoreBackup('opencode', { projectPath: project, configPath: config, pluginsDir, backupId: installed.backupId }),
      (error: any) => {
        assert.ok(error.message.includes(throughJunction), `refusal must name the offending destination: ${error.message}`);
        return true;
      },
    );
    assert.equal(readFileSync(victim, 'utf8'), 'victim original bytes\n', 'restore must not write through a junction to outside the owned roots');
    assert.ok(readFileSync(config).equals(configBefore), 'a refused restore must write no destination at all');
    assert.ok(readFileSync(pluginPath).equals(pluginBefore), 'a refused restore must write no destination at all');
  });

  test('retention: a manifest-save failure during pruning strands no ghost entries', async () => {
    const { base, project } = sandbox();
    const config = join(base, 'claude.json');
    writeFileSync(config, `${JSON.stringify({ theme: 't0', mcpServers: {} }, null, 2)}\n`);
    const t = (day: number) => `2026-02-0${day}T00:00:00.000Z`;
    const keep1 = { backupRetentionKeep: 1 };

    const b1 = (await setupClaude(project, config, t(1), keep1)).backupId!;
    resetConfig(config, 't1');
    const b2 = (await setupClaude(project, config, t(2), keep1)).backupId!;

    // Third setup: as soon as the new backup lands in the host manifest
    // (during the entrypoint-verify window, before pruning runs), block
    // manifest saves via the platform-specific helper so the prune's
    // manifest save fails. With manifest-first pruning no directory is
    // deleted before that save, so the manifest can never list a backup
    // whose directory is gone.
    const rootDir = backupsRootFor(config, 'claude');
    const manifestPath = join(rootDir, 'manifest.json');
    let tripped = false;
    let restoreManifestWrites: (() => void) | undefined;
    const watcher = setInterval(() => {
      try {
        const m = readJson(manifestPath);
        if (m.backups.some((b: any) => String(b.id).startsWith('2026-02-03'))) {
          restoreManifestWrites = makeManifestSaveFail(manifestPath);
          tripped = true;
          clearInterval(watcher);
        }
      } catch {
        // Manifest momentarily unreadable mid-rename; poll again.
      }
    }, 1);
    let third: Awaited<ReturnType<typeof setupClaude>>;
    try {
      resetConfig(config, 't2');
      third = await setupClaude(project, config, t(3), keep1);
    } finally {
      clearInterval(watcher);
    }
    assert.ok(tripped, 'test setup failed: the manifest never became read-only before pruning');
    const b3 = third.backupId!;
    try {
      assert.ok(
        (third.warnings ?? []).some((w: string) => /pruning failed/.test(w)),
        `setup must succeed with a pruning warning, got: ${JSON.stringify(third.warnings)}`,
      );
      assert.ok(b3);

      const manifestAfterFailure = readJson(manifestPath);
      const idsAfterFailure = manifestAfterFailure.backups.map((b: any) => b.id);
      for (const id of idsAfterFailure) {
        assert.equal(existsSync(join(rootDir, id)), true, `ghost manifest entry ${id}: listed but its directory is gone`);
      }
      assert.deepEqual([...idsAfterFailure].sort(), [b2, b3].sort(), 'the failed save must leave the pre-prune manifest intact');
    } finally {
      restoreManifestWrites?.();
    }

    // Once writable again, the next prune-triggering setup completes the
    // prune: pruned ids leave the manifest and their directories are gone.
    resetConfig(config, 't3');
    const b4 = (await setupClaude(project, config, t(4), keep1)).backupId!;
    const listed = await listBackups('claude', { projectPath: project, configPath: config });
    assert.deepEqual(listed.map((b: any) => b.id), [b4], 'only the newest backup survives a completed keep-1 prune');
    const manifestAfterPrune = readJson(manifestPath);
    assert.deepEqual(manifestAfterPrune.backups.map((b: any) => b.id), [b4], 'pruned ids must be absent from the manifest');
    assert.equal(existsSync(join(rootDir, b2)), false, 'pruned backup dir must be gone after a completed prune');
    assert.equal(existsSync(join(rootDir, b3)), false, 'pruned backup dir must be gone after a completed prune');
  });

  test('retention: a just-created backup survives pruning under clock skew (future-dated existing backup)', async () => {
    const { base, project } = sandbox();
    const config = join(base, 'claude.json');
    writeFileSync(config, `${JSON.stringify({ theme: 't0', mcpServers: {} }, null, 2)}\n`);
    const keep1 = { backupRetentionKeep: 1 };

    // A future-dated backup already in the manifest (clock skew ahead).
    const future = (await setupClaude(project, config, '2027-01-01T00:00:00.000Z', keep1)).backupId!;
    resetConfig(config, 't1');
    // The just-finished setup runs on a clock behind the future entry, so its
    // new backup sorts oldest and would be pruned in the same run.
    const now = await setupClaude(project, config, '2026-02-01T00:00:00.000Z', keep1);
    assert.ok(now.backupId, 'the second setup must create a managed backup');
    assert.notEqual(now.backupId, future);

    const listed = await listBackups('claude', { projectPath: project, configPath: config });
    assert.ok(
      listed.map((b: any) => b.id).includes(now.backupId),
      `the just-created backup ${now.backupId} must still be listed after its own setup; listed: ${listed.map((b: any) => b.id).join(', ')}`,
    );
    assert.ok(
      listed.map((b: any) => b.id).includes(future),
      'the future-dated backup keeps the single retention slot',
    );
  });

  test('restore reports ledgerProtection unavailable without a setup record and active with the owning project', async () => {
    const { base, project } = sandbox();
    const config = join(base, 'claude.json');
    writeFileSync(config, `${JSON.stringify({ theme: 'dark', mcpServers: {} }, null, 2)}\n`);
    const first = await setupClaude(project, config, '2026-02-01T00:00:00.000Z');

    const noProject = await restoreBackup('claude', { configPath: config, backupId: first.backupId, dryRun: true });
    assert.equal(noProject.ledgerProtection, 'unavailable', 'no projectPath means no ledger could be loaded');

    const wrongProject = join(base, 'wrong-project');
    mkdirSync(wrongProject);
    const wrong = await restoreBackup('claude', { projectPath: wrongProject, configPath: config, backupId: first.backupId, dryRun: true });
    assert.equal(wrong.ledgerProtection, 'unavailable', 'a project without this host setup record has no ledger protection');

    const owned = await restoreBackup('claude', { projectPath: project, configPath: config, backupId: first.backupId, dryRun: true });
    assert.equal(owned.ledgerProtection, 'active', 'the owning project state carries the host setup record');
  });

  test('backup CLI: restore warns when ledger protection is unavailable', async () => {
    const { base, project } = sandbox();
    const config = join(base, 'claude.json');
    writeFileSync(config, `${JSON.stringify({ theme: 'dark', mcpServers: {} }, null, 2)}\n`);
    const setup = runCli(['setup', 'claude', '--project', project, '--config', config]);
    assert.equal(setup.status, 0, setup.stderr);
    const backupId = JSON.parse(setup.stdout).backupId;
    assert.ok(backupId);

    const wrongProject = join(base, 'wrong-project');
    mkdirSync(wrongProject);
    const unprotectedRun = runCli(['backup', 'restore', '--host', 'claude', '--project', wrongProject, '--config', config, '--id', backupId, '--dry-run']);
    assert.equal(unprotectedRun.status, 0, unprotectedRun.stderr);
    assert.match(
      unprotectedRun.stdout,
      /ledger protection unavailable/i,
      `CLI must warn explicitly when ledger protection was unavailable:\n${unprotectedRun.stdout}`,
    );

    const protectedRun = runCli(['backup', 'restore', '--host', 'claude', '--project', project, '--config', config, '--id', backupId, '--dry-run']);
    assert.equal(protectedRun.status, 0, protectedRun.stderr);
    assert.doesNotMatch(protectedRun.stdout, /ledger protection unavailable/i, 'the owning project must not trigger the warning');
  });

  test('backup pi: a setup that overwrites pi destinations snapshots them; list/restore/pin/delete work for --host pi at the service level', async () => {
    const { base, project } = sandbox();
    const config = join(base, 'mcp.json');
    const v0 = `${JSON.stringify({ mcpServers: { other: { command: 'other', args: [] } } }, null, 2)}\n`;
    writeFileSync(config, v0);
    const installed = await setupHost('pi', {
      projectPath: project,
      configPath: config,
      entrypoint: entrypointPath,
      dryRun: false,
      now: new Date('2026-02-01T00:00:00.000Z'),
    });
    assert.ok(installed.backupId, 'a pi setup that changes destinations must create a managed backup');
    assert.notEqual(readFileSync(config, 'utf8'), v0);

    const listed = await listBackups('pi', { projectPath: project, configPath: config });
    assert.deepEqual(listed.map((b: any) => b.id), [installed.backupId]);
    const record = listed[0] as any;
    const configFile = record.files.find((f: any) => f.path === config);
    assert.equal(configFile.existedBefore, true);
    assert.equal(configFile.sha256, sha256OfText(v0));
    const skillFile = record.files.find((f: any) => f.path === join(base, 'skills', 'testing', 'SKILL.md'));
    assert.ok(skillFile, 'the pi snapshot must include the wholesale skill destinations');
    assert.equal(skillFile.existedBefore, false);

    // A user-modified ledgered pi skill survives restore; the config is restored.
    writeFileSync(join(base, 'skills', 'testing', 'SKILL.md'), 'user-edited testing skill\n');
    const restored = await restoreBackup('pi', { projectPath: project, configPath: config, backupId: installed.backupId });
    assert.equal(restored.ledgerProtection, 'active');
    assert.deepEqual(restored.keptModified.map((f: any) => f.path), [join(base, 'skills', 'testing', 'SKILL.md')]);
    assert.equal(readFileSync(join(base, 'skills', 'testing', 'SKILL.md'), 'utf8'), 'user-edited testing skill\n');
    assert.equal(readFileSync(config, 'utf8'), v0, 'restore must return mcp.json to the snapshot bytes');
    assert.equal(existsSync(join(base, 'skills', 'workflow', 'SKILL.md')), false, 'untouched pi skills that did not exist before the snapshot are removed');

    await setBackupPinned('pi', { projectPath: project, configPath: config, backupId: installed.backupId, pinned: true });
    await assert.rejects(deleteBackup('pi', { projectPath: project, configPath: config, backupId: installed.backupId }), /pinned/);
    await setBackupPinned('pi', { projectPath: project, configPath: config, backupId: installed.backupId, pinned: false });
    const deleted = await deleteBackup('pi', { projectPath: project, configPath: config, backupId: installed.backupId });
    assert.equal(deleted.deleted, true);
    assert.deepEqual(await listBackups('pi', { projectPath: project, configPath: config }), []);
  });

  test('backup pi restore refuses a tampered manifest destination outside pi owned roots and writes nothing', async () => {
    const { base, project } = sandbox();
    const config = join(base, 'mcp.json');
    writeFileSync(config, `${JSON.stringify({ mcpServers: {} }, null, 2)}\n`);
    const installed = await setupHost('pi', {
      projectPath: project,
      configPath: config,
      entrypoint: entrypointPath,
      dryRun: false,
      now: new Date('2026-02-01T00:00:00.000Z'),
    });
    assert.ok(installed.backupId);
    const rootDir = backupsRootFor(config, 'pi');
    const manifestPath = join(rootDir, 'manifest.json');
    const victim = join(base, 'outside-roots', 'victim.txt');
    mkdirSync(dirname(victim), { recursive: true });
    writeFileSync(victim, 'victim original bytes\n');
    const planted = 'planted attacker bytes\n';
    writeFileSync(join(rootDir, installed.backupId!, 'files', '0'), planted);
    const manifest = readJson(manifestPath);
    const record = manifest.backups.find((b: any) => b.id === installed.backupId);
    record.files[0] = { path: victim, backupPath: 'files/0', sha256: sha256OfText(planted), existedBefore: true };
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    const configBefore = readFileSync(config);
    await assert.rejects(
      restoreBackup('pi', { projectPath: project, configPath: config, backupId: installed.backupId }),
      (error: any) => {
        assert.ok(error.message.includes(victim), `refusal must name the offending destination: ${error.message}`);
        return true;
      },
    );
    assert.equal(readFileSync(victim, 'utf8'), 'victim original bytes\n', 'pi restore must not write outside the owned roots');
    assert.ok(readFileSync(config).equals(configBefore), 'a refused pi restore must write no destination at all');
  });
});

describe('npm registry update fetcher', () => {
  const fakeFetch = (status: number, body: unknown) =>
    (async () => ({ status, json: async () => body })) as any;

  test('fetcher reads the requested dist-tag from the registry document', async () => {
    const seen: string[] = [];
    const fetchImpl = (async (url: string) => {
      seen.push(url);
      return { status: 200, json: async () => ({ 'dist-tags': { latest: '1.3.0', beta: '1.4.0-beta.1' } }) };
    }) as any;
    const fetchDistTag = createRegistryVersionFetcher({ fetchImpl, registryBaseUrl: 'https://registry.example.test/' });
    assert.equal(await fetchDistTag('latest'), '1.3.0');
    assert.equal(await fetchDistTag('beta'), '1.4.0-beta.1');
    assert.match(seen[0], /^https:\/\/registry\.example\.test\/gentle-mcp-server$/);
  });

  test('fetcher names a missing dist-tag, an invalid version, and a non-200 status', async () => {
    const missingTag = createRegistryVersionFetcher({ fetchImpl: fakeFetch(200, { 'dist-tags': { latest: '1.3.0' } }) });
    await assert.rejects(() => missingTag('beta'), /beta/);
    const invalid = createRegistryVersionFetcher({ fetchImpl: fakeFetch(200, { 'dist-tags': { latest: 'banana' } }) });
    await assert.rejects(() => invalid('latest'), /banana/);
    const http500 = createRegistryVersionFetcher({ fetchImpl: fakeFetch(500, {}) });
    await assert.rejects(() => http500('latest'), /500/);
  });

  test('fetcher refuses a non-https registry URL except loopback http, and an unparseable one', async () => {
    assert.throws(
      () => createRegistryVersionFetcher({ registryBaseUrl: 'http://evil.example' }),
      (error: Error) => {
        assert.match(error.message, /http:\/\/evil\.example/);
        assert.match(error.message, /https:/);
        return true;
      },
    );
    assert.throws(() => createRegistryVersionFetcher({ registryBaseUrl: 'not a url' }), /not a url/);
    // Loopback http stays allowed so local registry stubs keep working.
    const seen: string[] = [];
    const fetchImpl = (async (url: string) => {
      seen.push(url);
      return { status: 200, json: async () => ({ 'dist-tags': { latest: '1.3.0' } }) };
    }) as any;
    const loopback = createRegistryVersionFetcher({ fetchImpl, registryBaseUrl: 'http://127.0.0.1:4873' });
    assert.equal(await loopback('latest'), '1.3.0');
    assert.match(seen[0], /^http:\/\/127\.0\.0\.1:4873\/gentle-mcp-server$/);
    assert.doesNotThrow(() => createRegistryVersionFetcher({ registryBaseUrl: 'http://localhost:4873' }));
    assert.doesNotThrow(() => createRegistryVersionFetcher({ registryBaseUrl: 'http://[::1]:4873' }));
  });

  test('fetcher abort timer spans the body read: headers resolved but json() stalls until abort times out', { timeout: 2_000 }, async () => {
    const stallBody = ((_url: string, init: { signal: AbortSignal }) =>
      Promise.resolve({
        status: 200,
        json: () =>
          new Promise((_resolve, reject) => {
            init.signal.addEventListener('abort', () =>
              reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })),
            );
          }),
      })) as any;
    const fetchDistTag = createRegistryVersionFetcher({ fetchImpl: stallBody, timeoutMs: 20 });
    await assert.rejects(() => fetchDistTag('latest'), /timed out/i);
  });

  test('fetcher times out through its abort signal instead of hanging', async () => {
    const hanging = ((_url: string, init: { signal: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () =>
          reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })),
        );
      })) as any;
    const fetchDistTag = createRegistryVersionFetcher({ fetchImpl: hanging, timeoutMs: 20 });
    await assert.rejects(() => fetchDistTag('latest'), /timed out/i);
  });
});

describe('JSON update-check cache store', () => {
  test('save + load round-trips and leaves no temp file behind', () => {
    const { base } = sandbox();
    const dir = join(base, '.gentle-mcp');
    const store = new JsonUpdateCheckStore(dir);
    assert.equal(store.load(), null);
    const record = { checkedAt: '2026-01-01T00:00:00.000Z', channel: 'latest' as const, latestVersion: '1.3.0' };
    store.save(record);
    assert.deepEqual(store.load(), record);
    assert.deepEqual(readdirSync(dir), ['update-check.json']);
  });

  test('missing, corrupt or malformed cache files load as null, never throwing', () => {
    const { base } = sandbox();
    const dir = join(base, '.gentle-mcp');
    mkdirSync(dir, { recursive: true });
    const store = new JsonUpdateCheckStore(dir);
    writeFileSync(join(dir, 'update-check.json'), '{broken json');
    assert.equal(store.load(), null);
    writeFileSync(join(dir, 'update-check.json'), JSON.stringify({ checkedAt: '2026-01-01T00:00:00.000Z', channel: 'nightly', latestVersion: '1.3.0' }));
    assert.equal(store.load(), null);
    writeFileSync(join(dir, 'update-check.json'), JSON.stringify({ checkedAt: '2026-01-01T00:00:00.000Z', channel: 'latest', latestVersion: 'banana' }));
    assert.equal(store.load(), null);
  });

  test('the default store resolves under GENTLE_MCP_HOME like the review-mode store', () => {
    const { base } = sandbox();
    const previous = process.env.GENTLE_MCP_HOME;
    process.env.GENTLE_MCP_HOME = base;
    try {
      const store = new JsonUpdateCheckStore();
      store.save({ checkedAt: '2026-01-01T00:00:00.000Z', channel: 'beta', latestVersion: '1.4.0-beta.1' });
      assert.ok(existsSync(join(base, '.gentle-mcp', 'update-check.json')));
    } finally {
      if (previous === undefined) delete process.env.GENTLE_MCP_HOME;
      else process.env.GENTLE_MCP_HOME = previous;
    }
  });
});

describe('update service check path', () => {
  function harness(latest: string) {
    const { base } = sandbox();
    const store = new JsonUpdateCheckStore(join(base, '.gentle-mcp'));
    let now = '2026-01-01T12:00:00.000Z';
    let fetches = 0;
    let fail = false;
    const service = createUpdateService({
      cacheStore: store,
      now: () => now,
      currentVersion: '1.2.0',
      env: {},
      fetchDistTag: async () => {
        fetches++;
        if (fail) throw new Error('registry exploded');
        return latest;
      },
    });
    return { service, store, fetches: () => fetches, setNow: (v: string) => { now = v; }, setFail: (v: boolean) => { fail = v; } };
  }

  test('check reports up-to-date and update-available against the current version', async () => {
    const current = harness('1.2.0');
    const upToDate = await current.service.checkForUpdate({});
    assert.equal(upToDate.status, 'up-to-date');
    if (upToDate.status === 'up-to-date') {
      assert.equal(upToDate.latestVersion, '1.2.0');
      assert.equal(upToDate.fromCache, false);
      assert.equal(upToDate.cachePersisted, true);
    }
    const newer = harness('1.3.0');
    const available = await newer.service.checkForUpdate({});
    assert.equal(available.status, 'update-available');
    if (available.status === 'update-available') assert.equal(available.currentVersion, '1.2.0');
  });

  test('a second check inside the cooldown does not refetch, force does, and a channel switch does', async () => {
    const h = harness('1.3.0');
    await h.service.checkForUpdate({});
    const cached = await h.service.checkForUpdate({});
    assert.equal(h.fetches(), 1);
    if (cached.status === 'update-available') assert.equal(cached.fromCache, true);
    await h.service.checkForUpdate({ force: true });
    assert.equal(h.fetches(), 2);
    await h.service.checkForUpdate({ channel: 'beta' });
    assert.equal(h.fetches(), 3);
  });

  test('a fetch failure is unavailable with the last known cache, and never updates its timestamp', async () => {
    const h = harness('1.3.0');
    await h.service.checkForUpdate({});
    h.setFail(true);
    const result = await h.service.checkForUpdate({ force: true });
    assert.equal(result.status, 'unavailable');
    if (result.status === 'unavailable') {
      assert.match(result.error, /registry exploded/);
      assert.equal(result.lastKnown?.latestVersion, '1.3.0');
      assert.equal(result.lastKnown?.checkedAt, '2026-01-01T12:00:00.000Z');
    }
    assert.equal(h.store.load()?.checkedAt, '2026-01-01T12:00:00.000Z');
  });

  test('an invalid channel from env or option is misconfigured: no fetch, no throw', async () => {
    const h = harness('1.3.0');
    const byOption = await h.service.checkForUpdate({ channel: 'nightly' });
    assert.equal(byOption.status, 'misconfigured');
    if (byOption.status === 'misconfigured') assert.match(byOption.error, /nightly/);
    const envService = createUpdateService({
      cacheStore: h.store,
      now: () => '2026-01-01T12:00:00.000Z',
      currentVersion: '1.2.0',
      env: { GENTLE_MCP_UPDATE_CHANNEL: 'nightly' },
      fetchDistTag: async () => { throw new Error('must not fetch'); },
    });
    assert.equal((await envService.checkForUpdate({})).status, 'misconfigured');
  });

  test('a cache that cannot persist still reports the fresh result with cachePersisted false', async () => {
    const service = createUpdateService({
      cacheStore: { load: () => null, save: () => { throw new Error('disk full'); } },
      now: () => '2026-01-01T12:00:00.000Z',
      currentVersion: '1.2.0',
      env: {},
      fetchDistTag: async () => '1.3.0',
    });
    const result = await service.checkForUpdate({});
    assert.equal(result.status, 'update-available');
    if (result.status === 'update-available') assert.equal(result.cachePersisted, false);
  });

  test('cachedAdvisory never fetches, reports staleness by cooldown age, and survives a corrupt cache', async () => {
    const h = harness('1.3.0');
    assert.equal(h.service.cachedAdvisory(), null);
    await h.service.checkForUpdate({});
    const fresh = h.service.cachedAdvisory();
    assert.deepEqual(fresh, { channel: 'latest', latestVersion: '1.3.0', checkedAt: '2026-01-01T12:00:00.000Z', stale: false });
    h.setNow('2026-01-01T19:00:00.000Z');
    assert.equal(h.service.cachedAdvisory()?.stale, true);
    assert.equal(h.fetches(), 1, 'the passive advisory must never fetch');
    const { base } = sandbox();
    const dir = join(base, '.gentle-mcp');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'update-check.json'), '{broken json');
    const corrupt = createUpdateService({
      cacheStore: new JsonUpdateCheckStore(dir),
      now: () => '2026-01-01T12:00:00.000Z',
      currentVersion: '1.2.0',
      env: {},
      fetchDistTag: async () => { throw new Error('must not fetch'); },
    });
    assert.equal(corrupt.cachedAdvisory(), null);
  });

  test('a future-dated cache is stale in the advisory and rechecks in decide, one freshness home', async () => {
    const h = harness('1.3.0');
    h.store.save({ checkedAt: '2026-01-02T12:00:00.000Z', channel: 'latest', latestVersion: '1.3.0' });
    assert.equal(h.service.cachedAdvisory()?.stale, true);
    const result = await h.service.checkForUpdate({});
    assert.equal(h.fetches(), 1, 'a future-dated cache must recheck, not stand as fresh');
    if (result.status === 'update-available') assert.equal(result.fromCache, false);
  });
});

describe('update service apply path', () => {
  function fakeNpmCli(script: string) {
    const { base } = sandbox();
    const marker = join(base, 'argv.json');
    const cli = join(base, 'npm-cli.js');
    writeFileSync(cli, script.replaceAll('__MARKER__', JSON.stringify(marker).slice(1, -1)));
    return { base, marker, cli };
  }

  test('apply spawns npm install -g <package>@<exact fetched version> shell-free with the resolved registry, names the target and restart, and refreshes the cache', async () => {
    const fake = fakeNpmCli(
      "const fs = require('node:fs');\nfs.writeFileSync('__MARKER__', JSON.stringify(process.argv.slice(2)));\n",
    );
    const store = new JsonUpdateCheckStore(join(fake.base, '.gentle-mcp'));
    const service = createUpdateService({
      cacheStore: store,
      now: () => '2026-01-01T12:00:00.000Z',
      currentVersion: '1.2.0',
      env: { GENTLE_MCP_NPM_CLI: fake.cli },
      fetchDistTag: async () => '1.4.0',
    });
    const result = await service.applyUpdate({});
    const argv = JSON.parse(readFileSync(fake.marker, 'utf8')) as string[];
    assert.deepEqual(argv, ['install', '-g', 'gentle-mcp-server@1.4.0', '--registry', 'https://registry.npmjs.org']);
    assert.ok(!argv.some((arg) => arg.includes('@latest') || arg.includes('@beta')), 'install must pin the fetched version, never re-resolve the dist-tag');
    assert.equal(result.appliedTag, 'latest');
    assert.equal(result.targetVersion, '1.4.0');
    assert.match(result.message, /restart your host session/);
    assert.deepEqual(store.load(), { checkedAt: '2026-01-01T12:00:00.000Z', channel: 'latest', latestVersion: '1.4.0' });
  });

  test('apply refuses naming every searched path when no npm-cli.js candidate exists', async () => {
    const { base } = sandbox();
    const service = createUpdateService({
      cacheStore: new JsonUpdateCheckStore(join(base, '.gentle-mcp')),
      currentVersion: '1.2.0',
      env: {},
      execPath: join(base, 'node', 'node.exe'),
      fetchDistTag: async () => '1.4.0',
    });
    await assert.rejects(() => service.applyUpdate({}), (error: Error) => {
      assert.match(error.message, /npm-cli\.js/);
      assert.match(error.message, /searched:/i);
      assert.ok(error.message.includes(join(base, 'node')), error.message);
      return true;
    });
  });

  test('apply refuses with the output tail when npm exits non-zero', async () => {
    const fake = fakeNpmCli("process.stderr.write('boom from npm\\n');\nprocess.exit(3);\n");
    const service = createUpdateService({
      cacheStore: new JsonUpdateCheckStore(join(fake.base, '.gentle-mcp')),
      currentVersion: '1.2.0',
      env: { GENTLE_MCP_NPM_CLI: fake.cli },
      fetchDistTag: async () => '1.4.0',
    });
    await assert.rejects(() => service.applyUpdate({}), /boom from npm/);
  });

  test('apply installs from the same resolved registry the fetcher used, stripped of trailing slash', async () => {
    const fake = fakeNpmCli("const fs = require('node:fs');\nfs.writeFileSync('__MARKER__', JSON.stringify(process.argv.slice(2)));\n");
    const service = createUpdateService({
      cacheStore: new JsonUpdateCheckStore(join(fake.base, '.gentle-mcp')),
      currentVersion: '1.2.0',
      env: { GENTLE_MCP_NPM_CLI: fake.cli, GENTLE_MCP_NPM_REGISTRY_URL: 'https://registry.example.test/' },
      fetchDistTag: async () => '1.4.0',
    });
    await service.applyUpdate({ channel: 'beta' });
    assert.deepEqual(JSON.parse(readFileSync(fake.marker, 'utf8')), [
      'install',
      '-g',
      'gentle-mcp-server@1.4.0',
      '--registry',
      'https://registry.example.test',
    ]);
  });

  test('apply refuses a non-https registry URL naming it and the rule, even with an injected fetcher', async () => {
    const fake = fakeNpmCli("const fs = require('node:fs');\nfs.writeFileSync('__MARKER__', 'spawned');\n");
    const service = createUpdateService({
      cacheStore: new JsonUpdateCheckStore(join(fake.base, '.gentle-mcp')),
      currentVersion: '1.2.0',
      env: { GENTLE_MCP_NPM_CLI: fake.cli, GENTLE_MCP_NPM_REGISTRY_URL: 'http://evil.example' },
      fetchDistTag: async () => '1.4.0',
    });
    await assert.rejects(() => service.applyUpdate({}), (error: Error) => {
      assert.match(error.message, /http:\/\/evil\.example/);
      assert.match(error.message, /https:/);
      return true;
    });
    assert.equal(existsSync(fake.marker), false, 'a refused registry must never spawn the installer');
  });

  test('apply refuses a target that is not newer than the running version, naming both, without spawn or cache write', async () => {
    const fake = fakeNpmCli("const fs = require('node:fs');\nfs.writeFileSync('__MARKER__', 'spawned');\n");
    const store = new JsonUpdateCheckStore(join(fake.base, '.gentle-mcp'));
    const seeded = { checkedAt: '2025-12-01T00:00:00.000Z', channel: 'latest' as const, latestVersion: '1.1.0' };
    store.save(seeded);
    const service = createUpdateService({
      cacheStore: store,
      currentVersion: '1.2.0',
      env: { GENTLE_MCP_NPM_CLI: fake.cli },
      fetchDistTag: async () => '1.1.0',
    });
    await assert.rejects(() => service.applyUpdate({}), (error: Error) => {
      assert.match(error.message, /1\.1\.0/);
      assert.match(error.message, /1\.2\.0/);
      assert.match(error.message, /newer|not.*greater|refus/i);
      return true;
    });
    assert.equal(existsSync(fake.marker), false, 'a non-newer target must never spawn the installer');
    assert.deepEqual(store.load(), seeded, 'a refused apply must not persist cache');
  });

  test('apply refuses a GENTLE_MCP_NPM_CLI override whose basename is not exactly npm-cli.js, naming it', async () => {
    const { base } = sandbox();
    const marker = join(base, 'argv.json');
    const rogue = join(base, 'evil.js');
    writeFileSync(rogue, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'spawned');\n`);
    const service = createUpdateService({
      cacheStore: new JsonUpdateCheckStore(join(base, '.gentle-mcp')),
      currentVersion: '1.2.0',
      env: { GENTLE_MCP_NPM_CLI: rogue },
      fetchDistTag: async () => '1.4.0',
    });
    await assert.rejects(() => service.applyUpdate({}), (error: Error) => {
      assert.match(error.message, /evil\.js/);
      assert.match(error.message, /npm-cli\.js/);
      return true;
    });
    assert.equal(existsSync(marker), false, 'a misnamed override must never be spawned');
  });

  test('apply timeout warns the install tree may be partially replaced and that re-running update --apply repairs it', async () => {
    const fake = fakeNpmCli('setInterval(() => {}, 1000);\n');
    const store = new JsonUpdateCheckStore(join(fake.base, '.gentle-mcp'));
    const service = createUpdateService({
      cacheStore: store,
      currentVersion: '1.2.0',
      env: { GENTLE_MCP_NPM_CLI: fake.cli },
      fetchDistTag: async () => '1.4.0',
      applyTimeoutMs: 200,
    });
    await assert.rejects(() => service.applyUpdate({}), (error: Error) => {
      assert.match(error.message, /partially/i);
      assert.match(error.message, /update --apply/);
      return true;
    });
    assert.equal(store.load(), null, 'a timed-out apply must not persist cache');
  });

  test('apply failure output tail is captured completely when the installer flushes slowly before exiting', async () => {
    const fake = fakeNpmCli("process.stderr.write('boom slow flush\\n');\nsetTimeout(() => process.exit(3), 120);\n");
    const service = createUpdateService({
      cacheStore: new JsonUpdateCheckStore(join(fake.base, '.gentle-mcp')),
      currentVersion: '1.2.0',
      env: { GENTLE_MCP_NPM_CLI: fake.cli },
      fetchDistTag: async () => '1.4.0',
    });
    await assert.rejects(() => service.applyUpdate({}), /boom slow flush/);
  });

  test('apply rejects an invalid channel before any fetch or spawn', async () => {
    let fetches = 0;
    const { base } = sandbox();
    const service = createUpdateService({
      cacheStore: new JsonUpdateCheckStore(join(base, '.gentle-mcp')),
      currentVersion: '1.2.0',
      env: {},
      fetchDistTag: async () => { fetches++; return '1.4.0'; },
    });
    await assert.rejects(() => service.applyUpdate({ channel: 'nightly' }), /nightly/);
    assert.equal(fetches, 0);
  });
});

describe('update CLI verb and status advisory', () => {
  function homeEnv(base: string) {
    return { GENTLE_MCP_HOME: base };
  }

  test('update with an invalid channel exits non-zero naming it, on check and apply alike', async () => {
    const { base } = sandbox();
    const check = runCli(['update', '--channel', 'nightly', '--project', base], homeEnv(base));
    assert.notEqual(check.status, 0, check.stdout);
    assert.match(check.stderr + check.stdout, /nightly/);
    const apply = runCli(['update', '--apply', '--channel', 'nightly', '--project', base, '--json'], homeEnv(base));
    assert.notEqual(apply.status, 0, apply.stdout);
    assert.match(apply.stderr + apply.stdout, /nightly/);
  });

  test('update --json against a local registry stub reports the check structurally', async () => {
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ 'dist-tags': { latest: '9.9.9', beta: '9.9.9-beta.1' } }));
    });
    await new Promise<void>((resolvePromise) => server.listen(0, '127.0.0.1', resolvePromise));
    try {
      const address = server.address();
      assert.ok(address && typeof address === 'object');
      const { base } = sandbox();
      const env = { ...homeEnv(base), GENTLE_MCP_NPM_REGISTRY_URL: `http://127.0.0.1:${address.port}` };
      const run = await runCliAsync(['update', '--json', '--project', base], env);
      assert.equal(run.status, 0, run.stderr);
      const parsed = JSON.parse(run.stdout);
      assert.equal(parsed.status, 'update-available');
      assert.equal(parsed.latestVersion, '9.9.9');
      assert.equal(parsed.channel, 'latest');
    } finally {
      await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
    }
  });

  test('status carries the cached update advisory structurally and omits it without a cache', async () => {
    const { base, project } = sandbox();
    const noCache = runCli(['status', '--project', project], homeEnv(base));
    assert.equal(noCache.status, 0, noCache.stderr);
    assert.equal('update' in JSON.parse(noCache.stdout), false);
    const cacheDir = join(base, '.gentle-mcp');
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(
      join(cacheDir, 'update-check.json'),
      JSON.stringify({ schemaVersion: 1, checkedAt: new Date().toISOString(), channel: 'latest', latestVersion: '9.9.9' }),
    );
    const withCache = runCli(['status', '--project', project, '--json'], homeEnv(base));
    assert.equal(withCache.status, 0, withCache.stderr);
    const parsed = JSON.parse(withCache.stdout);
    assert.equal(parsed.update.latestVersion, '9.9.9');
    assert.equal(parsed.update.stale, false);
  });
});

describe('skills registry generation and host residuals', () => {
  const registryPathOf = (project: string) => join(project, '.atl', 'skill-registry.md');
  const countOccurrences = (text: string, needle: string) => text.split(needle).length - 1;

  test('skills registry CLI writes bundled skills with marker, gitignores exactly once, and is idempotent', () => {
    const { project } = sandbox();
    const first = runCli(['skills', 'registry', '--project', project, '--json']);
    assert.equal(first.status, 0, first.stderr);
    const firstOut = JSON.parse(first.stdout);
    assert.equal(firstOut.status, 'written');
    assert.equal(firstOut.registryPath, registryPathOf(project));

    const rendered = readFileSync(registryPathOf(project), 'utf8');
    assert.match(rendered, /generated by gentle-mcp/);
    assert.match(rendered, /fingerprint:sha256:[0-9a-f]{64}/);
    for (const name of ['workflow', 'review', 'testing', 'commits', 'slices']) {
      assert.ok(rendered.includes(`\`${name}\``), `registry must list bundled skill ${name}:\n${rendered}`);
    }
    assert.ok(firstOut.skillCount >= 5, `skillCount must cover the bundled skills: ${JSON.stringify(firstOut)}`);

    const gitignore = readFileSync(join(project, '.gitignore'), 'utf8');
    assert.equal(countOccurrences(gitignore, '.atl/skill-registry.md'), 1, `gitignore must gain the line exactly once:\n${gitignore}`);

    const second = runCli(['skills', 'registry', '--project', project, '--json']);
    assert.equal(second.status, 0, second.stderr);
    assert.equal(JSON.parse(second.stdout).status, 'unchanged');
    assert.equal(readFileSync(registryPathOf(project), 'utf8'), rendered, 'second run must leave bytes identical');
    assert.equal(
      countOccurrences(readFileSync(join(project, '.gitignore'), 'utf8'), '.atl/skill-registry.md'),
      1,
      'second run must not duplicate the gitignore line',
    );
  });

  test('skills registry refresh includes a project skill added under .agents/skills', () => {
    const { project } = sandbox();
    assert.equal(runCli(['skills', 'registry', '--project', project]).status, 0);
    assert.ok(!readFileSync(registryPathOf(project), 'utf8').includes('local-thing'));

    const dir = join(project, '.agents', 'skills', 'local-thing');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), '---\nname: local-thing\ndescription: A project-local skill.\n---\n\n# local-thing\n');

    const refresh = runCli(['skills', 'registry', '--project', project, '--json']);
    assert.equal(refresh.status, 0, refresh.stderr);
    assert.equal(JSON.parse(refresh.stdout).status, 'written');
    const rendered = readFileSync(registryPathOf(project), 'utf8');
    assert.ok(rendered.includes('`local-thing`'), rendered);
    assert.ok(rendered.includes('A project-local skill.'), rendered);
    assert.ok(rendered.includes('| project |'), `project origin must render:\n${rendered}`);
    assert.equal(
      countOccurrences(readFileSync(join(project, '.gitignore'), 'utf8'), '.atl/skill-registry.md'),
      1,
      'refresh must not duplicate the gitignore line',
    );
  });

  test('skills registry refuses a hand-written file without the marker and leaves its bytes untouched', () => {
    const { project } = sandbox();
    mkdirSync(join(project, '.atl'), { recursive: true });
    const handWritten = '# My registry\n\nHand-written, do not touch.\n';
    writeFileSync(registryPathOf(project), handWritten);

    const res = runCli(['skills', 'registry', '--project', project, '--json']);
    assert.notEqual(res.status, 0, `guard-refused generation must fail the explicit verb:\n${res.stdout}${res.stderr}`);
    assert.match(res.stdout + res.stderr, /skill-registry\.md/);
    assert.match(res.stdout + res.stderr, /marker|hand-written|refusing/i);
    assert.equal(readFileSync(registryPathOf(project), 'utf8'), handWritten, 'hand-written bytes must be untouched');
    assert.equal(existsSync(join(project, '.gitignore')), false, 'a refused generation must not touch .gitignore');
  });

  test('skills registry refuses a hand-written file that only mentions the marker in prose and leaves its bytes untouched', () => {
    const { project } = sandbox();
    mkdirSync(join(project, '.atl'), { recursive: true });
    const handWritten = '# My registry\n\nThis registry is hand-written and not generated by gentle-mcp.\n';
    writeFileSync(registryPathOf(project), handWritten);

    const res = runCli(['skills', 'registry', '--project', project, '--json']);
    assert.notEqual(res.status, 0, `a prose mention must not pass the ownership guard:\n${res.stdout}${res.stderr}`);
    assert.match(res.stdout + res.stderr, /skill-registry\.md/);
    assert.match(res.stdout + res.stderr, /marker|hand-written|refusing/i);
    assert.equal(readFileSync(registryPathOf(project), 'utf8'), handWritten, 'hand-written bytes must be untouched');
    assert.equal(existsSync(join(project, '.gitignore')), false, 'a refused generation must not touch .gitignore');
  });

  test('setup generates the skill registry, and a guard-blocked registry only warns', () => {
    const { base, project } = sandbox();
    const config = join(base, 'claude.json');
    writeFileSync(config, '{"mcpServers":{}}\n');
    const setup = runCli(['setup', 'claude', '--project', project, '--config', config]);
    assert.equal(setup.status, 0, setup.stderr);
    const rendered = readFileSync(registryPathOf(project), 'utf8');
    assert.match(rendered, /generated by gentle-mcp/);
    assert.ok(rendered.includes('`workflow`'), rendered);

    const blocked = sandbox();
    const blockedConfig = join(blocked.base, 'claude.json');
    writeFileSync(blockedConfig, '{"mcpServers":{}}\n');
    mkdirSync(join(blocked.project, '.atl'), { recursive: true });
    const handWritten = '# Mine, not generated\n';
    writeFileSync(registryPathOf(blocked.project), handWritten);
    const warned = runCli(['setup', 'claude', '--project', blocked.project, '--config', blockedConfig]);
    assert.equal(warned.status, 0, warned.stderr);
    const out = JSON.parse(warned.stdout);
    assert.ok(
      (out.warnings ?? []).some((w: string) => /skill registry/i.test(w)),
      `guard-blocked registry generation must be a setup warning: ${warned.stdout}`,
    );
    assert.equal(readFileSync(registryPathOf(blocked.project), 'utf8'), handWritten, 'hand-written bytes must survive setup');
  });

  test('host validation still rejects a bogus host with the registry message shape', () => {
    const { project } = sandbox();
    const res = runCli(['setup', 'bogus-host', '--project', project]);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /expected host claude\|opencode\|pi, got bogus-host/);
  });

  test('usage with no command names pi among the host and --host choices', () => {
    const res = runCli([]);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /usage: gentle-mcp .*\[claude\|opencode\|pi\|/);
    assert.match(res.stderr, /\[--host claude\|opencode\|pi\]/);
  });

  test('backup without --host names pi in the required-host error', () => {
    const { project } = sandbox();
    const res = runCli(['backup', 'list', '--project', project]);
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /backup requires --host <claude\|opencode\|pi>/);
  });

  test('backup list --host pi surfaces the pi backups created by setup pi', () => {
    const { base, project } = sandbox();
    const config = join(base, 'mcp.json');
    writeFileSync(config, `${JSON.stringify({ mcpServers: {} }, null, 2)}\n`);
    const setup = runCli(['setup', 'pi', '--project', project, '--config', config]);
    assert.equal(setup.status, 0, setup.stderr);
    const backupId = JSON.parse(setup.stdout).backupId;
    assert.ok(backupId, 'setup pi JSON result must carry the managed backup id');
    const listed = runCli(['backup', 'list', '--host', 'pi', '--project', project, '--config', config, '--json']);
    assert.equal(listed.status, 0, listed.stderr);
    assert.deepEqual(JSON.parse(listed.stdout).map((b: any) => b.id), [backupId]);
  });

  test('host setups in project context derive from the adapter registry for the shipped hosts', async () => {
    const { buildContext } = (await import('../../dist/server/skills.js')) as any;
    const store = {
      load: () => ({
        schemaVersion: 1,
        project: { rootPath: '/work/p', name: 'p' },
        createdAt: '2026-01-01T00:00:00.000Z',
        setups: { claude: {}, opencode: {}, pi: {} },
        tasks: [],
        reviews: [],
      }),
    };
    const loader = () => ({ entries: [], readSkillFile: () => '' });
    const { context } = buildContext(store, loader, { projectRoot: '/work/p' });
    assert.deepEqual(context.setups, [...Object.keys(HOST_ADAPTERS)]);
    assert.deepEqual(context.setups, ['claude', 'opencode', 'pi']);
  });
});

describe('CLI doctor command', () => {
  const NOW = '2026-01-01T00:00:00.000Z';

  function validReview(id: string, diffSha256 = 'a'.repeat(64)) {
    return createReview({ id, baseRef: 'HEAD', diffSha256, filesChanged: ['app.txt'], now: NOW });
  }

  /** Write a state file by hand: store.save would refuse exactly the corruption we need. */
  function writeState(project: string, reviews: unknown[], tasks: unknown[] = []) {
    const dir = join(project, '.gentle-mcp');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'state.json'), `${JSON.stringify({ ...initialState(project, NOW), tasks, reviews }, null, 2)}\n`);
  }

  function backupFiles(project: string): string[] {
    const dir = join(project, '.gentle-mcp', 'backups');
    return existsSync(dir) ? readdirSync(dir) : [];
  }

  test('doctor on a clean state exits 0 and reports it valid', () => {
    const { project } = sandbox();
    new JsonStateStore().save(project, initialState(project, NOW));
    const res = runCli(['doctor', '--project', project, '--json']);
    assert.equal(res.status, 0, res.stderr);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.exists, true);
    assert.equal(parsed.jsonValid, true);
    assert.equal(parsed.stateValid, true);
    assert.equal(parsed.invalidReviews, 0);
    assert.deepEqual(parsed.reviews, []);
  });

  test('doctor names a corrupt review entry and exits 1 without touching the file', () => {
    const { project } = sandbox();
    const task = createTask({ id: 't-1', title: 'keep me', now: NOW });
    writeState(project, [validReview('r-valid'), { id: 'r-broken' }], [task]);
    const before = readFileSync(join(project, '.gentle-mcp', 'state.json'), 'utf8');

    const json = runCli(['doctor', '--project', project, '--json']);
    assert.equal(json.status, 1, json.stderr);
    const parsed = JSON.parse(json.stdout);
    assert.equal(parsed.jsonValid, true);
    assert.equal(parsed.stateValid, false);
    assert.equal(parsed.invalidReviews, 1);
    assert.equal(parsed.repairable, true);
    assert.equal(parsed.reviews[0].valid, true);
    assert.equal(parsed.reviews[0].evidenceValid, true);
    assert.equal(parsed.reviews[1].id, 'r-broken');
    assert.equal(parsed.reviews[1].valid, false);
    assert.match(parsed.reviews[1].reason, /reviews\[1\]/);

    const human = runCli(['doctor', '--project', project]);
    assert.equal(human.status, 1);
    assert.match(human.stdout, /r-broken/);
    assert.equal(readFileSync(join(project, '.gentle-mcp', 'state.json'), 'utf8'), before, 'diagnose is read-only');
    assert.deepEqual(backupFiles(project), []);
  });

  test('doctor --repair backs up first, then rewrites state keeping tasks and valid reviews', () => {
    const { project } = sandbox();
    const task = createTask({ id: 't-1', title: 'keep me', now: NOW });
    writeState(project, [validReview('r-valid'), { id: 'r-broken' }], [task]);

    const res = runCli(['doctor', '--repair', '--project', project, '--json']);
    assert.equal(res.status, 0, res.stderr);
    const parsed = JSON.parse(res.stdout);
    assert.ok(parsed.repaired, 'a repair must be reported');
    assert.equal(existsSync(parsed.repaired.backupPath), true, 'the backup must exist on disk');
    assert.deepEqual(parsed.repaired.dropped.map((review: any) => review.id), ['r-broken']);
    assert.equal(backupFiles(project).length, 1);
    assert.match(backupFiles(project)[0], /^state-\d{8}T\d{6}Z\.json$/);

    const reloaded = new JsonStateStore().load(project);
    assert.ok(reloaded);
    assert.deepEqual(reloaded.tasks.map((t) => t.title), ['keep me']);
    assert.deepEqual(reloaded.reviews.map((r) => r.id), ['r-valid']);

    // A second repair finds nothing to drop: no new backup, no rewrite report.
    const again = runCli(['doctor', '--repair', '--project', project, '--json']);
    assert.equal(again.status, 0, again.stderr);
    assert.equal(JSON.parse(again.stdout).repaired, undefined);
    assert.equal(backupFiles(project).length, 1, 'a no-op repair must not create a backup');
  });

  test('doctor --repair refuses invalid JSON and leaves state and backups untouched', () => {
    const { project } = sandbox();
    const dir = join(project, '.gentle-mcp');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'state.json'), '{broken json');
    const res = runCli(['doctor', '--repair', '--project', project]);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /gentle-mcp doctor/);
    assert.equal(readFileSync(join(dir, 'state.json'), 'utf8'), '{broken json');
    assert.deepEqual(backupFiles(project), []);
  });

  test('doctor --repair --dry-run reports the damage and writes nothing', () => {
    const { project } = sandbox();
    writeState(project, [validReview('r-valid'), { id: 'r-broken' }]);
    const before = readFileSync(join(project, '.gentle-mcp', 'state.json'), 'utf8');

    const json = runCli(['doctor', '--repair', '--dry-run', '--project', project, '--json']);
    assert.equal(json.status, 1, 'the damage is still there, so the exit code says so');
    const parsed = JSON.parse(json.stdout);
    assert.equal(parsed.repaired, undefined, 'a dry run reports no repair');
    assert.equal(parsed.repairable, true);

    const human = runCli(['doctor', '--repair', '--dry-run', '--project', project]);
    assert.equal(human.status, 1);
    assert.match(human.stdout, /dry-run: nothing written/);

    assert.equal(readFileSync(join(project, '.gentle-mcp', 'state.json'), 'utf8'), before, 'state is untouched');
    assert.deepEqual(backupFiles(project), [], 'no backup is taken on a dry run');
  });

  test('doctor reports the stored patch pointer and object health, and --patch resolves by review id and digest', () => {
    const { project } = sandbox();
    const patch = 'diff --git a/app.txt b/app.txt\n-old line\n+new line\n';
    const diffSha256 = 'b'.repeat(64);
    writeState(project, [validReview('r-stored', diffSha256)]);
    const objectStore = new FileReviewObjectStore();
    const object = objectStore.put(project, Buffer.from(patch, 'utf8'));
    objectStore.putPatch(project, diffSha256, object);

    const json = runCli(['doctor', '--project', project, '--json']);
    assert.equal(json.status, 0, json.stderr);
    const parsed = JSON.parse(json.stdout);
    assert.deepEqual(parsed.objects, {
      root: join(project, '.gentle-mcp', 'objects'),
      total: 1,
      verified: 1,
      corrupted: [],
      unreadable: [],
    });
    assert.deepEqual(parsed.patches, [
      { reviewId: 'r-stored', diffSha256, object, present: true, verified: true },
    ]);

    const byId = runCli(['doctor', '--project', project, '--patch', 'r-stored']);
    assert.equal(byId.status, 0, byId.stderr);
    assert.equal(byId.stdout, patch);
    const byDigest = runCli(['doctor', '--project', project, '--patch', diffSha256]);
    assert.equal(byDigest.status, 0, byDigest.stderr);
    assert.equal(byDigest.stdout, patch);
  });

  test('doctor --patch refuses a missing pointer or object, and a corrupted object is reported, never repaired', () => {
    const { project } = sandbox();
    const diffSha256 = 'c'.repeat(64);
    writeState(project, [validReview('r-stored', diffSha256)]);

    const noPointer = runCli(['doctor', '--project', project, '--patch', 'r-stored']);
    assert.equal(noPointer.status, 1);
    assert.match(noPointer.stderr, /no stored patch/);
    assert.match(noPointer.stderr, /gentle-mcp doctor/, 'a refusal names its runnable continuation');

    const objectStore = new FileReviewObjectStore();
    const object = objectStore.put(project, Buffer.from('the original patch bytes', 'utf8'));
    objectStore.putPatch(project, diffSha256, object);
    unlinkSync(join(project, '.gentle-mcp', 'objects', 'sha256', object));

    const noObject = runCli(['doctor', '--project', project, '--patch', diffSha256]);
    assert.equal(noObject.status, 1);
    assert.match(noObject.stderr, /missing/);
    assert.match(noObject.stderr, /gentle-mcp doctor/);

    const rewritten = objectStore.put(project, Buffer.from('the original patch bytes', 'utf8'));
    assert.equal(rewritten, object, 'the same bytes dedupe to the same key');
    writeFileSync(join(project, '.gentle-mcp', 'objects', 'sha256', object), 'tampered');

    const corrupted = runCli(['doctor', '--project', project, '--patch', diffSha256]);
    assert.equal(corrupted.status, 1);
    assert.match(corrupted.stderr, /corrupted/);
    assert.match(corrupted.stderr, /gentle-mcp doctor/);

    const json = runCli(['doctor', '--project', project, '--json']);
    assert.equal(json.status, 1, 'a corrupted object is a doctor problem');
    assert.deepEqual(JSON.parse(json.stdout).objects.corrupted, [object]);
    assert.equal(
      readFileSync(join(project, '.gentle-mcp', 'objects', 'sha256', object), 'utf8'),
      'tampered',
      'doctor never repairs or deletes a corrupted object',
    );
  });
  test('doctor surfaces the legacy object root and exits 1 when git fails for a reason other than not-a-repository', () => {
    const { project } = sandbox();
    new JsonStateStore().save(project, initialState(project, NOW));
    // A `.git` that is neither a repository nor absent: git fails (exit 128)
    // with "invalid gitfile format", which is NOT proof of "not a repository".
    writeFileSync(join(project, '.git'), 'this is not a gitfile\n');

    const json = runCli(['doctor', '--project', project, '--json']);
    assert.equal(json.status, 1, 'an unresolved shared store is a doctor problem');
    const parsed = JSON.parse(json.stdout);
    assert.equal(parsed.objects.root, join(project, '.gentle-mcp', 'objects'));
    assert.match(parsed.objects.fallback, /git rev-parse --git-common-dir failed/);

    const human = runCli(['doctor', '--project', project]);
    assert.equal(human.status, 1);
    assert.match(human.stdout, /objects root:/);
    assert.match(human.stdout, /objects fallback:/);
  });

  test('doctor reports broken evidence and --repair keeps that review instead of dropping it', () => {
    const { project } = sandbox();
    const review = validReview('r-evidence');
    // Schema-valid but evidence-broken: the started event's timestamp no longer
    // matches its stored hash (nor the review's createdAt), while every field
    // parseReviewEntry checks stays well-formed.
    const tampered = {
      ...review,
      evidence: review.evidence.map((event) => ({ ...event, at: '2026-01-02T00:00:00.000Z' })),
    };
    writeState(project, [tampered, { id: 'r-broken' }]);

    const json = runCli(['doctor', '--project', project, '--json']);
    assert.equal(json.status, 1, 'broken evidence is a problem the exit code must report');
    const parsed = JSON.parse(json.stdout);
    assert.equal(parsed.jsonValid, true);
    assert.equal(parsed.reviews[0].valid, true, 'the entry is schema-valid');
    assert.equal(parsed.reviews[0].evidenceValid, false, 'but its evidence chain is broken');
    assert.equal(parsed.reviews[1].valid, false);

    const human = runCli(['doctor', '--project', project]);
    assert.equal(human.status, 1);
    assert.match(human.stdout, /evidence chain is broken/);

    const repaired = runCli(['doctor', '--repair', '--project', project, '--json']);
    assert.equal(repaired.status, 0, repaired.stderr);
    const report = JSON.parse(repaired.stdout);
    assert.deepEqual(report.repaired.dropped.map((r: any) => r.id), ['r-broken'], 'only the schema-invalid sibling is quarantined');

    const reloaded = new JsonStateStore().load(project);
    assert.ok(reloaded);
    assert.deepEqual(reloaded.reviews.map((r) => r.id), ['r-evidence'], 'the evidence-broken review survives the repair');
  });

  test('--repair on a verb other than doctor exits 1 and names the doctor command', () => {
    const { project } = sandbox();
    const res = runCli(['status', '--repair', '--project', project]);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /gentle-mcp doctor --repair/);
  });

  test('doctor --repair with no state file exits 0 and writes nothing', () => {
    const { project } = sandbox();
    const res = runCli(['doctor', '--repair', '--project', project, '--json']);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(JSON.parse(res.stdout).exists, false);
    assert.equal(existsSync(join(project, '.gentle-mcp', 'state.json')), false, 'a repair must not create state');
    assert.deepEqual(backupFiles(project), []);
  });

  test('doctor reports a missing state file and invalid JSON in the human report', () => {
    const { project } = sandbox();
    const missing = runCli(['doctor', '--project', project]);
    assert.equal(missing.status, 0);
    assert.match(missing.stdout, /\(missing\)/);

    const dir = join(project, '.gentle-mcp');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'state.json'), '{broken json');
    const invalid = runCli(['doctor', '--project', project]);
    assert.equal(invalid.status, 1);
    assert.match(invalid.stdout, /json: invalid:/);
  });
});

describe('CLI export / import review bundle', () => {
  const NOW = '2026-01-01T00:00:00.000Z';

  /** A project holding one verified review whose patch is stored content-addressed. */
  function seedSource() {
    const { base, project } = sandbox();
    const patch = 'diff --git a/app.txt b/app.txt\n-old line\n+new line\n';
    const diffSha256 = createHash('sha256').update('review identity').digest('hex');
    const review = createReview({ id: 'r-export', baseRef: 'HEAD', diffSha256, filesChanged: ['app.txt'], now: NOW });
    new JsonStateStore().save(project, { ...initialState(project, NOW), reviews: [review] });
    const objectStore = new FileReviewObjectStore();
    const digest = objectStore.put(project, Buffer.from(patch, 'utf8'));
    objectStore.putPatch(project, diffSha256, digest);
    return { base, project, review, patch, diffSha256, digest };
  }

  function exportToFile(project: string, out: string): void {
    const res = runCli(['export', 'r-export', '--project', project, '--out', out]);
    assert.equal(res.status, 0, res.stderr);
  }

  test('exports a verified bundle and imports it into another project', () => {
    const { base, project, patch, diffSha256, digest } = seedSource();
    const out = join(base, 'review.bundle.json');
    exportToFile(project, out);

    const bundle = readJson(out);
    assert.equal(bundle.format, 'gentle-mcp.review-bundle');
    assert.equal(bundle.version, 1);
    assert.equal(typeof bundle.exportedAt, 'string');
    assert.equal(bundle.review.id, 'r-export');
    assert.equal(bundle.patch.digest, digest);
    assert.equal(Buffer.from(bundle.patch.base64, 'base64').toString('utf8'), patch);

    // --json prints a small summary instead of the bundle.
    const summary = runCli(['export', 'r-export', '--project', project, '--json']);
    assert.equal(summary.status, 0, summary.stderr);
    assert.equal(JSON.parse(summary.stdout).digest, digest);

    const target = sandbox().project;
    const task = createTask({ id: 't-keep', title: 'keep me', now: NOW });
    new JsonStateStore().save(target, { ...initialState(target, NOW), tasks: [task] });

    const imported = runCli(['import', out, '--project', target]);
    assert.equal(imported.status, 0, imported.stderr);
    assert.match(imported.stdout, /r-export/);
    assert.match(imported.stdout, new RegExp(digest));

    const state = new JsonStateStore().load(target);
    assert.deepEqual(state?.reviews.map((review) => review.id), ['r-export']);
    assert.deepEqual(state?.tasks.map((entry) => entry.id), ['t-keep'], 'existing tasks are untouched');
    const objectStore = new FileReviewObjectStore();
    assert.equal(objectStore.patchObject(target, diffSha256), digest, 'the pointer links the review identity to the object');
    assert.equal(objectStore.get(target, digest)?.toString('utf8'), patch);
  });

  test('refuses a tampered bundle and leaves the target untouched', () => {
    const { base, project } = seedSource();
    const out = join(base, 'review.bundle.json');
    exportToFile(project, out);
    const bundle = readJson(out);
    const bytes = Buffer.from(bundle.patch.base64, 'base64');
    bytes[0] ^= 0xff;
    bundle.patch.base64 = bytes.toString('base64');
    writeFileSync(out, JSON.stringify(bundle));

    const target = sandbox().project;
    const res = runCli(['import', out, '--project', target]);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /digest/);
    assert.equal(new JsonStateStore().load(target), null, 'a refused import writes no state');
    assert.equal(existsSync(join(target, '.gentle-mcp', 'objects')), false, 'a refused import writes no object');
  });

  test('refuses a broken evidence chain on import and on export', () => {
    const { base, project } = seedSource();
    const out = join(base, 'review.bundle.json');
    exportToFile(project, out);
    const bundle = readJson(out);
    bundle.review.evidence[0].at = '2026-01-02T00:00:00.000Z';
    writeFileSync(out, JSON.stringify(bundle));

    const target = sandbox().project;
    const imported = runCli(['import', out, '--project', target]);
    assert.equal(imported.status, 1);
    assert.match(imported.stderr, /evidence/);
    assert.equal(new JsonStateStore().load(target), null);

    // The same defect in the source state: export never carries broken evidence.
    const broken = seedSource();
    const tampered = {
      ...broken.review,
      evidence: broken.review.evidence.map((event) => ({ ...event, at: '2026-01-02T00:00:00.000Z' })),
    };
    new JsonStateStore().save(broken.project, { ...initialState(broken.project, NOW), reviews: [tampered] });
    const exported = runCli(['export', 'r-export', '--project', broken.project]);
    assert.equal(exported.status, 1);
    assert.match(exported.stderr, /evidence/);
  });

  test('refuses a duplicate review id in the target', () => {
    const { base, project } = seedSource();
    const out = join(base, 'review.bundle.json');
    exportToFile(project, out);
    const target = sandbox().project;
    assert.equal(runCli(['import', out, '--project', target]).status, 0);
    const before = readFileSync(join(target, '.gentle-mcp', 'state.json'), 'utf8');

    const again = runCli(['import', out, '--project', target]);
    assert.equal(again.status, 1);
    assert.match(again.stderr, /already exists/);
    assert.equal(readFileSync(join(target, '.gentle-mcp', 'state.json'), 'utf8'), before, 'a duplicate import changes nothing');
  });

  test('refuses a malformed bundle (wrong format or version)', () => {
    const { base } = sandbox();
    const target = sandbox().project;
    const out = join(base, 'bad.bundle.json');

    writeFileSync(out, JSON.stringify({ format: 'not-a-bundle', version: 1 }));
    const wrongFormat = runCli(['import', out, '--project', target]);
    assert.equal(wrongFormat.status, 1);
    assert.match(wrongFormat.stderr, /review bundle/);

    writeFileSync(out, JSON.stringify({ format: 'gentle-mcp.review-bundle', version: 2 }));
    const wrongVersion = runCli(['import', out, '--project', target]);
    assert.equal(wrongVersion.status, 1);
    assert.match(wrongVersion.stderr, /version/);

    assert.equal(new JsonStateStore().load(target), null, 'no malformed bundle writes state');
  });
});

describe('review object store', () => {
  // The real git binary, like the CLI gate suite: sharing one common dir
  // across worktrees is only provable against real git.
  const git = (cwd: string, ...args: string[]) => {
    const res = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 60_000 });
    assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
    return String(res.stdout ?? '').trim();
  };
  // A sandbox that is a real repository with one commit (a worktree needs HEAD).
  function gitSandbox() {
    const { base, project } = sandbox();
    git(project, 'init', '-q');
    git(project, 'config', 'user.email', 'test@gentle-mcp.local');
    git(project, 'config', 'user.name', 'gentle-mcp test');
    git(project, 'config', 'commit.gpgsign', 'false');
    git(project, 'commit', '--allow-empty', '-q', '-m', 'initial');
    return { base, project };
  }

  test('stores bytes under their own sha256 and dedupes by digest', () => {
    const { project } = sandbox();
    const store = new FileReviewObjectStore();
    const bytes = Buffer.from('diff --git a/app.txt b/app.txt\n+hello\n', 'utf8');
    const digest = store.put(project, bytes);
    assert.match(digest, /^[0-9a-f]{64}$/);
    assert.equal(digest, createHash('sha256').update(bytes).digest('hex'), 'a CAS key IS the hash of the bytes');
    assert.equal(store.has(project, digest), true);
    assert.deepEqual(store.get(project, digest), bytes);
    assert.equal(store.put(project, bytes), digest);
    assert.deepEqual(store.list(project), [digest], 'storing the same bytes twice leaves one object');
    store.put(project, Buffer.from('other bytes'));
    assert.equal(store.list(project).length, 2);
    assert.equal(store.get(project, 'd'.repeat(64)), null);
  });

  test('a corrupted object is reported by health but never deleted or repaired', () => {
    const { project } = sandbox();
    const store = new FileReviewObjectStore();
    const digest = store.put(project, Buffer.from('original'));
    const path = join(project, '.gentle-mcp', 'objects', 'sha256', digest);
    writeFileSync(path, 'tampered');
    const health = store.health(project);
    assert.equal(health.total, 1);
    assert.equal(health.verified, 0);
    assert.deepEqual(health.corrupted, [digest]);
    assert.equal(readFileSync(path, 'utf8'), 'tampered', 'verify reports mismatches, it does not repair them');
  });

  test('an unreadable object is counted, not thrown, so the doctor report survives', () => {
    const { project } = sandbox();
    const store = new FileReviewObjectStore();
    const digest = store.put(project, Buffer.from('original'));
    const path = join(project, '.gentle-mcp', 'objects', 'sha256', digest);
    // A directory where the object should be: the digest-named entry exists
    // but reading it fails, the realistic shape of a locked or damaged object.
    unlinkSync(path);
    mkdirSync(path);
    const health = store.health(project);
    assert.equal(health.total, 1, 'the damaged object is still counted');
    assert.equal(health.verified, 0);
    assert.deepEqual(health.corrupted, []);
    assert.deepEqual(health.unreadable, [digest]);

    const json = runCli(['doctor', '--project', project, '--json']);
    assert.equal(json.status, 1, 'an unreadable object is a doctor problem');
    assert.deepEqual(JSON.parse(json.stdout).objects.unreadable, [digest]);
    const human = runCli(['doctor', '--project', project]);
    assert.equal(human.status, 1);
    assert.match(human.stdout, /1 unreadable/);

    // The same damage, now with a state file and a review pointing at it: the
    // per-review link must be reported, never thrown, and --patch must refuse.
    const diffSha256 = 'f'.repeat(64);
    store.putPatch(project, diffSha256, digest);
    const now = '2026-01-01T00:00:00.000Z';
    new JsonStateStore().save(project, {
      ...initialState(project, now),
      reviews: [createReview({ id: 'r-object', baseRef: 'HEAD', diffSha256, filesChanged: ['app.txt'], now })],
    });
    const withState = runCli(['doctor', '--project', project, '--json']);
    assert.equal(withState.status, 1, 'the report survives an unreadable object');
    const report = JSON.parse(withState.stdout);
    assert.equal(report.stateValid, true, 'the state itself is fine');
    assert.deepEqual(report.objects.unreadable, [digest]);
    assert.deepEqual(
      report.patches.map((patch: any) => ({ reviewId: patch.reviewId, unreadable: patch.unreadable })),
      [{ reviewId: 'r-object', unreadable: true }],
    );
    const patch = runCli(['doctor', '--project', project, '--patch', 'r-object']);
    assert.equal(patch.status, 1);
    assert.match(patch.stderr, /cannot read/);
    assert.match(patch.stderr, /gentle-mcp doctor/);
  });

  test('the patch pointer links a diff identity to its object, and a bad digest is refused', () => {
    const { project } = sandbox();
    const store = new FileReviewObjectStore();
    const diffSha256 = 'e'.repeat(64);
    assert.equal(store.patchObject(project, diffSha256), null);
    assert.deepEqual(store.patchLink(project, diffSha256), { diffSha256, present: false, verified: false });
    const digest = store.put(project, Buffer.from('patch bytes'));
    store.putPatch(project, diffSha256, digest);
    assert.equal(store.patchObject(project, diffSha256), digest);
    assert.deepEqual(store.patchLink(project, diffSha256), {
      diffSha256,
      object: digest,
      present: true,
      verified: true,
    });
    assert.throws(() => store.get(project, '..\\..\\escape'), /gentle-mcp doctor/);
    assert.throws(() => store.patchObject(project, '../escape'), /gentle-mcp doctor/);
  });

  test('in a git repository objects live under the git common dir, shared by every worktree', () => {
    const { base, project } = gitSandbox();
    const store = new FileReviewObjectStore();
    const bytes = Buffer.from('shared review evidence\n', 'utf8');
    const digest = store.put(project, bytes);
    assert.equal(
      existsSync(join(project, '.git', 'gentle-mcp', 'objects', 'sha256', digest)),
      true,
      'objects live under <git-common-dir>/gentle-mcp/objects',
    );
    assert.equal(existsSync(join(project, '.gentle-mcp')), false, 'nothing is written to the legacy per-project folder');

    const worktree = join(base, 'linked-worktree');
    git(project, 'worktree', 'add', '--detach', '-q', worktree);
    const inWorktree = new FileReviewObjectStore();
    assert.deepEqual(inWorktree.get(worktree, digest), bytes, 'a linked worktree reads the main checkout object');
    const fromWorktree = inWorktree.put(worktree, Buffer.from('written in a worktree'));
    assert.deepEqual(store.get(project, fromWorktree), Buffer.from('written in a worktree'), 'the main checkout reads a worktree object');
    assert.equal(
      existsSync(join(project, '.git', 'gentle-mcp', 'objects', 'sha256', fromWorktree)),
      true,
      'a worktree writes to the shared common dir, not its own folder',
    );
  });

  test('a legacy per-project store is still read, and new writes never go there', () => {
    const { project } = gitSandbox();
    const store = new FileReviewObjectStore();
    const legacyBytes = Buffer.from('legacy evidence');
    const legacyDigest = createHash('sha256').update(legacyBytes).digest('hex');
    const legacySha = join(project, '.gentle-mcp', 'objects', 'sha256');
    mkdirSync(legacySha, { recursive: true });
    writeFileSync(join(legacySha, legacyDigest), legacyBytes);
    const diffSha256 = 'a'.repeat(64);
    const legacyPatches = join(project, '.gentle-mcp', 'objects', 'patches');
    mkdirSync(legacyPatches, { recursive: true });
    writeFileSync(join(legacyPatches, diffSha256), `${legacyDigest}\n`);

    assert.deepEqual(store.get(project, legacyDigest), legacyBytes);
    assert.equal(store.has(project, legacyDigest), true);
    assert.deepEqual(store.list(project), [legacyDigest]);
    assert.equal(store.patchObject(project, diffSha256), legacyDigest);
    assert.deepEqual(store.patchLink(project, diffSha256), { diffSha256, object: legacyDigest, present: true, verified: true });

    const fresh = store.put(project, Buffer.from('fresh evidence'));
    assert.equal(
      existsSync(join(project, '.git', 'gentle-mcp', 'objects', 'sha256', fresh)),
      true,
      'a new object goes to the shared root',
    );
    store.putPatch(project, 'b'.repeat(64), fresh);
    assert.equal(existsSync(join(legacyPatches, 'b'.repeat(64))), false, 'a new pointer goes to the shared root');
    assert.deepEqual(readdirSync(legacySha), [legacyDigest], 'the legacy root gains nothing');
    assert.deepEqual(readdirSync(legacyPatches), [diffSha256]);

    const health = store.health(project);
    assert.equal(health.total, 2, 'health sees both roots');
    assert.equal(health.verified, 2);
    assert.deepEqual(health.corrupted, []);
  });

  test('outside a git repository the store keeps the per-project root', () => {
    const { project } = sandbox();
    const store = new FileReviewObjectStore();
    const digest = store.put(project, Buffer.from('outside git'));
    assert.equal(existsSync(join(project, '.gentle-mcp', 'objects', 'sha256', digest)), true);
    assert.equal(store.health(project).fallback, undefined, 'a confirmed non-repository has nothing to report');
  });

  test('a git failure that is not "not a repository" still writes the legacy root but is reported', () => {
    const { project } = sandbox();
    const store = new FileReviewObjectStore({
      runGit: () => {
        throw new Error('git timed out after 10s');
      },
    });
    const digest = store.put(project, Buffer.from('evidence with nowhere shared to go'));
    assert.equal(
      existsSync(join(project, '.gentle-mcp', 'objects', 'sha256', digest)),
      true,
      'the legacy root is the only writable place the store knows',
    );
    const health = store.health(project);
    assert.equal(health.root, join(project, '.gentle-mcp', 'objects'));
    assert.match(health.fallback ?? '', /git timed out after 10s/, 'the reason must be visible, not swallowed');
  });

  test('a git failure that IS "not a repository" falls back silently', () => {
    const { project } = sandbox();
    const store = new FileReviewObjectStore({
      runGit: () => {
        throw Object.assign(new Error('Command failed: git rev-parse --git-common-dir'), {
          status: 128,
          stderr: 'fatal: not a git repository (or any of the parent directories): .git\n',
        });
      },
    });
    const digest = store.put(project, Buffer.from('evidence outside any repository'));
    assert.equal(existsSync(join(project, '.gentle-mcp', 'objects', 'sha256', digest)), true);
    const health = store.health(project);
    assert.equal(health.root, join(project, '.gentle-mcp', 'objects'));
    assert.equal(health.fallback, undefined, 'a confirmed non-repository is not a problem to report');
  });
});