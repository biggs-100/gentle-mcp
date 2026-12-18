import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import * as z from 'zod/v4';

import { TOOL_CONTRACT_SCHEMAS } from '../../dist/server/create-server.js';
import { FileReviewObjectStore } from '../../dist/adapters/review-object-store.js';
import { HOST_ADAPTERS } from '../../dist/server/setup.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const readJson = (path: string) => JSON.parse(readFileSync(join(root, path), 'utf8')) as Record<string, any>;

type RpcResponse = { jsonrpc: string; id?: number; result?: any; error?: any };

// Minimal JSON-RPC client over the real stdio transport of the built entrypoint.
async function callOverStdio(entrypoint: string = join(root, 'dist/index.js')): Promise<{ initialize: RpcResponse; list: RpcResponse; call: RpcResponse }> {
  const child = spawn(process.execPath, [entrypoint], {
    cwd: root,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  try {
    const pending = new Map<number, (msg: RpcResponse) => void>();
    let buffer = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      buffer += chunk;
      let newline = buffer.indexOf('\n');
      while (newline >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line) {
          const msg = JSON.parse(line) as RpcResponse;
          if (typeof msg.id === 'number') pending.get(msg.id)?.(msg);
        }
        newline = buffer.indexOf('\n');
      }
    });
    const send = (id: number, method: string, params: unknown) =>
      new Promise<RpcResponse>((resolvePromise, reject) => {
        pending.set(id, resolvePromise);
        setTimeout(() => reject(new Error(`timeout waiting for ${method}`)), 15_000).unref();
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });

    const initialize = await send(1, 'initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'gentle-mcp-test', version: '0.0.0' },
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    const list = await send(2, 'tools/list', {});
    const call = await send(3, 'tools/call', { name: 'health', arguments: {} });
    return { initialize, list, call };
  } finally {
    child.stdin.end();
    child.kill();
  }
}

describe('MCP server over stdio', () => {
  test('initialize carries non-empty instructions under the cap, naming gentle-mcp and health', async () => {
    const { initialize } = await callOverStdio();
    const instructions = initialize.result?.instructions as string | undefined;
    assert.equal(typeof instructions, 'string', `expected instructions, got: ${JSON.stringify(initialize)}`);
    assert.ok(instructions!.length > 0 && instructions!.length < 2048);
    assert.match(instructions!, /gentle-mcp/);
    assert.match(instructions!, /health/);
    assert.ok(
      instructions!.includes('{"status":"ok","service":"gentle-mcp"}'),
      'server instructions must carry the exact canonical health payload',
    );
    assert.match(instructions!, /task_create/, 'server instructions must point multi-step work at the task tools');
    assert.match(instructions!, /skills_list/, 'server instructions must name the skills_list tool');
    assert.match(instructions!, /context_get/, 'server instructions must name the context_get tool');
    assert.match(instructions!, /review_start/, 'server instructions must name the review tools before done');
  });

  test('tools/list contains health and calling it returns ok', async () => {
    const { list, call } = await callOverStdio();
    const names = (list.result?.tools ?? []).map((tool: any) => tool.name);
    assert.ok(names.includes('health'), `tools/list names: ${JSON.stringify(names)}`);
    for (const tool of ['review_start', 'review_assess', 'review_coverage', 'review_mode', 'review_status', 'review_capture', 'review_execute', 'review_execute_plan', 'review_relay_request', 'review_relay_plan_request', 'review_relay_submit', 'review_relay_refute_request', 'review_relay_refute_submit', 'review_refute', 'review_seal', 'review_correction_start', 'review_finding_addressed', 'review_correction_validate', 'review_ack', 'review_abandon', 'review_invalidate', 'review_get', 'review_list']) {
      assert.ok(names.includes(tool), `tools/list must include ${tool}: ${JSON.stringify(names)}`);
    }
    assert.notEqual(call.result?.isError, true, JSON.stringify(call));
    const text = call.result?.content?.find((block: any) => block.type === 'text')?.text as string | undefined;
    assert.equal(typeof text, 'string', `expected a text block, got: ${JSON.stringify(call.result)}`);
    assert.equal(JSON.parse(text!).status, 'ok');
  });
});

describe('published JSON contracts', () => {
  test('contract drift check passes and the manifest lists exactly the tools/list names', async () => {
    // Spawn the generator directly, never the npm script: `npm test`
    // builds dist/ before running the suite, so dist is fresh here; and
    // re-running the build mid-suite rewrites dist/ while parallel test
    // files import from it (observed torn-dist failure: a child process
    // read a half-rebuilt dist/server/review.js). Manual runs use
    // `npm run contracts:check`, which builds first.
    const res = spawnSync(process.execPath, [join(root, 'scripts/generate-contracts.mjs'), '--check'], {
      cwd: root,
      encoding: 'utf8',
      timeout: 60_000,
    });
    assert.equal(res.status, 0, `contract drift check failed (status ${res.status}):\n${res.stdout ?? ''}\n${res.stderr ?? ''}`);
    const manifestPath = join(root, 'contracts/review-integration/v1/manifest.json');
    assert.ok(existsSync(manifestPath), `published contract manifest missing: ${manifestPath}`);
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { tools: { name: string }[] };
    const { list } = await callOverStdio();
    const names = (list.result?.tools ?? []).map((tool: any) => tool.name);
    assert.deepEqual(
      manifest.tools.map((tool) => tool.name),
      names,
      `manifest tool names must equal tools/list names in registration order: manifest=${JSON.stringify(manifest.tools.map((t) => t.name))} tools/list=${JSON.stringify(names)}`,
    );
  });
});

describe('dead code ratchet', () => {
  const loadRatchet = () => import(pathToFileURL(join(root, 'scripts/deadcode-ratchet.mjs')).href) as Promise<any>;

  test('dead code ratchet counts a second same-name unused local as new dead code', async () => {
    const { normalizeDiagnostic, diffMultisets } = await loadRatchet();
    // Two unused locals named `duplicate` in one file (different functions,
    // different line/column, both excluded from identity) normalize to the
    // same key; multiplicity must still tell them apart.
    const first = normalizeDiagnostic({ file: 'src/example.ts', code: '6133', message: "'duplicate' is declared but its value is never read." }, root);
    const second = normalizeDiagnostic({ file: 'src/example.ts', code: '6133', message: "'duplicate' is declared but its value is never read." }, root);
    assert.equal(first, 'src/example.ts TS6133 duplicate');
    assert.deepEqual(diffMultisets([first, second], [first]), {
      added: [{ entry: first, delta: 1 }],
      resolved: [],
    });
  });

  test('dead code ratchet counts one resolved duplicate when a baselined key shrinks', async () => {
    const { diffMultisets } = await loadRatchet();
    const entry = 'src/example.ts TS6133 duplicate';
    assert.deepEqual(diffMultisets([entry], [entry, entry]), {
      added: [],
      resolved: [{ entry, delta: 1 }],
    });
  });

  test('dead code ratchet is clean when current and baseline multisets are identical', async () => {
    const { diffMultisets, parseBaselineEntries } = await loadRatchet();
    const entryA = 'src/example.ts TS6133 duplicate';
    const entryB = 'src/other.ts TS6133 other';
    // Duplicate baseline lines are legal and meaningful (sorted repeats);
    // header comments and blank lines are ignored on read.
    assert.deepEqual(parseBaselineEntries(`# header\n\n${entryA}\n${entryB}\n${entryA}\n`), [entryA, entryB, entryA]);
    assert.deepEqual(diffMultisets([entryB, entryA, entryA], [entryA, entryB, entryA]), {
      added: [],
      resolved: [],
    });
  });

  test('dead code ratchet counts unquoted-fallback duplicates separately', async () => {
    const { normalizeDiagnostic, diffMultisets } = await loadRatchet();
    // 6192 names no symbol, so identity falls back to the whole message;
    // two unused import declarations in one file share that key and must
    // still count separately.
    const message = 'All imports in import declaration are unused.';
    const first = normalizeDiagnostic({ file: 'src/example.ts', code: '6192', message }, root);
    const second = normalizeDiagnostic({ file: 'src/example.ts', code: '6192', message }, root);
    assert.equal(first, `src/example.ts TS6192 ${message}`);
    assert.deepEqual(diffMultisets([first, second], [first]), {
      added: [{ entry: first, delta: 1 }],
      resolved: [],
    });
  });

  test('dead code ratchet passes: no new dead code against the frozen baseline', () => {
    // Spawn the ratchet script directly with bare node, never the npm
    // script or an npm build: re-running the build mid-suite rewrites
    // dist/ while parallel test files import from it (observed
    // torn-dist failure in the contracts drift test above). The
    // ratchet itself spawns tsc with --noEmit, so it writes nothing.
    // Manual runs use `npm run ratchet:deadcode`.
    const res = spawnSync(process.execPath, [join(root, 'scripts/deadcode-ratchet.mjs')], {
      cwd: root,
      encoding: 'utf8',
      timeout: 120_000,
    });
    assert.equal(res.status, 0, `dead code ratchet failed (status ${res.status}):\n${res.stdout ?? ''}\n${res.stderr ?? ''}`);
  });
});

describe('refusal wording ratchet', () => {
  const loadRatchet = () => import(pathToFileURL(join(root, 'scripts/refusal-ratchet.mjs')).href) as Promise<any>;

  test('refusal ratchet normalizes whitespace, CRLF, and template substitutions to stable placeholders', async () => {
    const { normalizeMessage, normalizeTemplateText } = await loadRatchet();
    assert.equal(normalizeMessage('  blocked:   run\n\tgentle-mcp  status '), 'blocked: run gentle-mcp status');
    assert.equal(normalizeMessage('a\r\nb'), 'a b');
    // A substitution normalizes to the fixed placeholder, so changing the
    // EXPRESSION does not churn the baseline; the surrounding wording does.
    assert.equal(
      normalizeTemplateText('invalid review ', [' must be a non-empty string']),
      'invalid review ${…} must be a non-empty string',
    );
    assert.equal(normalizeTemplateText('invalid review ', [' must be a string']), 'invalid review ${…} must be a string');
  });

  test('refusal ratchet classifies named continuations, by-design markers, invalid shapes, and bare refusals', async () => {
    const { classifyMessage, parseMarker } = await loadRatchet();
    assert.equal(classifyMessage('blocked: run gentle-mcp review-mode status', null), 'named');
    assert.equal(classifyMessage('stuck with no exit named', null), 'violation');

    const valid = parseMarker('// refusal:by-design world-action: the exit is an edit, not a command');
    assert.equal(valid.kind, 'valid');
    assert.equal(valid.shape, 'world-action');
    assert.equal(classifyMessage('edit the conflicted file first', valid), 'annotated');

    const unknown = parseMarker('// refusal:by-design because-reasons: trust me');
    assert.equal(unknown.kind, 'unknown-shape');
    assert.equal(classifyMessage('stuck', unknown), 'problem', 'a bogus shape must never satisfy the ratchet');

    assert.equal(parseMarker('// refusal:by-design somebody said this is fine').kind, 'malformed');
    assert.equal(parseMarker('// an unrelated comment'), null);
  });

  test('refusal ratchet multiset diff reports new, unmatched and tighten entries', async () => {
    const { diffRefusalBaseline } = await loadRatchet();
    const key = 'src/example.ts "stuck"';
    const empty = { newEntries: [], unmatched: [], tighten: [] };

    assert.deepEqual(diffRefusalBaseline({ analyzed: [key], violations: [key], compliant: [], baseline: [] }).newEntries, [
      { entry: key, delta: 1 },
    ]);
    assert.deepEqual(diffRefusalBaseline({ analyzed: [], violations: [], compliant: [], baseline: [key] }).unmatched, [
      { entry: key, delta: 1 },
    ]);
    assert.deepEqual(diffRefusalBaseline({ analyzed: [key], violations: [], compliant: [key], baseline: [key] }).tighten, [
      { entry: key, delta: 1 },
    ]);
    assert.deepEqual(diffRefusalBaseline({ analyzed: [key, key], violations: [key, key], compliant: [], baseline: [key, key] }), empty);
    // Multiplicity matters: a second identical refusal is still new.
    assert.deepEqual(diffRefusalBaseline({ analyzed: [key, key], violations: [key, key], compliant: [], baseline: [key] }).newEntries, [
      { entry: key, delta: 1 },
    ]);
  });

  test('refusal ratchet parses a baseline with header comments, blanks, repeats and CRLF', async () => {
    const { parseBaselineEntries } = await loadRatchet();
    assert.deepEqual(parseBaselineEntries('# header\r\n\r\nsrc/a.ts "x"\r\nsrc/a.ts "x"\nsrc/b.ts "y"\n'), [
      'src/a.ts "x"',
      'src/a.ts "x"',
      'src/b.ts "y"',
    ]);
  });

  test('refusal ratchet passes: refusal wording matches the frozen baseline', () => {
    // Spawn the ratchet script directly with bare node, never the npm
    // script or an npm build: re-running the build mid-suite rewrites
    // dist/ while parallel test files import from it (the same reason the
    // dead code ratchet above spawns node directly). The ratchet parses
    // src/ with the TypeScript compiler API and writes nothing in check
    // mode. Manual runs use `npm run ratchet:refusals`.
    const res = spawnSync(process.execPath, [join(root, 'scripts/refusal-ratchet.mjs')], {
      cwd: root,
      encoding: 'utf8',
      timeout: 120_000,
    });
    assert.equal(res.status, 0, `refusal ratchet failed (status ${res.status}):\n${res.stdout ?? ''}\n${res.stderr ?? ''}`);
  });
});

describe('Claude Code plugin envelope', () => {
  test('plugin.json is valid and names gentle-mcp', () => {
    const plugin = readJson('plugins/claude-code/.claude-plugin/plugin.json');
    assert.equal(plugin.name, 'gentle-mcp');
    assert.equal(typeof plugin.version, 'string');
  });

  test('.mcp.json registers the committed bundle from the plugin root, not the gitignored dist entrypoint', () => {
    const mcp = readJson('plugins/claude-code/.mcp.json');
    const server = mcp.mcpServers?.['gentle-mcp'];
    assert.equal(server?.command, 'node');
    assert.ok(
      (server?.args ?? []).some((arg: string) => arg.includes('${CLAUDE_PLUGIN_ROOT}') && arg.endsWith('server-bundle.mjs')),
      `args: ${JSON.stringify(server?.args)}`,
    );
    assert.ok(
      !(server?.args ?? []).some((arg: string) => arg.includes('dist/')),
      `marketplace clones have no dist build step, so args must not reference dist/: ${JSON.stringify(server?.args)}`,
    );
  });

  test('committed server-bundle.mjs runs the MCP server standalone over stdio', async () => {
    const bundle = join(root, 'plugins/claude-code/server-bundle.mjs');
    assert.ok(existsSync(bundle), `committed bundle missing: ${bundle}`);
    const { initialize, list } = await callOverStdio(bundle);
    assert.ok(initialize.result, `bundle initialize failed: ${JSON.stringify(initialize)}`);
    const names = (list.result?.tools ?? []).map((tool: any) => tool.name);
    for (const required of ['health', 'project_init', 'setup_status', 'skills_list', 'context_get', 'review_start']) {
      assert.ok(names.includes(required), `bundle tools/list must include ${required}: ${JSON.stringify(names)}`);
    }
  });

  test('server-bundle.mjs is byte-identical to a fresh esbuild rebuild with the build:plugin invocation', () => {
    const committedPath = join(root, 'plugins/claude-code/server-bundle.mjs');
    assert.ok(existsSync(committedPath), `committed bundle missing: ${committedPath}`);
    const require = createRequire(import.meta.url);
    const esbuildBin = join(dirname(require.resolve('esbuild/package.json')), 'bin', 'esbuild');
    const tempOut = join(mkdtempSync(join(tmpdir(), 'gentle-mcp-bundle-')), 'server-bundle.mjs');
    const res = spawnSync(
      process.execPath,
      [esbuildBin, 'src/index.ts', '--bundle', '--platform=node', '--format=esm', '--minify', `--outfile=${tempOut}`],
      { cwd: root, encoding: 'utf8', timeout: 120_000 },
    );
    assert.equal(res.status, 0, `esbuild rebuild failed: ${res.stderr ?? ''}\n${res.stdout ?? ''}`);
    const committed = readFileSync(committedPath);
    const rebuilt = readFileSync(tempOut);
    assert.ok(
      committed.equals(rebuilt),
      `committed bundle (${committed.byteLength} bytes, sha256 ${createHash('sha256').update(committed).digest('hex')}) is stale vs a fresh rebuild (${rebuilt.byteLength} bytes, sha256 ${createHash('sha256').update(rebuilt).digest('hex')}); run npm run build:plugin`,
    );
  });

  test('hooks.json wires SessionStart to the node hook script', () => {
    const hooks = readJson('plugins/claude-code/hooks/hooks.json');
    const hook = hooks.hooks?.SessionStart?.[0]?.hooks?.[0];
    assert.equal(hook?.type, 'command');
    assert.match(String(hook?.command), /node/);
    assert.match(String(hook?.command), /session-start\.mjs/);
    assert.ok(
      String(hook?.command).includes('node "${CLAUDE_PLUGIN_ROOT}/hooks/session-start.mjs"'),
      `command must quote the plugin-root path so spaces survive: ${String(hook?.command)}`,
    );
  });

  test('session-start hook emits valid hook JSON whose additionalContext names gentle-mcp and health', async () => {
    const script = join(root, 'plugins/claude-code/hooks/session-start.mjs');
    const stdout = await new Promise<string>((resolvePromise, reject) => {
      const child = execFile(process.execPath, [script], { timeout: 15_000 }, (error, out) =>
        error ? reject(error) : resolvePromise(out),
      );
      child.stdin?.end('{}\n');
    });
    const parsed = JSON.parse(stdout) as any;
    assert.equal(parsed.hookSpecificOutput?.hookEventName, 'SessionStart');
    assert.match(String(parsed.hookSpecificOutput?.additionalContext), /gentle-mcp/);
    assert.match(String(parsed.hookSpecificOutput?.additionalContext), /health/);
    assert.ok(
      String(parsed.hookSpecificOutput?.additionalContext).includes('{"status":"ok","service":"gentle-mcp"}'),
      'Claude hook context must carry the exact canonical health payload',
    );
  });
});

describe('OpenCode plugin', () => {
  test('experimental.chat.system.transform appends the gentle-mcp instructions to the system prompt', async () => {
    const pluginUrl = pathToFileURL(join(root, 'plugins/opencode/gentle-mcp.ts')).href;
    const plugin = (await import(pluginUrl)) as any;
    assert.equal(typeof plugin.GENTLE_MCP_INSTRUCTIONS, 'string');
    assert.ok(plugin.GENTLE_MCP_INSTRUCTIONS.length > 0 && plugin.GENTLE_MCP_INSTRUCTIONS.length < 2048);
    const factory = plugin.default;
    assert.equal(typeof factory, 'function');
    const hooks = await factory({});
    const output: { system: string[] } = { system: ['base prompt'] };
    await hooks['experimental.chat.system.transform']({}, output);
    assert.equal(output.system[0], 'base prompt');
    assert.ok(output.system.includes(plugin.GENTLE_MCP_INSTRUCTIONS));
    assert.match(output.system.join('\n'), /gentle-mcp/);
    assert.match(output.system.join('\n'), /health/);
    assert.ok(
      (plugin.GENTLE_MCP_INSTRUCTIONS as string).includes('{"status":"ok","service":"gentle-mcp"}'),
      'OpenCode instructions must carry the exact canonical health payload',
    );
    assert.match(plugin.GENTLE_MCP_INSTRUCTIONS as string, /task_create/, 'OpenCode instructions must point multi-step work at the task tools');
    assert.match(plugin.GENTLE_MCP_INSTRUCTIONS as string, /skills_list/, 'OpenCode instructions must name the skills_list tool');
    assert.match(plugin.GENTLE_MCP_INSTRUCTIONS as string, /context_get/, 'OpenCode instructions must name the context_get tool');
    assert.match(plugin.GENTLE_MCP_INSTRUCTIONS as string, /review_start/, 'OpenCode instructions must name the review tools before done');
    assert.match(plugin.GENTLE_MCP_INSTRUCTIONS as string, /Engram/, 'OpenCode instructions must name the separately registered Engram MCP for memory');
    assert.match(plugin.GENTLE_MCP_INSTRUCTIONS as string, /mem_save/, 'OpenCode instructions must name the Engram mem_save/mem_search tools');
  });

  test('config hook with a pre-populated config preserves other servers and replaces only the stale gentle-mcp entry', async () => {
    const pluginUrl = pathToFileURL(join(root, 'plugins/opencode/gentle-mcp.ts')).href;
    const plugin = (await import(pluginUrl)) as any;
    const hooks = await plugin.default({});
    const other = { type: 'local', command: ['other-cmd'], enabled: true };
    const fakeConfig: any = { mcp: { other, 'gentle-mcp': { type: 'local', command: ['stale-cmd'], enabled: false } } };
    await hooks.config(fakeConfig);
    assert.deepEqual(fakeConfig.mcp.other, other);
    const entry = fakeConfig.mcp['gentle-mcp'];
    assert.equal(entry.command[0], 'node');
    assert.equal(entry.enabled, true);
    assert.ok(String(entry.command[1]).replaceAll('\\', '/').endsWith('dist/index.js'));
  });

  test('config hook registers the gentle-mcp MCP server so the health tool actually exists', async () => {
    const pluginUrl = pathToFileURL(join(root, 'plugins/opencode/gentle-mcp.ts')).href;
    const plugin = (await import(pluginUrl)) as any;
    const hooks = await plugin.default({});
    assert.equal(typeof hooks.config, 'function', 'plugin must expose a config hook');
    const fakeConfig: any = {};
    await hooks.config(fakeConfig);
    const entry = fakeConfig.mcp?.['gentle-mcp'];
    assert.ok(entry, `config.mcp['gentle-mcp'] missing after config hook: ${JSON.stringify(fakeConfig)}`);
    assert.equal(entry.type, 'local');
    assert.equal(entry.enabled, true);
    assert.equal(entry.command[0], 'node');
    const entrypoint = String(entry.command[1] ?? '').replaceAll('\\', '/');
    assert.ok(entrypoint.endsWith('dist/index.js'), `command arg: ${entrypoint}`);
    assert.ok(resolve(entry.command[1]).startsWith(root), 'entrypoint must be absolute inside this repo');
    assert.ok(existsSync(entry.command[1]), `built entrypoint must exist on disk: ${entry.command[1]}`);
  });
});

describe('toolchain floor', () => {
  test('package.json engines require Node >=22.18 so .ts tests run with default type stripping', () => {
    const pkg = readJson('package.json');
    assert.equal((pkg.engines as any)?.node, '>=22.18.0');
  });

  test('the single VERSION constant matches package.json so a bump cannot be forgotten', async () => {
    const pkg = readJson('package.json');
    const { VERSION } = (await import('../../dist/version.js')) as { VERSION: string };
    assert.equal(VERSION, pkg.version, 'update src/version.ts when bumping package.json');
  });
});

describe('distribution v1', () => {
  test('.claude-plugin/marketplace.json and the plugin manifest sync name/version with package.json', () => {
    const pkg = readJson('package.json');
    assert.equal(typeof pkg.version, 'string');
    assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
    assert.equal(pkg.private, false);
    const marketplace = readJson('.claude-plugin/marketplace.json') as any;
    assert.equal(marketplace.name, 'gentle-mcp');
    assert.equal(typeof marketplace.owner?.name, 'string');
    const entry = (marketplace.plugins as any[])?.find((p) => p.name === 'gentle-mcp');
    assert.ok(entry, `marketplace plugins: ${JSON.stringify(marketplace.plugins)}`);
    assert.equal(entry.version, pkg.version, 'marketplace plugin version must sync with package.json');
    assert.equal(entry.source, './plugins/claude-code');
    const pluginPath = join(root, entry.source, '.claude-plugin', 'plugin.json');
    assert.ok(existsSync(pluginPath), `marketplace source path must exist with a plugin.json: ${pluginPath}`);
    const plugin = JSON.parse(readFileSync(pluginPath, 'utf8')) as any;
    assert.equal(plugin.name, 'gentle-mcp');
    assert.equal(plugin.version, pkg.version, 'plugin.json version must sync with package.json');
  });

  test('npm pack --dry-run ships dist, plugins and skills, and excludes src, tests, node_modules and odd', () => {
    const npmCli = process.env.npm_execpath ?? join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
    const res = spawnSync(process.execPath, [npmCli, 'pack', '--dry-run', '--json'], { cwd: root, encoding: 'utf8', timeout: 120_000 });
    assert.equal(res.status, 0, `${res.stderr ?? ''}\n${res.stdout ?? ''}`);
    const stdout = String(res.stdout ?? '');
    // Newer npm may print notices after the JSON (including brackets);
    // extract the first complete JSON value by bracket depth, string-aware.
    // npm <=11 prints an array of pack entries; npm 12 prints an object
    // keyed by package name. Accept both shapes.
    const starts = [stdout.indexOf('['), stdout.indexOf('{')].filter((i) => i >= 0);
    const start = Math.min(...starts);
    let depth = 0;
    let end = -1;
    let inString = false;
    let escaped = false;
    for (let i = start; i < stdout.length; i += 1) {
      const ch = stdout[i];
      if (escaped) { escaped = false; continue; }
      if (inString) {
        if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === '[' || ch === '{') depth += 1;
      else if (ch === ']' || ch === '}') {
        depth -= 1;
        if (depth === 0) { end = i; break; }
      }
    }
    assert.ok(end > start, 'npm pack --json output must contain a complete JSON value');
    const parsed = JSON.parse(stdout.slice(start, end + 1)) as
      | Array<{ files: Array<{ path: string }> }>
      | Record<string, { files: Array<{ path: string }> }>;
    const entry = Array.isArray(parsed) ? parsed[0] : (parsed['gentle-mcp-server'] ?? Object.values(parsed)[0]);
    const files = (entry?.files ?? []).map((f) => f.path.replaceAll('\\', '/'));
    assert.ok(files.length > 0, 'npm pack must list files');
    for (const required of [
      'dist/cli.js',
      'dist/index.js',
      'plugins/claude-code/.claude-plugin/plugin.json',
      'plugins/claude-code/server-bundle.mjs',
      'plugins/opencode/gentle-mcp.ts',
      'skills/workflow/SKILL.md',
      'skills/review/SKILL.md',
      'README.md',
      'LICENSE',
    ]) {
      assert.ok(files.includes(required), `pack must include ${required}; got: ${JSON.stringify(files)}`);
    }
    for (const bannedPrefix of ['src/', 'tests/', 'node_modules/', 'odd/']) {
      assert.ok(!files.some((f) => f.startsWith(bannedPrefix)), `pack must exclude ${bannedPrefix}; got: ${JSON.stringify(files.filter((f) => f.startsWith(bannedPrefix)))}`);
    }
  });
});

// Sequential tools/call over one stdio session; returns the parsed text-JSON of each call.
async function callMcpTools(calls: Array<{ name: string; args: Record<string, unknown> }>, env?: Record<string, string>): Promise<any[]> {
  const child = spawn(process.execPath, [join(root, 'dist/index.js')], {
    cwd: root,
    stdio: ['pipe', 'pipe', 'pipe'],
    ...(env === undefined ? {} : { env: { ...process.env, ...env } }),
  });
  try {
    const pending = new Map<number, (msg: RpcResponse) => void>();
    let buffer = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      buffer += chunk;
      let newline = buffer.indexOf('\n');
      while (newline >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line) {
          const msg = JSON.parse(line) as RpcResponse;
          if (typeof msg.id === 'number') pending.get(msg.id)?.(msg);
        }
        newline = buffer.indexOf('\n');
      }
    });
    const send = (id: number, method: string, params: unknown) =>
      new Promise<RpcResponse>((resolvePromise, reject) => {
        pending.set(id, resolvePromise);
        setTimeout(() => reject(new Error(`timeout waiting for ${method}`)), 15_000).unref();
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });
    await send(1, 'initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'gentle-mcp-test', version: '0.0.0' },
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    const results: any[] = [];
    let id = 1;
    for (const call of calls) {
      const res = await send(++id, 'tools/call', { name: call.name, arguments: call.args });
      assert.notEqual(res.result?.isError, true, `${call.name} failed: ${JSON.stringify(res)}`);
      const text = res.result?.content?.find((block: any) => block.type === 'text')?.text;
      results.push(JSON.parse(text));
    }
    return results;
  } finally {
    child.stdin.end();
    child.kill();
  }
}

function tempProject(): string {
  const project = join(mkdtempSync(join(tmpdir(), 'gentle-mcp-mcp-')), 'project');
  mkdirSync(project);
  return project;
}

describe('project tools over stdio', () => {
  test('setup_status before init reports initialized=false and creates nothing on disk', async () => {
    const project = tempProject();
    const [status] = await callMcpTools([{ name: 'setup_status', args: { projectPath: project } }]);
    assert.equal(status.initialized, false);
    assert.equal(existsSync(join(project, '.gentle-mcp', 'state.json')), false);
  });

  test('setup_status carries the cached update advisory when one exists and omits it otherwise', async () => {
    const project = tempProject();
    const home = mkdtempSync(join(tmpdir(), 'gentle-mcp-home-'));
    const [withoutCache] = await callMcpTools([{ name: 'setup_status', args: { projectPath: project } }], { GENTLE_MCP_HOME: home });
    assert.equal('update' in withoutCache, false);
    const cacheDir = join(home, '.gentle-mcp');
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(
      join(cacheDir, 'update-check.json'),
      JSON.stringify({ schemaVersion: 1, checkedAt: new Date().toISOString(), channel: 'latest', latestVersion: '9.9.9' }),
    );
    const [withCache] = await callMcpTools([{ name: 'setup_status', args: { projectPath: project } }], { GENTLE_MCP_HOME: home });
    assert.equal(withCache.update.latestVersion, '9.9.9');
    assert.equal(withCache.update.channel, 'latest');
    assert.equal(withCache.update.stale, false);
  });

  test('setup_status detects hosts present in the home directory and reports none for an empty home', async () => {
    const project = tempProject();
    const home = mkdtempSync(join(tmpdir(), 'gentle-mcp-detect-home-'));
    const env = { HOME: home, USERPROFILE: home };
    const [empty] = await callMcpTools([{ name: 'setup_status', args: { projectPath: project } }], env);
    assert.deepEqual(empty.detectedHosts, []);
    mkdirSync(join(home, '.config', 'opencode'), { recursive: true });
    const [ocOnly] = await callMcpTools([{ name: 'setup_status', args: { projectPath: project } }], env);
    assert.deepEqual(ocOnly.detectedHosts, ['opencode']);
    writeFileSync(join(home, '.claude.json'), '{}');
    const [both] = await callMcpTools([{ name: 'setup_status', args: { projectPath: project } }], env);
    assert.deepEqual(both.detectedHosts, ['claude', 'opencode']);
    mkdirSync(join(home, '.pi', 'agent'), { recursive: true });
    const [all] = await callMcpTools([{ name: 'setup_status', args: { projectPath: project } }], env);
    assert.deepEqual(all.detectedHosts, ['claude', 'opencode', 'pi']);
  });

  test('setup_status detectedHosts schema enum equals the host registry ids', () => {
    const output = TOOL_CONTRACT_SCHEMAS.find((tool) => tool.name === 'setup_status')!.output;
    const json = z.toJSONSchema(output) as any;
    assert.deepEqual(json.properties.detectedHosts.items.enum, Object.keys(HOST_ADAPTERS));
    assert.deepEqual(json.properties.detectedHosts.items.enum, ['claude', 'opencode', 'pi']);
  });

  test('project_init creates state once: a second call returns the same createdAt, then setup_status reports the record', async () => {
    const project = tempProject();
    const [first, second, status] = await callMcpTools([
      { name: 'project_init', args: { projectPath: project } },
      { name: 'project_init', args: { projectPath: project } },
      { name: 'setup_status', args: { projectPath: project } },
    ]);
    assert.equal(first.initialized, true);
    assert.equal(second.initialized, true);
    assert.equal(second.createdAt, first.createdAt);
    assert.equal(status.initialized, true);
    assert.equal(status.createdAt, first.createdAt);
    assert.equal(
      String(status.projectPath).replaceAll('\\', '/'),
      project.replaceAll('\\', '/'),
    );
    assert.ok(existsSync(join(project, '.gentle-mcp', 'state.json')));
  });

  test('setup_status keeps a pi setup record instead of stripping it (ADR 0048)', async () => {
    const project = tempProject();
    const [first] = await callMcpTools([{ name: 'project_init', args: { projectPath: project } }]);
    assert.equal(first.initialized, true);
    const statePath = join(project, '.gentle-mcp', 'state.json');
    const state = JSON.parse(readFileSync(statePath, 'utf8')) as Record<string, any>;
    const piRecord = {
      configPath: '/cfg/pi/mcp.json',
      entrypoint: '/repo/dist/index.js',
      registeredAt: '2026-01-02T00:00:00.000Z',
    };
    state.setups = { ...state.setups, pi: piRecord };
    writeFileSync(statePath, JSON.stringify(state));
    const [status] = await callMcpTools([{ name: 'setup_status', args: { projectPath: project } }]);
    assert.equal(status.initialized, true);
    assert.deepEqual(status.setups.pi, piRecord);
  });
});

// Sequential task flow over one stdio session; unlike callMcpTools it surfaces
// tool errors instead of asserting them away, so the evidence gate is visible.
async function runTaskFlow(project: string) {
  const child = spawn(process.execPath, [join(root, 'dist/index.js')], { cwd: root, stdio: ['pipe', 'pipe', 'pipe'] });
  let nextId = 1;
  const results: any[] = [];
  try {
    const pending = new Map<number, (msg: RpcResponse) => void>();
    let buffer = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      buffer += chunk;
      let newline = buffer.indexOf('\n');
      while (newline >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line) {
          const msg = JSON.parse(line) as RpcResponse;
          if (typeof msg.id === 'number') pending.get(msg.id)?.(msg);
        }
        newline = buffer.indexOf('\n');
      }
    });
    const send = (method: string, params: unknown) =>
      new Promise<RpcResponse>((resolvePromise, reject) => {
        const id = nextId++;
        pending.set(id, resolvePromise);
        setTimeout(() => reject(new Error(`timeout waiting for ${method}`)), 15_000).unref();
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });
    const call = async (name: string, args: Record<string, unknown>) => {
      const res = await send('tools/call', { name, arguments: args });
      const text = res.result?.content?.find((block: any) => block.type === 'text')?.text as string | undefined;
      const entry = { result: res.result, parsed: text ? JSON.parse(text) : undefined };
      results.push(entry);
      return entry;
    };
    await send('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'gentle-mcp-test', version: '0.0.0' },
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);

    const created = await call('task_create', { projectPath: project, title: '  Ship workflow  ', requirement: 'R1' });
    const taskId = created.parsed?.task?.id as string;
    const started = await call('task_transition', { projectPath: project, taskId, to: 'in_progress', reason: 'starting now' });
    const doneTooEarly = await call('task_transition', { projectPath: project, taskId, to: 'done' });
    const attached = await call('task_attach_evidence', {
      projectPath: project, taskId, kind: 'note', ref: 'npm test green', summary: 'local run',
    });
    writeFileSync(join(project, 'evidence.txt'), 'file evidence bytes\n');
    const attachedFile = await call('task_attach_evidence', {
      projectPath: project, taskId, kind: 'file', ref: 'evidence.txt', summary: 'log file',
    });
    const done = await call('task_transition', { projectPath: project, taskId, to: 'done', reason: 'evidence attached' });
    const attachAfterDone = await call('task_attach_evidence', { projectPath: project, taskId, kind: 'note', ref: 'too late' });
    const listDone = await call('task_list', { projectPath: project, status: 'done' });
    const listPending = await call('task_list', { projectPath: project, status: 'pending' });
    const fetched = await call('task_get', { projectPath: project, taskId });
    const missing = await call('task_get', { projectPath: project, taskId: 'no-such-task' });
    return { created, started, doneTooEarly, attached, attachedFile, done, attachAfterDone, listDone, listPending, fetched, missing };
  } finally {
    child.stdin.end();
    child.kill();
  }
}

// File-evidence flow over one stdio session; surfaces tool errors like
// runTaskFlow so a rejected file ref is visible instead of asserted away.
async function runFileEvidenceFlow(project: string, ref: string) {
  const child = spawn(process.execPath, [join(root, 'dist/index.js')], { cwd: root, stdio: ['pipe', 'pipe', 'pipe'] });
  let nextId = 1;
  try {
    const pending = new Map<number, (msg: RpcResponse) => void>();
    let buffer = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      buffer += chunk;
      let newline = buffer.indexOf('\n');
      while (newline >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line) {
          const msg = JSON.parse(line) as RpcResponse;
          if (typeof msg.id === 'number') pending.get(msg.id)?.(msg);
        }
        newline = buffer.indexOf('\n');
      }
    });
    const send = (method: string, params: unknown) =>
      new Promise<RpcResponse>((resolvePromise, reject) => {
        const id = nextId++;
        pending.set(id, resolvePromise);
        setTimeout(() => reject(new Error(`timeout waiting for ${method}`)), 15_000).unref();
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });
    const call = async (name: string, args: Record<string, unknown>) => {
      const res = await send('tools/call', { name, arguments: args });
      const text = res.result?.content?.find((block: any) => block.type === 'text')?.text as string | undefined;
      return { result: res.result, parsed: text ? JSON.parse(text) : undefined };
    };
    await send('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'gentle-mcp-test', version: '0.0.0' },
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);

    const created = await call('task_create', { projectPath: project, title: 'File evidence' });
    const taskId = created.parsed?.task?.id as string;
    assert.equal(typeof taskId, 'string', `task_create must return a task id: ${JSON.stringify(created.result)}`);
    const attached = await call('task_attach_evidence', { projectPath: project, taskId, kind: 'file', ref });
    const fetched = await call('task_get', { projectPath: project, taskId });
    return { created, attached, fetched };
  } finally {
    child.stdin.end();
    child.kill();
  }
}

describe('workflow task tools over stdio', () => {
  test('task_create auto-initializes state and the evidence gate blocks done until evidence is attached', async () => {
    const project = tempProject();
    const flow = await runTaskFlow(project);

    assert.ok(existsSync(join(project, '.gentle-mcp', 'state.json')), 'task_create must auto-initialize project state');
    assert.equal(flow.created.parsed.ok, true, JSON.stringify(flow.created.result));
    assert.equal(flow.created.parsed.task.title, 'Ship workflow', 'title is trimmed by the domain');
    assert.equal(flow.created.parsed.task.status, 'pending');
    const taskId = flow.created.parsed.task.id as string;

    assert.equal(flow.started.parsed.task.status, 'in_progress');
    assert.equal(flow.started.parsed.task.lastReason, 'starting now');

    assert.equal(flow.doneTooEarly.result?.isError, true, JSON.stringify(flow.doneTooEarly.result));
    assert.equal(flow.doneTooEarly.parsed?.ok, false);
    assert.match(String(flow.doneTooEarly.parsed?.error), /without file evidence/);
    assert.equal(flow.doneTooEarly.result?.structuredContent?.ok, false);

    const expectedSha = createHash('sha256').update('npm test green', 'utf8').digest('hex');
    assert.equal(flow.attached.parsed.task.evidence.length, 1);
    assert.equal(flow.attached.parsed.task.evidence[0].kind, 'note');
    assert.equal(flow.attached.parsed.task.evidence[0].sha256, expectedSha);
    assert.equal(flow.attachedFile.parsed.task.evidence.length, 2);
    assert.equal(flow.attachedFile.parsed.task.evidence[1].kind, 'file');
    assert.equal(
      flow.attachedFile.parsed.task.evidence[1].sha256,
      createHash('sha256').update('file evidence bytes\n', 'utf8').digest('hex'),
    );

    assert.equal(flow.done.parsed.task.status, 'done');
    assert.equal(flow.done.parsed.task.lastReason, 'evidence attached');

    assert.equal(flow.attachAfterDone.result?.isError, true, JSON.stringify(flow.attachAfterDone.result));
    assert.match(String(flow.attachAfterDone.parsed?.error), /cannot attach evidence/);

    assert.deepEqual(flow.listDone.parsed.tasks.map((t: any) => t.id), [taskId]);
    assert.equal(flow.listDone.parsed.tasks[0].evidenceCount, 2);
    assert.deepEqual(flow.listPending.parsed.tasks, []);

    assert.equal(flow.fetched.parsed.task.evidence[0].sha256, expectedSha);

    assert.equal(flow.missing.result?.isError, true, JSON.stringify(flow.missing.result));
    assert.equal(flow.missing.parsed?.ok, false);
    assert.match(String(flow.missing.parsed?.error), /task not found/);
  });

  test('file evidence over stdio stores the sha256 of the file bytes and task_get shows it', async () => {
    const project = tempProject();
    const bytes = Buffer.concat([Buffer.from('known file evidence', 'utf8'), Buffer.from([0x00, 0xff, 0x0a])]);
    writeFileSync(join(project, 'evidence.bin'), bytes);
    const flow = await runFileEvidenceFlow(project, 'evidence.bin');

    const expectedSha = createHash('sha256').update(bytes).digest('hex');
    assert.notEqual(flow.attached.result?.isError, true, JSON.stringify(flow.attached.result));
    assert.equal(flow.attached.parsed?.ok, true, JSON.stringify(flow.attached.result));
    assert.equal(flow.attached.parsed.task.evidence.length, 1);
    assert.equal(flow.attached.parsed.task.evidence[0].kind, 'file');
    assert.equal(flow.attached.parsed.task.evidence[0].ref, 'evidence.bin');
    assert.equal(flow.attached.parsed.task.evidence[0].sha256, expectedSha);
    assert.equal(flow.fetched.parsed.task.evidence[0].sha256, expectedSha, 'task_get must show the stored file evidence');
  });

  test('file evidence over stdio rejects an escaping ref with isError structured ok:false and records nothing', async () => {
    const project = tempProject();
    writeFileSync(join(dirname(project), 'outside.txt'), 'outside the project\n');
    const flow = await runFileEvidenceFlow(project, '../outside.txt');

    assert.equal(flow.attached.result?.isError, true, JSON.stringify(flow.attached.result));
    assert.equal(flow.attached.parsed?.ok, false);
    assert.equal(flow.attached.result?.structuredContent?.ok, false);
    assert.match(String(flow.attached.parsed?.error), /escapes project root/);
    assert.deepEqual(flow.fetched.parsed.task.evidence, [], 'an escaping file ref must record no evidence');
  });

  test('command evidence stores outputSha256 and file-kind output is rejected', async () => {
    const project = tempProject();
    writeFileSync(join(project, 'evidence.txt'), 'file bytes\n');
    const created = (await runGenericSession([
      { method: 'tools/call', params: { name: 'task_create', arguments: { projectPath: project, title: 'Command evidence' } } },
    ])).responses[0];
    const taskId = parsedTool(created).task.id as string;
    const [, attached, doneEarly, badKind] = (await runGenericSession([
      { method: 'tools/call', params: { name: 'task_transition', arguments: { projectPath: project, taskId, to: 'in_progress' } } },
      { method: 'tools/call', params: { name: 'task_attach_evidence', arguments: { projectPath: project, taskId, kind: 'command', ref: 'npm test', output: 'green output' } } },
      { method: 'tools/call', params: { name: 'task_transition', arguments: { projectPath: project, taskId, to: 'done' } } },
      { method: 'tools/call', params: { name: 'task_attach_evidence', arguments: { projectPath: project, taskId, kind: 'file', ref: 'evidence.txt', output: 'not for files' } } },
    ])).responses;
    const parsed = parsedTool(attached);
    assert.equal(parsed.ok, true, JSON.stringify(attached.result));
    assert.equal(parsed.task.evidence[0].sha256, createHash('sha256').update('npm test', 'utf8').digest('hex'));
    assert.equal(parsed.task.evidence[0].outputSha256, createHash('sha256').update('green output', 'utf8').digest('hex'));
    assert.equal(doneEarly.result?.isError, true, 'command evidence alone must not satisfy the done gate');
    assert.match(String(parsedTool(doneEarly)?.error), /without file evidence/);
    assert.equal(badKind.result?.isError, true);
    assert.match(String(parsedTool(badKind)?.error), /output is only supported for command/);
  });
});

// Generic stdio session: sends arbitrary JSON-RPC requests after initialize
// and returns the raw responses, so protocol errors stay visible.
async function runGenericSession(
  requests: Array<{ method: string; params: unknown }>,
  env?: Record<string, string>,
): Promise<{ initialize: RpcResponse; responses: RpcResponse[] }> {
  const child = spawn(process.execPath, [join(root, 'dist/index.js')], {
    cwd: root,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: env === undefined ? process.env : { ...process.env, ...env },
  });
  try {
    const pending = new Map<number, (msg: RpcResponse) => void>();
    let buffer = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      buffer += chunk;
      let newline = buffer.indexOf('\n');
      while (newline >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line) {
          const msg = JSON.parse(line) as RpcResponse;
          if (typeof msg.id === 'number') pending.get(msg.id)?.(msg);
        }
        newline = buffer.indexOf('\n');
      }
    });
    let nextId = 1;
    const send = (method: string, params: unknown) =>
      new Promise<RpcResponse>((resolvePromise, reject) => {
        const id = nextId++;
        pending.set(id, resolvePromise);
        setTimeout(() => reject(new Error(`timeout waiting for ${method}`)), 15_000).unref();
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });
    const initialize = await send('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'gentle-mcp-test', version: '0.0.0' },
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    const responses: RpcResponse[] = [];
    for (const request of requests) responses.push(await send(request.method, request.params));
    return { initialize, responses };
  } finally {
    child.stdin.end();
    child.kill();
  }
}

function parsedTool(response: RpcResponse): any {
  const text = response.result?.content?.find((block: any) => block.type === 'text')?.text as string | undefined;
  return text ? JSON.parse(text) : undefined;
}

function runHook(script: string, payload: unknown): Promise<{ status: number | null; stdout: string }> {
  return new Promise((resolvePromise) => {
    const child = execFile(process.execPath, [script], { timeout: 20_000 }, (error, stdout) => {
      resolvePromise({ status: error ? (typeof (error as any).code === 'number' ? (error as any).code : 1) : 0, stdout: String(stdout ?? '') });
    });
    child.stdin?.end(`${JSON.stringify(payload)}\n`);
  });
}

describe('prompts over stdio', () => {
  test('prompts/list advertises the three prompts and prompts/get returns tool-directed user messages', async () => {
    const { responses } = await runGenericSession([
      { method: 'prompts/list', params: {} },
      { method: 'prompts/get', params: { name: 'workflow-start', arguments: { title: 'Ship the thing', requirement: 'R1' } } },
      { method: 'prompts/get', params: { name: 'review-session', arguments: {} } },
      { method: 'prompts/get', params: { name: 'context-brief', arguments: {} } },
      { method: 'prompts/get', params: { name: 'no-such-prompt', arguments: {} } },
    ]);
    const names = (responses[0].result?.prompts ?? []).map((p: any) => p.name).sort();
    assert.deepEqual(names, ['context-brief', 'review-session', 'workflow-start']);
    const textOf = (res: any) => res.result?.messages?.[0]?.content?.text as string;
    assert.equal(responses[1].result?.messages?.[0]?.role, 'user');
    assert.match(textOf(responses[1]), /Ship the thing/);
    assert.match(textOf(responses[1]), /R1/);
    assert.match(textOf(responses[1]), /task_create/);
    assert.match(textOf(responses[2]), /review_start/);
    assert.match(textOf(responses[2]), /seal/);
    assert.match(textOf(responses[2]), /unrefuted blocker/);
    assert.match(textOf(responses[2]), /refuted/);
    assert.match(textOf(responses[2]), /review_refute/);
    assert.doesNotMatch(textOf(responses[2]), /a blocker yields/);
    assert.match(textOf(responses[3]), /context_get/);
    assert.match(textOf(responses[3]), /skills_list/);
    assert.ok(responses[4].error, 'unknown prompt must answer with an error');
  });
});

describe('skills tools over stdio', () => {
  test('skills_list returns the canonical workflow skill with resource digests matching file bytes', async () => {
    const project = tempProject();
    const [res] = (await runGenericSession([
      { method: 'tools/call', params: { name: 'skills_list', arguments: { projectPath: project } } },
    ])).responses;
    const parsed = parsedTool(res);
    assert.equal(parsed?.ok, true, JSON.stringify(res.result));
    assert.equal(parsed.ttlMs, 300000);
    assert.equal(parsed.cacheScope, 'public');
    const workflow = (parsed.skills as any[]).find((s) => s.name === 'workflow');
    assert.ok(workflow, `skills: ${JSON.stringify(parsed.skills)}`);
    assert.equal(workflow.uri, 'skill://workflow/SKILL.md');
    const transitions = readFileSync(join(root, 'skills', 'workflow', 'references', 'transitions.md'));
    const entry = (workflow.resources as any[]).find((r) => r.uri === 'skill://workflow/references/transitions.md');
    assert.ok(entry, `resources: ${JSON.stringify(workflow.resources)}`);
    assert.equal(entry.digest, `sha256:${createHash('sha256').update(transitions).digest('hex')}`);
    assert.equal(entry.size, transitions.byteLength);
  });

  test('skills_get finds a project-local skill and reports an unknown name as structured ok:false', async () => {
    const project = tempProject();
    const localDir = join(project, '.agents', 'skills', 'local-thing');
    mkdirSync(localDir, { recursive: true });
    writeFileSync(join(localDir, 'SKILL.md'), '---\nname: local-thing\ndescription: Local only.\n---\n\nBody.\n');
    const [found, missing] = (await runGenericSession([
      { method: 'tools/call', params: { name: 'skills_get', arguments: { name: 'local-thing', projectPath: project } } },
      { method: 'tools/call', params: { name: 'skills_get', arguments: { name: 'no-such-skill', projectPath: project } } },
    ])).responses;
    assert.equal(parsedTool(found)?.ok, true, JSON.stringify(found.result));
    assert.equal(parsedTool(found).skill.name, 'local-thing');
    assert.equal(missing.result?.isError, true, JSON.stringify(missing.result));
    assert.equal(parsedTool(missing)?.ok, false);
    assert.match(String(parsedTool(missing)?.error), /no-such-skill/);
  });
});

describe('skills resources and protocol extension over stdio', () => {
  test('initialize advertises the io.modelcontextprotocol/skills extension capability', async () => {
    const { initialize } = await runGenericSession([]);
    const extensions = initialize.result?.capabilities?.extensions;
    assert.ok(extensions && typeof extensions === 'object', JSON.stringify(initialize.result?.capabilities));
    assert.ok('io.modelcontextprotocol/skills' in extensions, `capabilities: ${JSON.stringify(initialize.result?.capabilities)}`);
  });

  test('skills/list and skills/get protocol methods return the workflow entry', async () => {
    const { responses } = await runGenericSession([
      { method: 'skills/list', params: {} },
      { method: 'skills/get', params: { uri: 'skill://workflow/SKILL.md' } },
    ]);
    const [list, get] = responses;
    assert.equal(list.error, undefined, JSON.stringify(list));
    const listed = (list.result?.skills ?? []).find((s: any) => s.frontmatter?.name === 'workflow');
    assert.ok(listed, `skills/list result: ${JSON.stringify(list.result)}`);
    assert.equal(listed.uri, 'skill://workflow/SKILL.md');
    assert.equal(get.error, undefined, JSON.stringify(get));
    assert.equal(get.result?.skill?.frontmatter?.name, 'workflow');
    assert.ok(
      (get.result?.skill?.resources ?? []).some((r: any) => r.uri === 'skill://workflow/references/transitions.md'),
      `skills/get resources: ${JSON.stringify(get.result?.skill?.resources)}`,
    );
  });

  test('resources/read skill://workflow/SKILL.md returns the markdown text with text/markdown mime', async () => {
    const { responses } = await runGenericSession([
      { method: 'resources/read', params: { uri: 'skill://workflow/SKILL.md' } },
    ]);
    const [res] = responses;
    assert.equal(res.error, undefined, JSON.stringify(res));
    const content = res.result?.contents?.[0];
    assert.equal(content?.mimeType, 'text/markdown', JSON.stringify(res.result));
    assert.match(String(content?.text), /name: workflow/);
    assert.match(String(content?.text), /# Workflow/);
  });

  test('resources/read for an unknown skill or file returns a proper MCP error', async () => {
    const { responses } = await runGenericSession([
      { method: 'resources/read', params: { uri: 'skill://nope/SKILL.md' } },
      { method: 'resources/read', params: { uri: 'skill://workflow/references/nope.md' } },
    ]);
    for (const res of responses) {
      assert.ok(res.error, `expected a JSON-RPC error, got: ${JSON.stringify(res)}`);
    }
  });
});

describe('context_get tool over stdio', () => {
  test('context_get on an uninitialized project reports initialized=false and creates no state file', async () => {
    const project = tempProject();
    const [res] = (await runGenericSession([
      { method: 'tools/call', params: { name: 'context_get', arguments: { projectPath: project } } },
    ])).responses;
    const parsed = parsedTool(res);
    assert.equal(parsed?.ok, true, JSON.stringify(res.result));
    assert.equal(parsed.context.initialized, false);
    assert.deepEqual(parsed.context.openTasks, []);
    assert.deepEqual(parsed.context.setups, []);
    assert.ok(parsed.context.skills.some((s: any) => s.name === 'workflow'));
    assert.equal(typeof parsed.text, 'string');
    assert.equal(existsSync(join(project, '.gentle-mcp', 'state.json')), false, 'context_get must not create state');
  });

  test('context_get text contains an open task title, respects budgetChars, and caps tasks with maxTasks', async () => {
    const project = tempProject();
    await callMcpTools([
      { name: 'task_create', args: { projectPath: project, title: 'First open task' } },
      { name: 'task_create', args: { projectPath: project, title: 'Second open task' } },
      { name: 'task_create', args: { projectPath: project, title: 'Third open task' } },
    ]);
    const [full, tiny, capped] = (await runGenericSession([
      { method: 'tools/call', params: { name: 'context_get', arguments: { projectPath: project } } },
      { method: 'tools/call', params: { name: 'context_get', arguments: { projectPath: project, budgetChars: 80 } } },
      { method: 'tools/call', params: { name: 'context_get', arguments: { projectPath: project, maxTasks: 1 } } },
    ])).responses.map(parsedTool);
    assert.equal(full?.ok, true);
    assert.equal(full.context.initialized, true);
    assert.equal(full.context.openTasks.length, 3);
    assert.ok(String(full.text).includes('First open task'), `text: ${full.text}`);
    assert.ok((full.text as string).length <= 6000, 'default budget is 6000 chars');
    assert.equal(tiny?.ok, true);
    assert.ok((tiny.text as string).length <= 80, `tiny-budget text length ${String(tiny.text).length} must be <= 80`);
    assert.equal(capped?.ok, true);
    assert.equal(capped.context.openTasks.length, 1);
    assert.equal(capped.context.openTasks[0].title, 'First open task');
    assert.ok(String(capped.text).includes('First open task'));
    assert.ok(!String(capped.text).includes('Third open task'), 'maxTasks cap must also bound the rendered text');
  });
});

describe('SessionStart hook context injection', () => {
  test('hook with cwd of a project with an open task injects the static notice plus that task', async () => {
    const project = tempProject();
    await callMcpTools([{ name: 'task_create', args: { projectPath: project, title: 'Hook visible task' } }]);
    const script = join(root, 'plugins', 'claude-code', 'hooks', 'session-start.mjs');
    const { status, stdout } = await runHook(script, { cwd: project });
    assert.equal(status, 0, stdout);
    const parsed = JSON.parse(stdout) as any;
    const context = String(parsed.hookSpecificOutput?.additionalContext ?? '');
    assert.ok(context.includes('{"status":"ok","service":"gentle-mcp"}'), 'static health payload must be present');
    assert.ok(context.includes('Hook visible task'), `additionalContext must contain the open task title: ${context}`);
  });

  test('hook copied alone to a temp plugin layout (no dist) still exits 0 with only the static notice', async () => {
    const project = tempProject();
    await callMcpTools([{ name: 'task_create', args: { projectPath: project, title: 'Hook hidden task' } }]);
    const layout = join(mkdtempSync(join(tmpdir(), 'gentle-mcp-hook-')), 'plugins', 'claude-code', 'hooks');
    mkdirSync(layout, { recursive: true });
    const copied = join(layout, 'session-start.mjs');
    copyFileSync(join(root, 'plugins', 'claude-code', 'hooks', 'session-start.mjs'), copied);
    const { status, stdout } = await runHook(copied, { cwd: project });
    assert.equal(status, 0, stdout);
    const parsed = JSON.parse(stdout) as any;
    const context = String(parsed.hookSpecificOutput?.additionalContext ?? '');
    assert.ok(context.includes('{"status":"ok","service":"gentle-mcp"}'), 'static health payload must survive CLI failure');
    assert.ok(!context.includes('Hook hidden task'), 'failed CLI context must fall back to the static notice only');
  });
});

const execFileAsync = promisify(execFile);

async function git(cwd: string, ...args: string[]): Promise<void> {
  await execFileAsync('git', args, { cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
}

async function tempGitProject(): Promise<string> {
  const project = tempProject();
  await git(project, 'init', '-q');
  await git(project, 'config', 'user.email', 'test@gentle-mcp.local');
  await git(project, 'config', 'user.name', 'gentle-mcp test');
  await git(project, 'config', 'commit.gpgsign', 'false');
  writeFileSync(join(project, 'app.txt'), 'v1\n');
  await git(project, 'add', '.');
  await git(project, 'commit', '-q', '-m', 'initial');
  return project;
}

// Interactive review session: unlike runGenericSession, each call is issued
// after the caller has read the previous parsed result (the review id).
async function withReviewSession<T>(
  fn: (call: (name: string, args: Record<string, unknown>) => Promise<any>) => Promise<T>,
  env?: Record<string, string>,
): Promise<T> {
  // Per-spawn env, mirroring runGenericSession: when env is given it layers
  // over process.env, except GENTLE_MCP_LENS_EXECUTOR which is removed first
  // so a host shell that happens to define it cannot leak into a session
  // that means to run unconfigured.
  const childEnv = env === undefined ? process.env : { ...process.env, ...env };
  if (env !== undefined && env.GENTLE_MCP_LENS_EXECUTOR === undefined) {
    delete childEnv.GENTLE_MCP_LENS_EXECUTOR;
  }
  const child = spawn(process.execPath, [join(root, 'dist/index.js')], { cwd: root, stdio: ['pipe', 'pipe', 'pipe'], env: childEnv });
  let nextId = 1;
  try {
    const pending = new Map<number, (msg: RpcResponse) => void>();
    let buffer = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      buffer += chunk;
      let newline = buffer.indexOf('\n');
      while (newline >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line) {
          const msg = JSON.parse(line) as RpcResponse;
          if (typeof msg.id === 'number') pending.get(msg.id)?.(msg);
        }
        newline = buffer.indexOf('\n');
      }
    });
    const send = (method: string, params: unknown) =>
      new Promise<RpcResponse>((resolvePromise, reject) => {
        const id = nextId++;
        pending.set(id, resolvePromise);
        setTimeout(() => reject(new Error(`timeout waiting for ${method}`)), 30_000).unref();
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });
    await send('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'gentle-mcp-test', version: '0.0.0' },
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    const rawCall = async (name: string, args: Record<string, unknown>) => {
      const res = await send('tools/call', { name, arguments: args });
      const text = res.result?.content?.find((block: any) => block.type === 'text')?.text as string | undefined;
      let parsed: any;
      if (text !== undefined) {
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = undefined; // protocol-level failures surface as plain isError text
        }
      }
      return { result: res.result, error: res.error, parsed };
    };
    // Harness helper (ADR 0026): every review mutation requires expectedRevision,
    // so the session fetches the current revision (review_get summary revision)
    // and threads it in unless the caller already passed one. Pass
    // `omitExpectedRevision: true` to exercise the required-field refusal.
    const MUTATING_TOOLS = new Set([
      'review_capture', 'review_refute', 'review_seal', 'review_correction_start',
      'review_finding_addressed', 'review_correction_validate', 'review_ack',
      'review_abandon', 'review_invalidate',
    ]);
    const currentRevision = async (projectPath: string, reviewId: string): Promise<number | undefined> => {
      const got = await rawCall('review_get', { projectPath, reviewId });
      const revision = got.parsed?.review?.revision;
      return typeof revision === 'number' ? revision : undefined;
    };
    const call = async (name: string, args: Record<string, unknown>) => {
      const threaded = { ...args };
      const omit = threaded.omitExpectedRevision === true;
      delete threaded.omitExpectedRevision;
      if (
        !omit &&
        MUTATING_TOOLS.has(name) &&
        threaded.expectedRevision === undefined &&
        typeof threaded.reviewId === 'string'
      ) {
        const revision = await currentRevision(String(threaded.projectPath ?? ''), threaded.reviewId);
        if (revision !== undefined) threaded.expectedRevision = revision;
      }
      return rawCall(name, threaded);
    };
    return await fn(call);
  } finally {
    child.stdin.end();
    child.kill();
  }
}

async function captureAllLenses(
  call: (name: string, args: Record<string, unknown>) => Promise<any>,
  project: string,
  reviewId: string,
  blockerLens = 'risk',
  path = 'app.txt',
): Promise<void> {
  let expectedEvidenceLength = 2;
  for (const lens of ['risk', 'readability', 'reliability', 'resilience']) {
    const captured = await call('review_capture', {
      projectPath: project,
      reviewId,
      lens,
      severity: lens === blockerLens ? 'blocker' : 'warning',
      path,
      line: 1,
      message: `${lens} pass complete`,
    });
    assert.equal(captured.parsed?.ok, true, JSON.stringify(captured.result));
    assert.equal(
      captured.parsed.review.evidence.length,
      expectedEvidenceLength,
      'each capture must append exactly one evidence event',
    );
    assert.equal(captured.parsed.review.evidence[captured.parsed.review.evidence.length - 1].kind, 'finding_captured');
    expectedEvidenceLength += 1;
  }
}

describe('review tools over stdio', () => {
  test('review flow: evidence grows per capture and seal, an approved ack burns authority and is terminal', async () => {
    const project = await tempGitProject();
    await withReviewSession(async (call) => {
      const created = await call('task_create', { projectPath: project, title: 'Reviewable change' });
      const taskId = created.parsed?.task?.id as string;
      assert.equal(typeof taskId, 'string', JSON.stringify(created.result));

      writeFileSync(join(project, 'app.sh'), '#!/bin/sh\n');
      const assessedForStart = await call('review_assess', { projectPath: project });
      const started = await call('review_start', {
        projectPath: project,
        taskId,
        consent: { diffSha256: assessedForStart.parsed.assessment.diffSha256 },
      });
      assert.equal(started.parsed?.ok, true, JSON.stringify(started.result));
      const reviewId = started.parsed.review.id as string;
      assert.equal(started.parsed.review.status, 'capturing');
      assert.match(String(started.parsed.review.diffSha256), /^[0-9a-f]{64}$/);
      assert.deepEqual(started.parsed.review.filesChanged, ['app.sh']);
      assert.equal(started.parsed.review.filesChangedCount, 1);
      assert.equal(started.parsed.review.evidenceCount, 1, 'review_start seeds exactly one started evidence event');
      assert.equal(started.parsed.review.burned, false);
      assert.match(String(started.parsed.review.evidenceTipHash), /^[0-9a-f]{64}$/);

      await captureAllLenses(call, project, reviewId, 'no-blocker', 'app.sh');

      const capturingList = await call('review_list', { projectPath: project, taskId });
      assert.equal(capturingList.parsed.reviews[0].evidenceCount, 5, 'started + one event per capture');

      const sealed = await call('review_seal', { projectPath: project, reviewId });
      assert.equal(sealed.parsed?.ok, true, JSON.stringify(sealed.result));
      assert.equal(sealed.parsed.review.status, 'verdict_ready');
      assert.equal(sealed.parsed.review.verdict, 'approved');
      assert.equal(sealed.parsed.review.evidence.length, 6, 'seal appends exactly one sealed evidence event');
      assert.equal(sealed.parsed.review.evidence[5].kind, 'sealed');
      const sealedTip = sealed.parsed.review.evidence[5].hash as string;

      const sealedList = await call('review_list', { projectPath: project, taskId });
      assert.equal(sealedList.parsed.reviews[0].evidenceCount, 6);
      assert.equal(sealedList.parsed.reviews[0].evidenceTipHash, sealedTip);
      assert.equal(sealedList.parsed.reviews[0].burned, false);

      const lateCapture = await call('review_capture', {
        projectPath: project, reviewId, lens: 'risk', severity: 'warning', message: 'too late',
      });
      assert.equal(lateCapture.result?.isError, true, JSON.stringify(lateCapture.result));
      assert.equal(lateCapture.parsed?.ok, false);
      assert.match(String(lateCapture.parsed?.error), /cannot capture findings/);

      const acked = await call('review_ack', { projectPath: project, reviewId, by: 'reviewer' });
      assert.equal(acked.parsed?.ok, true, JSON.stringify(acked.result));
      assert.equal(acked.parsed.review.status, 'acknowledged');
      assert.equal(acked.parsed.review.ackBy, 'reviewer');
      assert.equal(typeof acked.parsed.review.acknowledgedAt, 'string');
      assert.equal(acked.parsed.review.evidence.length, 7, 'ack appends exactly one acknowledged evidence event');
      assert.equal(acked.parsed.review.evidence[6].kind, 'acknowledged');

      const secondAck = await call('review_ack', { projectPath: project, reviewId });
      assert.equal(secondAck.result?.isError, true, JSON.stringify(secondAck.result));
      assert.equal(secondAck.parsed?.ok, false);
      assert.match(String(secondAck.parsed?.error), /cannot acknowledge/);

      const fetched = await call('review_get', { projectPath: project, reviewId });
      assert.equal(fetched.parsed?.ok, true, JSON.stringify(fetched.result));
      assert.equal(fetched.parsed.review.findings.length, 4);
      assert.equal(fetched.parsed.review.verdict, 'approved');
      assert.equal(fetched.parsed.review.status, 'acknowledged');
      assert.equal(fetched.parsed.review.evidence.length, 7);

      const byTask = await call('review_list', { projectPath: project, taskId });
      assert.equal(byTask.parsed?.ok, true, JSON.stringify(byTask.result));
      assert.deepEqual(byTask.parsed.reviews.map((r: any) => r.id), [reviewId]);
      assert.equal(byTask.parsed.reviews[0].burned, true, 'acknowledging an approved review burns its authority');
      assert.equal(byTask.parsed.reviews[0].evidenceCount, 7);
      assert.equal(byTask.parsed.reviews[0].evidenceTipHash, acked.parsed.review.evidence[6].hash);
      const otherTask = await call('review_list', { projectPath: project, taskId: 'no-such-task' });
      assert.deepEqual(otherTask.parsed.reviews, []);
    });
  });

  test('review_start stores the captured patch content-addressed, so it survives the worktree being cleaned', async () => {
    const project = await tempGitProject();
    await withReviewSession(async (call) => {
      writeFileSync(join(project, 'app.txt'), 'v2 changed\n');
      const assessed = await call('review_assess', { projectPath: project });
      const started = await call('review_start', {
        projectPath: project,
        consent: { diffSha256: assessed.parsed.assessment.diffSha256 },
      });
      assert.equal(started.parsed?.ok, true, JSON.stringify(started.result));
      const object = started.parsed.review.patchObject as string;
      assert.match(object, /^[0-9a-f]{64}$/, 'the start result names the stored object digest');
      const diffSha256 = started.parsed.review.diffSha256 as string;

      const store = new FileReviewObjectStore();
      assert.equal(store.patchObject(project, diffSha256), object, 'the pointer is keyed by the review identity');
      assert.equal(store.patchLink(project, diffSha256).verified, true);

      // Clean the worktree: the candidate is gone, the stored patch is not.
      await git(project, 'checkout', '--', '.');
      assert.equal(readFileSync(join(project, 'app.txt'), 'utf8').replace(/\r\n/g, '\n'), 'v1\n');
      const stored = store.get(project, object);
      assert.ok(stored, 'the patch object must still be there after the worktree moved');
      assert.equal(createHash('sha256').update(stored).digest('hex'), object);
      assert.match(stored.toString('utf8'), /-v1/);
      assert.match(stored.toString('utf8'), /\+v2 changed/);
    });
  });

  test('review_start freezes the policy hash and review_get exposes the frozen content it hashes, round-tripping through state parsing', async () => {
    const project = await tempGitProject();
    await withReviewSession(async (call) => {
      writeFileSync(join(project, 'README.md'), '# frozen policy\n');
      const started = await call('review_start', { projectPath: project });
      assert.equal(started.parsed?.ok, true, JSON.stringify(started.result));
      const reviewId = started.parsed.review.id as string;
      const summaryHash = started.parsed.review.policyHash as string;
      assert.match(summaryHash, /^[0-9a-f]{64}$/, `review_start summary must carry policyHash: ${JSON.stringify(started.parsed.review)}`);
      const fetched = await call('review_get', { projectPath: project, reviewId });
      assert.equal(fetched.parsed?.ok, true, JSON.stringify(fetched.result));
      const content = fetched.parsed.review.frozenPolicyContent as string;
      assert.equal(typeof content, 'string', 'review_get must expose the frozen policy content');
      assert.equal(fetched.parsed.review.policyHash, summaryHash);
      assert.equal(
        createHash('sha256').update(content).digest('hex'),
        summaryHash,
        'the summary policyHash must be the sha256 of the frozen content',
      );
      assert.equal(fetched.parsed.review.evidence[0].frozenPolicyContent, content);
      assert.equal(fetched.parsed.review.evidence[0].policyHash, summaryHash);
      const stateModule = (await import(
        pathToFileURL(join(root, 'src/domain/project-state.ts')).href
      )) as any;
      const parsed = stateModule.parseProjectState({
        schemaVersion: 1,
        project: { rootPath: project, name: 'p' },
        createdAt: '2026-01-01T00:00:00.000Z',
        setups: {},
        tasks: [],
        reviews: [fetched.parsed.review],
      });
      assert.equal(parsed.reviews[0].policyHash, summaryHash);
      assert.equal(parsed.reviews[0].frozenPolicyContent, content);
      assert.equal(parsed.reviews[0].evidence[0].policyHash, summaryHash);
      assert.equal(parsed.reviews[0].evidence[0].frozenPolicyContent, content);
    });
  });

  test('a changes_requested review cannot be acknowledged and stays verdict_ready unburned', async () => {
    const project = await tempGitProject();
    await withReviewSession(async (call) => {
      writeFileSync(join(project, 'app.sh'), '#!/bin/sh\n');
      const assessed = await call('review_assess', { projectPath: project });
      const started = await call('review_start', {
        projectPath: project,
        consent: { diffSha256: assessed.parsed.assessment.diffSha256 },
      });
      const reviewId = started.parsed.review.id as string;
      await captureAllLenses(call, project, reviewId, 'risk', 'app.sh');

      const sealed = await call('review_seal', { projectPath: project, reviewId });
      assert.equal(sealed.parsed?.ok, true, JSON.stringify(sealed.result));
      assert.equal(sealed.parsed.review.verdict, 'changes_requested');

      const acked = await call('review_ack', { projectPath: project, reviewId, by: 'reviewer' });
      assert.equal(acked.result?.isError, true, JSON.stringify(acked.result));
      assert.equal(acked.parsed?.ok, false);
      assert.match(String(acked.parsed?.error), /cannot acknowledge a changes_requested/);

      const fetched = await call('review_get', { projectPath: project, reviewId });
      assert.equal(fetched.parsed.review.status, 'verdict_ready');
      assert.equal(fetched.parsed.review.evidence.length, 6, 'a rejected ack must not append an event');
      const listed = await call('review_list', { projectPath: project });
      assert.equal(listed.parsed.reviews[0].burned, false);
      assert.equal(listed.parsed.reviews[0].evidenceCount, 6);
    });
  });

  test('correction flow: addressed blocker plus editing only the cited file validates to approved and burns on ack', async () => {
    const project = await tempGitProject();
    await withReviewSession(async (call) => {
      writeFileSync(join(project, 'app.sh'), '#!/bin/sh\n');
      writeFileSync(join(project, 'other.txt'), 'other v1\n');
      const assessed = await call('review_assess', { projectPath: project });
      const started = await call('review_start', {
        projectPath: project,
        consent: { diffSha256: assessed.parsed.assessment.diffSha256 },
      });
      const reviewId = started.parsed.review.id as string;
      await captureAllLenses(call, project, reviewId, 'risk', 'app.sh');
      const sealed = await call('review_seal', { projectPath: project, reviewId });
      assert.equal(sealed.parsed.review.verdict, 'changes_requested');
      assert.equal(sealed.parsed.review.evidence.length, 6);

      const correctingStarted = await call('review_correction_start', { projectPath: project, reviewId });
      assert.equal(correctingStarted.parsed?.ok, true, JSON.stringify(correctingStarted.result));
      assert.equal(correctingStarted.parsed.review.status, 'correcting');
      assert.equal(correctingStarted.parsed.review.evidence.length, 7);
      assert.equal(correctingStarted.parsed.review.evidence[6].kind, 'correction_started');

      const midContext = await call('context_get', { projectPath: project });
      assert.equal(midContext.parsed?.ok, true, JSON.stringify(midContext.result));
      const midOpenReview = midContext.parsed.context.openReviews.find((review: any) => review.id === reviewId);
      assert.ok(midOpenReview, `openReviews must contain the correcting review: ${JSON.stringify(midContext.parsed.context)}`);
      assert.equal(midOpenReview.status, 'correcting');
      assert.equal(midContext.parsed.context.openReviewsTotal, 1);
      assert.ok(String(midContext.parsed.text).includes('[correcting]'), `text: ${midContext.parsed.text}`);

      const midList = await call('review_list', { projectPath: project });
      assert.equal(midList.parsed.reviews[0].inCorrection, true);
      assert.equal(midList.parsed.reviews[0].correctionValidated, false);

      const addressedFinding = await call('review_finding_addressed', { projectPath: project, reviewId, findingIndex: 0, by: 'fixer' });
      assert.equal(addressedFinding.parsed?.ok, true, JSON.stringify(addressedFinding.result));
      assert.equal(addressedFinding.parsed.review.findings[0].addressedBy, 'fixer');
      assert.equal(typeof addressedFinding.parsed.review.findings[0].addressedAt, 'string');
      assert.equal(addressedFinding.parsed.review.evidence[7].kind, 'finding_addressed');
      assert.equal(addressedFinding.parsed.review.evidence[7].findingIndex, 0);
      assert.equal(addressedFinding.parsed.review.evidence[7].attestedBy, 'fixer');

      writeFileSync(join(project, 'app.sh'), '#!/bin/sh\n# fixed\n');
      const validated = await call('review_correction_validate', { projectPath: project, reviewId });
      assert.equal(validated.parsed?.ok, true, JSON.stringify(validated.result));
      assert.equal(validated.parsed.review.status, 'verdict_ready');
      assert.equal(validated.parsed.review.verdict, 'approved');
      assert.equal(validated.parsed.review.evidence.length, 9);
      assert.deepEqual(
        validated.parsed.review.evidence.map((event: any) => event.kind),
        ['started', 'finding_captured', 'finding_captured', 'finding_captured', 'finding_captured', 'sealed', 'correction_started', 'finding_addressed', 'correction_validated'],
      );
      assert.equal(validated.parsed.review.evidence[8].addressedCount, 1);
      const appFrozenAfter = validated.parsed.review.frozenFiles.find((file: any) => file.path === 'app.sh');
      assert.equal(appFrozenAfter.sha256, createHash('sha256').update('#!/bin/sh\n# fixed\n').digest('hex'));

      const listed = await call('review_list', { projectPath: project });
      assert.equal(listed.parsed.reviews[0].correctionValidated, true);
      assert.equal(listed.parsed.reviews[0].inCorrection, false);
      assert.ok(listed.parsed.reviews[0].evidenceCount > 6, 'validation must extend the evidence chain');

      const acked = await call('review_ack', { projectPath: project, reviewId, by: 'reviewer' });
      assert.equal(acked.parsed?.ok, true, JSON.stringify(acked.result));
      assert.equal(acked.parsed.review.status, 'acknowledged');
      assert.equal(acked.parsed.review.evidence.length, 10);
    });
  });

  test('correction validation rejects editing an uncited frozen file instead of the blocker-cited one', async () => {
    const project = await tempGitProject();
    await withReviewSession(async (call) => {
      writeFileSync(join(project, 'app.sh'), '#!/bin/sh\n');
      writeFileSync(join(project, 'other.txt'), 'other v1\n');
      const assessed = await call('review_assess', { projectPath: project });
      const started = await call('review_start', {
        projectPath: project,
        consent: { diffSha256: assessed.parsed.assessment.diffSha256 },
      });
      const reviewId = started.parsed.review.id as string;
      await captureAllLenses(call, project, reviewId, 'risk', 'app.sh');
      const sealed = await call('review_seal', { projectPath: project, reviewId });
      assert.equal(sealed.parsed.review.verdict, 'changes_requested');

      const correctingStarted = await call('review_correction_start', { projectPath: project, reviewId });
      assert.equal(correctingStarted.parsed?.ok, true, JSON.stringify(correctingStarted.result));
      const addressedFinding = await call('review_finding_addressed', { projectPath: project, reviewId, findingIndex: 0, by: 'fixer' });
      assert.equal(addressedFinding.parsed?.ok, true, JSON.stringify(addressedFinding.result));

      writeFileSync(join(project, 'other.txt'), 'other v2 edited instead\n');
      const validated = await call('review_correction_validate', { projectPath: project, reviewId });
      assert.equal(validated.result?.isError, true, JSON.stringify(validated.result));
      assert.equal(validated.parsed?.ok, false);
      assert.match(String(validated.parsed?.error), /outside the scope/);

      const fetched = await call('review_get', { projectPath: project, reviewId });
      assert.equal(fetched.parsed.review.status, 'correcting');
    });
  });

  test('correction validation refuses an over-budget correction naming abandon and the review stays correcting', async () => {
    const project = await tempGitProject();
    await withReviewSession(async (call) => {
      // 20_001 one-character lines: the corrected manifest stays above the budget.
      writeFileSync(join(project, 'app.sh'), 'x\n'.repeat(20_001));
      const assessed = await call('review_assess', { projectPath: project });
      const started = await call(
        'review_start',
        assessed.parsed.assessment.tier === 'passive'
          ? { projectPath: project }
          : { projectPath: project, consent: { diffSha256: assessed.parsed.assessment.diffSha256 } },
      );
      assert.equal(started.parsed?.ok, true, JSON.stringify(started.result));
      const reviewId = started.parsed.review.id as string;
      await captureAllLenses(call, project, reviewId, 'risk', 'app.sh');
      const sealed = await call('review_seal', { projectPath: project, reviewId });
      assert.equal(sealed.parsed.review.verdict, 'changes_requested', JSON.stringify(sealed.result));

      const correctingStarted = await call('review_correction_start', { projectPath: project, reviewId });
      assert.equal(correctingStarted.parsed?.ok, true, JSON.stringify(correctingStarted.result));
      const addressedFinding = await call('review_finding_addressed', {
        projectPath: project, reviewId, findingIndex: 0, by: 'fixer',
      });
      assert.equal(addressedFinding.parsed?.ok, true, JSON.stringify(addressedFinding.result));

      // A real edit that keeps the file at 20_001 lines.
      writeFileSync(join(project, 'app.sh'), `y\n${'x\n'.repeat(20_000)}`);
      const validated = await call('review_correction_validate', { projectPath: project, reviewId });
      assert.equal(validated.result?.isError, true, JSON.stringify(validated.result));
      assert.equal(validated.parsed?.ok, false);
      assert.match(String(validated.parsed?.error), /abandon/);
      assert.match(String(validated.parsed?.error), /never truncated/);

      const fetched = await call('review_get', { projectPath: project, reviewId });
      assert.equal(fetched.parsed.review.status, 'correcting');
    });
  });


  test('correction budget (ADR 0024): 4 original changed lines freeze budget 2; an over-budget fix is refused, a 1-line fix at the budget validates', async () => {
    const project = await tempGitProject();
    await withReviewSession(async (call) => {
      // Untracked 4-line file: originalChangedLines = 4, so floor_two derives 2.
      const original = '#!/bin/sh\na\nb\nc\n';
      writeFileSync(join(project, 'app.sh'), original);
      const assessed = await call('review_assess', { projectPath: project });
      assert.equal(assessed.parsed?.ok, true, JSON.stringify(assessed.result));
      assert.equal(assessed.parsed.assessment.originalChangedLines, 4);
      assert.equal(assessed.parsed.assessment.correctionBudget, 2);

      const started = await call('review_start', {
        projectPath: project,
        consent: { diffSha256: assessed.parsed.assessment.diffSha256 },
      });
      assert.equal(started.parsed?.ok, true, JSON.stringify(started.result));
      assert.equal(started.parsed.review.originalChangedLines, 4);
      assert.equal(started.parsed.review.correctionBudget, 2);
      assert.equal(started.parsed.review.correctionBudgetPolicy, 'floor_two');
      const reviewId = started.parsed.review.id as string;
      await captureAllLenses(call, project, reviewId, 'risk', 'app.sh');
      const sealed = await call('review_seal', { projectPath: project, reviewId });
      assert.equal(sealed.parsed.review.verdict, 'changes_requested', JSON.stringify(sealed.result));

      const correctingStarted = await call('review_correction_start', { projectPath: project, reviewId });
      assert.equal(correctingStarted.parsed?.ok, true, JSON.stringify(correctingStarted.result));
      assert.equal(correctingStarted.parsed.review.correctionBaseline, undefined, 'the blob snapshot stays internal and is never exposed');
      const addressedFinding = await call('review_finding_addressed', { projectPath: project, reviewId, findingIndex: 0, by: 'fixer' });
      assert.equal(addressedFinding.parsed?.ok, true, JSON.stringify(addressedFinding.result));

      // Three lines rewritten since the correction-start snapshot: 6 actual
      // changed lines against a budget of 2.
      writeFileSync(join(project, 'app.sh'), 'x\ny\nz\nc\n');
      const refused = await call('review_correction_validate', { projectPath: project, reviewId });
      assert.equal(refused.result?.isError, true, JSON.stringify(refused.result));
      assert.equal(refused.parsed?.ok, false);
      assert.match(String(refused.parsed?.error), /budget/);
      assert.match(String(refused.parsed?.error), /abandon/);
      const stillCorrecting = await call('review_get', { projectPath: project, reviewId });
      assert.equal(stillCorrecting.parsed.review.status, 'correcting');

      // Back to the correction-start content with a single line replaced:
      // 2 actual changed lines, exactly the frozen budget.
      writeFileSync(join(project, 'app.sh'), '# fixed\na\nb\nc\n');
      const validated = await call('review_correction_validate', { projectPath: project, reviewId });
      assert.equal(validated.parsed?.ok, true, JSON.stringify(validated.result));
      assert.equal(validated.parsed.review.status, 'verdict_ready');
      assert.equal(validated.parsed.review.verdict, 'approved');
      assert.equal(validated.parsed.review.correctionActualLines, 2);
    });
  });

  test('correction start refuses when a blocker-cited file changed since the review was sealed', async () => {
    const project = await tempGitProject();
    await withReviewSession(async (call) => {
      writeFileSync(join(project, 'app.sh'), '#!/bin/sh\na\nb\nc\n');
      const assessed = await call('review_assess', { projectPath: project });
      const started = await call('review_start', {
        projectPath: project,
        consent: { diffSha256: assessed.parsed.assessment.diffSha256 },
      });
      assert.equal(started.parsed?.ok, true, JSON.stringify(started.result));
      const reviewId = started.parsed.review.id as string;
      await captureAllLenses(call, project, reviewId, 'risk', 'app.sh');
      const sealed = await call('review_seal', { projectPath: project, reviewId });
      assert.equal(sealed.parsed.review.verdict, 'changes_requested', JSON.stringify(sealed.result));

      // Editing the cited file after seal must not become the correction
      // baseline: the snapshot would bless the already-edited content.
      writeFileSync(join(project, 'app.sh'), '#!/bin/sh\nEDITED\nb\nc\n');
      const refused = await call('review_correction_start', { projectPath: project, reviewId });
      assert.equal(refused.result?.isError, true, JSON.stringify(refused.result));
      assert.equal(refused.parsed?.ok, false);
      assert.match(String(refused.parsed?.error), /changed since/);
      const stillSealed = await call('review_get', { projectPath: project, reviewId });
      assert.equal(stillSealed.parsed.review.status, 'verdict_ready');
    });
  });

  test('refutation flow: a cited refutation of the sole blocker seals approved and burns on ack', async () => {
    const project = await tempGitProject();
    await withReviewSession(async (call) => {
      writeFileSync(join(project, 'app.sh'), '#!/bin/sh\n');
      const assessed = await call('review_assess', { projectPath: project });
      const started = await call('review_start', {
        projectPath: project,
        consent: { diffSha256: assessed.parsed.assessment.diffSha256 },
      });
      const reviewId = started.parsed.review.id as string;
      await captureAllLenses(call, project, reviewId, 'risk', 'app.sh');

      const unknownPath = await call('review_refute', {
        projectPath: project, reviewId, findingIndex: 0, by: 'refuter', reason: 'guarded upstream', path: 'nope.txt', line: 1,
      });
      assert.equal(unknownPath.result?.isError, true, JSON.stringify(unknownPath.result));
      assert.equal(unknownPath.parsed?.ok, false);
      assert.match(String(unknownPath.parsed?.error), /not in frozen candidate/);

      const refuted = await call('review_refute', {
        projectPath: project, reviewId, findingIndex: 0, by: 'refuter', reason: 'guarded upstream', path: 'app.sh', line: 1,
      });
      assert.equal(refuted.parsed?.ok, true, JSON.stringify(refuted.result));
      assert.equal(refuted.parsed.review.findings[0].refutedBy, 'refuter');
      assert.equal(refuted.parsed.review.findings[0].refutedReason, 'guarded upstream');
      assert.equal(refuted.parsed.review.findings[0].refutedPath, 'app.sh');
      assert.equal(refuted.parsed.review.findings[0].refutedLine, 1);
      assert.equal(typeof refuted.parsed.review.findings[0].refutedAt, 'string');
      const refuteEvent = refuted.parsed.review.evidence[refuted.parsed.review.evidence.length - 1];
      assert.equal(refuteEvent.kind, 'finding_refuted');
      assert.equal(refuteEvent.findingIndex, 0);
      assert.equal(refuteEvent.attestedBy, 'refuter');

      const sealed = await call('review_seal', { projectPath: project, reviewId });
      assert.equal(sealed.parsed?.ok, true, JSON.stringify(sealed.result));
      assert.equal(sealed.parsed.review.verdict, 'approved');

      const acked = await call('review_ack', { projectPath: project, reviewId, by: 'reviewer' });
      assert.equal(acked.parsed?.ok, true, JSON.stringify(acked.result));
      assert.equal(acked.parsed.review.status, 'acknowledged');

      const listed = await call('review_list', { projectPath: project });
      assert.equal(listed.parsed.reviews[0].burned, true);
    });
  });

  test('review_list exposes evidenceVerified: true after seal and false after tampering the stored ack fields', async () => {
    const project = await tempGitProject();
    await withReviewSession(async (call) => {
      writeFileSync(join(project, 'app.sh'), '#!/bin/sh\n');
      const assessed = await call('review_assess', { projectPath: project });
      const started = await call('review_start', {
        projectPath: project,
        consent: { diffSha256: assessed.parsed.assessment.diffSha256 },
      });
      const reviewId = started.parsed.review.id as string;
      await captureAllLenses(call, project, reviewId, 'no-blocker', 'app.sh');
      const sealed = await call('review_seal', { projectPath: project, reviewId });
      assert.equal(sealed.parsed?.ok, true, JSON.stringify(sealed.result));

      const verified = await call('review_list', { projectPath: project });
      assert.equal(verified.parsed.reviews[0].evidenceVerified, true);

      const acked = await call('review_ack', { projectPath: project, reviewId, by: 'reviewer' });
      assert.equal(acked.parsed?.ok, true, JSON.stringify(acked.result));
      const afterAck = await call('review_list', { projectPath: project });
      assert.equal(afterAck.parsed.reviews[0].evidenceVerified, true);

      // An acknowledged review has no later transition where verification
      // could run, so the summary is the only place the tamper can surface.
      const statePath = join(project, '.gentle-mcp', 'state.json');
      const state = JSON.parse(readFileSync(statePath, 'utf8'));
      state.reviews[0].acknowledgedAt = '2000-01-01T00:00:00.000Z';
      writeFileSync(statePath, JSON.stringify(state));
      const tampered = await call('review_list', { projectPath: project });
      assert.equal(tampered.parsed.reviews[0].evidenceVerified, false);
      assert.equal(tampered.parsed.reviews[0].burned, true, 'the summary still reports stored state alongside the verdict');
    });
  });

  test('sealing with missing lenses fails ok:false naming the missing lenses', async () => {
    const project = await tempGitProject();
    await withReviewSession(async (call) => {
      // A high-risk candidate (an executable script) requires all four lenses.
      writeFileSync(join(project, 'deploy.sh'), '#!/bin/sh\n');
      const assessed = await call('review_assess', { projectPath: project });
      const started = await call('review_start', {
        projectPath: project,
        consent: { diffSha256: assessed.parsed.assessment.diffSha256 },
      });
      assert.equal(started.parsed?.ok, true, JSON.stringify(started.result));
      const reviewId = started.parsed.review.id as string;
      const captured = await call('review_capture', {
        projectPath: project, reviewId, lens: 'risk', severity: 'warning', message: 'risk pass complete',
      });
      assert.equal(captured.parsed?.ok, true, JSON.stringify(captured.result));

      const sealed = await call('review_seal', { projectPath: project, reviewId });
      assert.equal(sealed.result?.isError, true, JSON.stringify(sealed.result));
      assert.equal(sealed.parsed?.ok, false);
      assert.match(String(sealed.parsed?.error), /missing lenses: readability, reliability, resilience/);
    });
  });

  test('review_assess previews the risk tier: passive for a doc-only diff, medium for a source change', async () => {
    const project = await tempGitProject();
    await withReviewSession(async (call) => {
      writeFileSync(join(project, 'notes.md'), 'notes\n');
      const passive = await call('review_assess', { projectPath: project });
      assert.equal(passive.parsed?.ok, true, JSON.stringify(passive.result));
      assert.equal(passive.parsed.assessment.tier, 'passive');
      assert.deepEqual(passive.parsed.assessment.reasons, []);
      assert.deepEqual(passive.parsed.assessment.requiredLenses, []);
      assert.equal(passive.parsed.assessment.filesChangedCount, 1);
      assert.match(String(passive.parsed.assessment.diffSha256), /^[0-9a-f]{64}$/);

      writeFileSync(join(project, 'src-app.ts'), 'export const x = 1;\n');
      const medium = await call('review_assess', { projectPath: project });
      assert.equal(medium.parsed?.ok, true, JSON.stringify(medium.result));
      assert.equal(medium.parsed.assessment.tier, 'medium');
      assert.deepEqual(medium.parsed.assessment.reasons, ['source code']);
      assert.deepEqual(medium.parsed.assessment.requiredLenses, ['reliability']);
    });
  });

  test('review_start refuses a medium candidate without consent and creates nothing; consent starts it', async () => {
    const project = await tempGitProject();
    await withReviewSession(async (call) => {
      writeFileSync(join(project, 'app.ts'), 'export const x = 1;\n');
      const refused = await call('review_start', { projectPath: project });
      assert.equal(refused.result?.isError, true, JSON.stringify(refused.result));
      assert.equal(refused.parsed?.ok, false);
      assert.match(String(refused.parsed?.error), /review risk is medium/);
      const listed = await call('review_list', { projectPath: project });
      assert.deepEqual(listed.parsed.reviews, [], 'a refused start must create no review');

      const assessed = await call('review_assess', { projectPath: project });
      const started = await call('review_start', {
        projectPath: project,
        consent: { diffSha256: assessed.parsed.assessment.diffSha256 },
      });
      assert.equal(started.parsed?.ok, true, JSON.stringify(started.result));
      assert.equal(started.parsed.review.riskTier, 'medium');
      assert.deepEqual(started.parsed.review.riskReasons, ['source code']);
      assert.deepEqual(started.parsed.review.requiredLenses, ['reliability']);
    });
  });

  test('review_start consent names the exact candidate: the refusal carries the typed envelope', async () => {
    const project = await tempGitProject();
    await withReviewSession(async (call) => {
      writeFileSync(join(project, 'app.ts'), 'export const x = 1;\n');
      const assessed = await call('review_assess', { projectPath: project });
      const currentHash = assessed.parsed.assessment.diffSha256 as string;
      assert.match(currentHash, /^[0-9a-f]{64}$/);

      // (a) no consent: the structuredContent carries the complete envelope.
      const refused = await call('review_start', { projectPath: project });
      assert.equal(refused.result?.isError, true, JSON.stringify(refused.result));
      assert.equal(refused.parsed?.ok, false);
      assert.deepEqual(refused.result?.structuredContent?.consent, {
        required: true,
        tier: 'medium',
        reasons: ['source code'],
        requiredLenses: ['reliability'],
        diffSha256: currentHash,
        offPath: 'leave this candidate unreviewed',
      });

      // (b) a bare boolean is not a decision about a candidate: the input schema refuses it.
      const boolean = await call('review_start', { projectPath: project, consent: true });
      assert.equal(boolean.result?.isError, true, JSON.stringify(boolean.result));
      assert.match(String(boolean.result?.content?.[0]?.text), /Invalid arguments for tool review_start/);
      assert.equal(boolean.result?.structuredContent, undefined);

      // (c) a hash for another candidate is stale and names the current one.
      const stale = await call('review_start', { projectPath: project, consent: { diffSha256: 'b'.repeat(64) } });
      assert.equal(stale.result?.isError, true, JSON.stringify(stale.result));
      assert.equal(stale.parsed?.ok, false);
      assert.match(String(stale.parsed?.error), /consent names a different candidate/);
      assert.ok(String(stale.parsed?.error).includes(currentHash), stale.parsed?.error);
      assert.equal(stale.result?.structuredContent?.consent?.diffSha256, currentHash);

      const listed = await call('review_list', { projectPath: project });
      assert.deepEqual(listed.parsed.reviews, [], 'no refusal may create a review');

      // (d) the exact assessed hash starts the review.
      const started = await call('review_start', { projectPath: project, consent: { diffSha256: currentHash } });
      assert.equal(started.parsed?.ok, true, JSON.stringify(started.result));
      assert.equal(started.parsed.review.diffSha256, currentHash);
    });
  });

  test('a passive diff starts without consent, seals approved with no findings and acknowledges', async () => {
    const project = await tempGitProject();
    await withReviewSession(async (call) => {
      writeFileSync(join(project, 'app.txt'), 'v2\n');
      const started = await call('review_start', { projectPath: project });
      assert.equal(started.parsed?.ok, true, JSON.stringify(started.result));
      assert.equal(started.parsed.review.riskTier, 'passive');
      assert.deepEqual(started.parsed.review.requiredLenses, []);
      const reviewId = started.parsed.review.id as string;

      const sealed = await call('review_seal', { projectPath: project, reviewId });
      assert.equal(sealed.parsed?.ok, true, JSON.stringify(sealed.result));
      assert.equal(sealed.parsed.review.verdict, 'approved');
      assert.equal(sealed.parsed.review.findings.length, 0);

      const acked = await call('review_ack', { projectPath: project, reviewId });
      assert.equal(acked.parsed?.ok, true, JSON.stringify(acked.result));
      assert.equal(acked.parsed.review.status, 'acknowledged');
    });
  });

  test('an agent escalation raises a passive candidate to high before consent and freezes into the started review', async () => {
    const project = await tempGitProject();
    await withReviewSession(async (call) => {
      writeFileSync(join(project, 'notes.md'), 'notes\n');
      const assessed = await call('review_assess', {
        projectPath: project,
        escalateItem: 6,
        escalateReason: 'no test would catch a regression here',
      });
      assert.equal(assessed.parsed?.ok, true, JSON.stringify(assessed.result));
      assert.equal(assessed.parsed.assessment.tier, 'high');
      assert.deepEqual(assessed.parsed.assessment.reasons, ['agent_escalation']);
      assert.deepEqual(assessed.parsed.assessment.requiredLenses, ['risk', 'readability', 'reliability', 'resilience']);

      // The escalated tier requires consent even though the classifier alone
      // rated the doc-only diff passive: the envelope names the high tier.
      const refused = await call('review_start', {
        projectPath: project,
        escalateItem: 6,
        escalateReason: 'no test would catch a regression here',
      });
      assert.equal(refused.result?.isError, true, JSON.stringify(refused.result));
      assert.equal(refused.parsed?.ok, false);
      assert.equal(refused.result?.structuredContent?.consent?.tier, 'high');
      assert.deepEqual(refused.result?.structuredContent?.consent?.reasons, ['agent_escalation']);
      const listed = await call('review_list', { projectPath: project });
      assert.deepEqual(listed.parsed.reviews, [], 'a refused escalated start must create no review');

      const started = await call('review_start', {
        projectPath: project,
        escalateItem: 6,
        escalateReason: 'no test would catch a regression here',
        consent: { diffSha256: assessed.parsed.assessment.diffSha256 },
      });
      assert.equal(started.parsed?.ok, true, JSON.stringify(started.result));
      assert.equal(started.parsed.review.riskTier, 'high');
      assert.deepEqual(started.parsed.review.agentEscalation, {
        item: 6,
        reason: 'no test would catch a regression here',
      });
      const reviewId = started.parsed.review.id as string;
      const fetched = await call('review_get', { projectPath: project, reviewId });
      assert.equal(fetched.parsed?.ok, true, JSON.stringify(fetched.result));
      assert.deepEqual(fetched.parsed.review.agentEscalation, {
        item: 6,
        reason: 'no test would catch a regression here',
      });
      assert.deepEqual(fetched.parsed.review.evidence[0].agentEscalation, {
        item: 6,
        reason: 'no test would catch a regression here',
      });
    });
  });

  test('escalation flags must come together and the reason is schema-bounded', async () => {
    const project = await tempGitProject();
    await withReviewSession(async (call) => {
      writeFileSync(join(project, 'notes.md'), 'notes\n');
      const unpairedStart = await call('review_start', { projectPath: project, escalateItem: 6 });
      assert.equal(unpairedStart.result?.isError, true, JSON.stringify(unpairedStart.result));
      assert.match(String(unpairedStart.parsed?.error), /pass escalateItem and escalateReason together/);
      const unpairedAssess = await call('review_assess', { projectPath: project, escalateReason: 'security' });
      assert.equal(unpairedAssess.result?.isError, true, JSON.stringify(unpairedAssess.result));
      assert.match(String(unpairedAssess.parsed?.error), /pass escalateItem and escalateReason together/);
      const listed = await call('review_list', { projectPath: project });
      assert.deepEqual(listed.parsed.reviews, [], 'an unpaired escalation must create no review');

      const oversized = await call('review_start', {
        projectPath: project,
        escalateItem: 6,
        escalateReason: 'x'.repeat(501),
      });
      assert.equal(oversized.result?.isError, true, JSON.stringify(oversized.result));
      assert.match(String(oversized.result?.content?.[0]?.text), /Invalid arguments for tool review_start/);
      const afterOversized = await call('review_list', { projectPath: project });
      assert.deepEqual(afterOversized.parsed.reviews, [], 'an oversized escalation must create no review');
    });
  });

  test('an agent-selected lens subset on a high candidate seals with only the selected lens captured', async () => {
    const project = await tempGitProject();
    await withReviewSession(async (call) => {
      writeFileSync(join(project, 'deploy.sh'), '#!/bin/sh\n');
      const assessed = await call('review_assess', { projectPath: project });
      const started = await call('review_start', {
        projectPath: project,
        lenses: ['reliability'],
        lensesReason: 'only the script execution path can regress here',
        consent: { diffSha256: assessed.parsed.assessment.diffSha256 },
      });
      assert.equal(started.parsed?.ok, true, JSON.stringify(started.result));
      assert.deepEqual(started.parsed.review.selectedLenses, ['reliability']);
      assert.equal(started.parsed.review.lensSelectionReason, 'only the script execution path can regress here');
      assert.deepEqual(started.parsed.review.requiredLenses, ['reliability']);
      const reviewId = started.parsed.review.id as string;

      const outsidePlan = await call('review_capture', {
        projectPath: project, reviewId, lens: 'risk', severity: 'warning', message: 'not in the frozen plan',
      });
      assert.equal(outsidePlan.result?.isError, true, JSON.stringify(outsidePlan.result));
      assert.match(String(outsidePlan.parsed?.error), /lens "risk" is not in this review's selected lens plan \(reliability\)/);

      const captured = await call('review_capture', {
        projectPath: project, reviewId, lens: 'reliability', severity: 'warning', message: 'reliability pass complete',
      });
      assert.equal(captured.parsed?.ok, true, JSON.stringify(captured.result));
      const sealed = await call('review_seal', { projectPath: project, reviewId });
      assert.equal(sealed.parsed?.ok, true, JSON.stringify(sealed.result));
      assert.equal(sealed.parsed.review.verdict, 'approved');
    });
  });

  test('review_start with lenses but no lensesReason refuses and creates nothing', async () => {
    const project = await tempGitProject();
    await withReviewSession(async (call) => {
      writeFileSync(join(project, 'app.ts'), 'export const x = 1;\n');
      const refused = await call('review_start', { projectPath: project, lenses: ['reliability'] });
      assert.equal(refused.result?.isError, true, JSON.stringify(refused.result));
      assert.equal(refused.parsed?.ok, false);
      assert.match(String(refused.parsed?.error), /a lens selection reason is required and must be at most 500 characters/);
      const listed = await call('review_list', { projectPath: project });
      assert.deepEqual(listed.parsed.reviews, [], 'a refused agent selection must create no review');
    });
  });

  test('review_start with lenses on a passive candidate refuses and creates nothing', async () => {
    const project = await tempGitProject();
    await withReviewSession(async (call) => {
      writeFileSync(join(project, 'notes.md'), 'notes\n');
      const refused = await call('review_start', {
        projectPath: project,
        lenses: ['reliability'],
        lensesReason: 'a passive candidate still took a lens',
      });
      assert.equal(refused.result?.isError, true, JSON.stringify(refused.result));
      assert.equal(refused.parsed?.ok, false);
      assert.match(String(refused.parsed?.error), /an agent lens selection needs a medium or high risk review, not "passive"/);
      const listed = await call('review_list', { projectPath: project });
      assert.deepEqual(listed.parsed.reviews, [], 'a refused agent selection must create no review');
    });
  });

  test('review_start with both lenses and focus refuses naming the choice', async () => {
    const project = await tempGitProject();
    await withReviewSession(async (call) => {
      writeFileSync(join(project, 'app.ts'), 'export const x = 1;\n');
      const refused = await call('review_start', {
        projectPath: project,
        lenses: ['risk'],
        lensesReason: 'risk is the concern here',
        focus: 'risk',
      });
      assert.equal(refused.result?.isError, true, JSON.stringify(refused.result));
      assert.match(String(refused.parsed?.error), /pass either lenses with lensesReason or focus, not both/);
      const listed = await call('review_list', { projectPath: project });
      assert.deepEqual(listed.parsed.reviews, []);
    });
  });

  test('review_start focus on a medium candidate picks that single lens', async () => {
    const project = await tempGitProject();
    await withReviewSession(async (call) => {
      writeFileSync(join(project, 'app.ts'), 'export const x = 1;\n');
      const assessed = await call('review_assess', { projectPath: project });
      const started = await call('review_start', {
        projectPath: project,
        focus: 'risk',
        consent: { diffSha256: assessed.parsed.assessment.diffSha256 },
      });
      assert.equal(started.parsed?.ok, true, JSON.stringify(started.result));
      assert.deepEqual(started.parsed.review.selectedLenses, ['risk']);
      assert.deepEqual(started.parsed.review.requiredLenses, ['risk']);
      const reviewId = started.parsed.review.id as string;
      const captured = await call('review_capture', {
        projectPath: project, reviewId, lens: 'risk', severity: 'warning', message: 'risk pass complete',
      });
      assert.equal(captured.parsed?.ok, true, JSON.stringify(captured.result));
      const sealed = await call('review_seal', { projectPath: project, reviewId });
      assert.equal(sealed.parsed?.ok, true, JSON.stringify(sealed.result));
      assert.equal(sealed.parsed.review.verdict, 'approved');
    });
  });

  test('review_start freezes a manifest; out-of-snapshot citations reject and attested findings persist', async () => {
    const project = await tempGitProject();
    await withReviewSession(async (call) => {
      writeFileSync(join(project, 'app.sh'), '#!/bin/sh\nsecond line\n');
      const assessed = await call('review_assess', { projectPath: project });
      const started = await call('review_start', {
        projectPath: project,
        consent: { diffSha256: assessed.parsed.assessment.diffSha256 },
      });
      const reviewId = started.parsed.review.id as string;
      assert.equal(started.parsed.review.frozenFileCount, 1);
      const fetched = await call('review_get', { projectPath: project, reviewId });
      assert.equal(fetched.parsed.review.frozenFiles[0].path, 'app.sh');
      assert.equal(fetched.parsed.review.frozenFiles[0].lineCount, 2);
      assert.equal(fetched.parsed.review.frozenFiles[0].sha256, createHash('sha256').update('#!/bin/sh\nsecond line\n').digest('hex'));

      const outside = await call('review_capture', {
        projectPath: project, reviewId, lens: 'risk', severity: 'warning', path: 'src/nope.ts', line: 1, message: 'outside the review',
      });
      assert.equal(outside.result?.isError, true, JSON.stringify(outside.result));
      assert.match(String(outside.parsed?.error), /finding path is not in frozen candidate: src\/nope\.ts/);

      const beyond = await call('review_capture', {
        projectPath: project, reviewId, lens: 'risk', severity: 'warning', path: 'app.sh', line: 9, message: 'past the end',
      });
      assert.equal(beyond.result?.isError, true);
      assert.match(String(beyond.parsed?.error), /finding line exceeds frozen candidate: app\.sh:9/);

      const inside = await call('review_capture', {
        projectPath: project, reviewId, lens: 'risk', severity: 'warning', path: 'app.sh', line: 2, message: 'attested finding', attestedBy: 'risk-session-1',
      });
      assert.equal(inside.parsed?.ok, true, JSON.stringify(inside.result));
      const refetched = await call('review_get', { projectPath: project, reviewId });
      assert.equal(refetched.parsed.review.findings.length, 1);
      assert.equal(refetched.parsed.review.findings[0].attestedBy, 'risk-session-1');
    });
  });

  test('review summary exposes artifactSubjects, capture binds a digest and refutation requires a different identity', async () => {
    const project = await tempGitProject();
    await withReviewSession(async (call) => {
      writeFileSync(join(project, 'app.sh'), '#!/bin/sh\nsecond line\n');
      const assessed = await call('review_assess', { projectPath: project });
      const started = await call('review_start', {
        projectPath: project,
        consent: { diffSha256: assessed.parsed.assessment.diffSha256 },
      });
      const reviewId = started.parsed.review.id as string;
      const subjects = started.parsed.review.artifactSubjects as Array<{ lens: string; capture: string; refute: string }>;
      assert.ok(Array.isArray(subjects), `artifactSubjects missing from summary: ${JSON.stringify(started.parsed.review)}`);
      assert.deepEqual(
        subjects.map((subject) => subject.lens),
        started.parsed.review.requiredLenses,
        'artifactSubjects must cover exactly the frozen lens plan',
      );
      for (const subject of subjects) {
        assert.match(subject.capture, /^[0-9a-f]{64}$/);
        assert.match(subject.refute, /^[0-9a-f]{64}$/);
        assert.notEqual(subject.capture, subject.refute);
      }

      const captured = await call('review_capture', {
        projectPath: project, reviewId, lens: 'risk', severity: 'blocker', path: 'app.sh', line: 1,
        message: 'risky call', attestedBy: 'lens-risk-1',
      });
      assert.equal(captured.parsed?.ok, true, JSON.stringify(captured.result));
      assert.match(String(captured.parsed.review.findings[0].artifactDigest), /^[0-9a-f]{64}$/);

      const selfRefuted = await call('review_refute', {
        projectPath: project, reviewId, findingIndex: 0, by: 'lens-risk-1', reason: 'not real',
      });
      assert.equal(selfRefuted.parsed?.ok, false, JSON.stringify(selfRefuted.result));
      assert.match(String(selfRefuted.parsed?.error), /cannot be refuted by the identity that captured it/);

      const refuted = await call('review_refute', {
        projectPath: project, reviewId, findingIndex: 0, by: 'independent-refuter', reason: 'guarded upstream',
      });
      assert.equal(refuted.parsed?.ok, true, JSON.stringify(refuted.result));
      assert.match(String(refuted.parsed.review.findings[0].refutationDigest), /^[0-9a-f]{64}$/);
    });
  });

  test('a legacy review without a frozen manifest still seals on an unchanged diff', async () => {
    const project = await tempGitProject();
    await withReviewSession(async (call) => {
      writeFileSync(join(project, 'app.sh'), '#!/bin/sh\n');
      const assessed = await call('review_assess', { projectPath: project });
      const started = await call('review_start', {
        projectPath: project,
        consent: { diffSha256: assessed.parsed.assessment.diffSha256 },
      });
      const reviewId = started.parsed.review.id as string;
      await captureAllLenses(call, project, reviewId, 'no-blocker', 'app.sh');
      // Simulate a review persisted by the pre-manifest version.
      const statePath = join(project, '.gentle-mcp', 'state.json');
      const state = JSON.parse(readFileSync(statePath, 'utf8'));
      delete state.reviews[0].frozenFiles;
      writeFileSync(statePath, JSON.stringify(state));
      const sealed = await call('review_seal', { projectPath: project, reviewId });
      assert.equal(sealed.parsed?.ok, true, JSON.stringify(sealed.result));
      assert.equal(sealed.parsed.review.verdict, 'approved');
    });
  });

  test('sealing after the diff moved fails ok:false as stale', async () => {
    const project = await tempGitProject();
    await withReviewSession(async (call) => {
      writeFileSync(join(project, 'app.sh'), '#!/bin/sh\n');
      const assessed = await call('review_assess', { projectPath: project });
      const started = await call('review_start', {
        projectPath: project,
        consent: { diffSha256: assessed.parsed.assessment.diffSha256 },
      });
      const reviewId = started.parsed.review.id as string;
      await captureAllLenses(call, project, reviewId, 'no-blocker', 'app.sh');

      writeFileSync(join(project, 'app.sh'), '#!/bin/sh\nv3 moved after capture\n');
      const sealed = await call('review_seal', { projectPath: project, reviewId });
      assert.equal(sealed.result?.isError, true, JSON.stringify(sealed.result));
      assert.equal(sealed.parsed?.ok, false);
      assert.match(String(sealed.parsed?.error), /review is stale: diff changed since capture/);
    });
  });

  test('context_get surfaces an open review in the structured context and text within budget', async () => {
    const project = await tempGitProject();
    await withReviewSession(async (call) => {
      writeFileSync(join(project, 'app.txt'), 'v2\n');
      const started = await call('review_start', { projectPath: project });
      const reviewId = started.parsed.review.id as string;

      const context = await call('context_get', { projectPath: project, budgetChars: 2000 });
      assert.equal(context.parsed?.ok, true, JSON.stringify(context.result));
      assert.deepEqual(context.parsed.context.openReviews, [
        { id: reviewId, status: 'capturing', filesChangedCount: 1 },
      ]);
      assert.equal(context.parsed.context.openReviewsTotal, 1);
      assert.equal(context.parsed.context.openReviewsTruncated, false);
      assert.ok(String(context.parsed.text).includes(reviewId), `text: ${context.parsed.text}`);
      assert.ok(String(context.parsed.text).includes('open reviews'), `text: ${context.parsed.text}`);
      assert.ok((context.parsed.text as string).length <= 2000, 'open review must stay within the context budget');
    });
  });

  test('context_get structuredContent carries openReviewsTotal and openReviewsTruncated for more than ten open reviews', async () => {
    // The advertised output schema must declare both fields, or clients
    // validating structuredContent against it strip them on receipt.
    const [listRes] = (await runGenericSession([{ method: 'tools/list', params: {} }])).responses;
    const contextTool = (listRes.result?.tools ?? []).find((tool: any) => tool.name === 'context_get');
    assert.ok(contextTool, `tools/list must include context_get: ${JSON.stringify(listRes.result)}`);
    assert.match(JSON.stringify(contextTool.outputSchema ?? {}), /openReviewsTotal/);
    assert.match(JSON.stringify(contextTool.outputSchema ?? {}), /openReviewsTruncated/);
    const project = await tempGitProject();
    await withReviewSession(async (call) => {
      writeFileSync(join(project, 'app.txt'), 'v2\n');
      for (let index = 0; index < 12; index += 1) {
        const started = await call('review_start', { projectPath: project });
        assert.equal(started.parsed?.ok, true, JSON.stringify(started.result));
      }

      const context = await call('context_get', { projectPath: project, budgetChars: 20_000 });
      assert.equal(context.parsed?.ok, true, JSON.stringify(context.result));
      // Text mirror control: the fields exist in the rendered payload.
      assert.equal(context.parsed.context.openReviewsTotal, 12);
      assert.equal(context.parsed.context.openReviewsTruncated, true);
      // The structured side must carry them too; an outputSchema omitting
      // them strips them on the wire even though the text mirror keeps them.
      const structured = context.result?.structuredContent?.context;
      assert.equal(structured?.openReviews.length, 10);
      assert.equal(structured?.openReviewsTotal, 12);
      assert.equal(structured?.openReviewsTruncated, true);
    });
  });
  test('lineage: a superseding review shares the lineage id, its receipt covers the unchanged diff, and an edit voids coverage', async () => {
    const project = await tempGitProject();
    await withReviewSession(async (call) => {
      writeFileSync(join(project, 'app.ts'), 'export const x = 1;\n');
      const assessedFirst = await call('review_assess', { projectPath: project });
      const first = await call('review_start', {
        projectPath: project,
        focus: 'risk',
        consent: { diffSha256: assessedFirst.parsed.assessment.diffSha256 },
      });
      assert.equal(first.parsed?.ok, true, JSON.stringify(first.result));
      const firstId = first.parsed.review.id as string;
      assert.equal(first.parsed.review.lineageId, undefined, 'a root review carries no lineage id');

      const captured = await call('review_capture', {
        projectPath: project, reviewId: firstId, lens: 'risk', severity: 'blocker', path: 'app.ts', line: 1, message: 'unsafe',
      });
      assert.equal(captured.parsed?.ok, true, JSON.stringify(captured.result));
      const sealedFirst = await call('review_seal', { projectPath: project, reviewId: firstId });
      assert.equal(sealedFirst.parsed.review.verdict, 'changes_requested');

      const second = await call('review_start', {
        projectPath: project,
        focus: 'risk',
        consent: { diffSha256: assessedFirst.parsed.assessment.diffSha256 },
        supersedes: firstId,
        disposition: 'scope_changed',
        dispositionReason: 'scope settled after the first pass',
        actor: 'review-coordinator',
      });
      assert.equal(second.parsed?.ok, true, JSON.stringify(second.result));
      const secondId = second.parsed.review.id as string;
      assert.equal(second.parsed.review.supersedes, firstId);
      assert.equal(second.parsed.review.lineageId, firstId, 'the replacement inherits the superseded lineage');

      const recheck = await call('review_capture', {
        projectPath: project, reviewId: secondId, lens: 'risk', severity: 'warning', path: 'app.ts', line: 1, message: 'looks fine now',
      });
      assert.equal(recheck.parsed?.ok, true, JSON.stringify(recheck.result));
      const sealedSecond = await call('review_seal', { projectPath: project, reviewId: secondId });
      assert.equal(sealedSecond.parsed.review.verdict, 'approved');

      const acked = await call('review_ack', { projectPath: project, reviewId: secondId });
      assert.equal(acked.parsed?.ok, true, JSON.stringify(acked.result));
      assert.equal(typeof acked.parsed.review.receipt?.id, 'string');
      assert.equal(acked.parsed.review.receipt.lineageId, firstId);

      const listed = await call('review_list', { projectPath: project });
      const summary = listed.parsed.reviews.find((review: any) => review.id === secondId);
      assert.equal(summary.receiptId, acked.parsed.review.receipt.id);
      assert.equal(summary.lineageId, firstId);

      const covered = await call('review_coverage', { projectPath: project });
      assert.equal(covered.parsed?.ok, true, JSON.stringify(covered.result));
      assert.equal(covered.parsed.coverage.covered, true);
      assert.equal(covered.parsed.coverage.reviewId, secondId);
      assert.equal(covered.parsed.coverage.receiptId, acked.parsed.review.receipt.id);
      assert.equal(covered.parsed.coverage.lineageId, firstId);

      // A receipt is evidence only while its chain verifies: editing the acked
      // review in state.json (same diff) must void coverage, not forge it.
      const coverageStatePath = join(project, '.gentle-mcp', 'state.json');
      const coverageState = JSON.parse(readFileSync(coverageStatePath, 'utf8'));
      const ackedEntry = coverageState.reviews.find((review: any) => review.id === secondId);
      ackedEntry.acknowledgedAt = '2000-01-01T00:00:00.000Z';
      writeFileSync(coverageStatePath, JSON.stringify(coverageState));
      const forged = await call('review_coverage', { projectPath: project });
      assert.equal(forged.parsed?.ok, true, JSON.stringify(forged.result));
      assert.equal(forged.parsed.coverage.covered, false, 'an edited acknowledged review must not cover the diff');
      const restored = JSON.parse(readFileSync(coverageStatePath, 'utf8'));
      const restoredEntry = restored.reviews.find((review: any) => review.id === secondId);
      restoredEntry.acknowledgedAt = acked.parsed.review.acknowledgedAt;
      // A legacy acknowledged review without a receipt still covers the diff
      // when its chain verifies, but reports no receiptId.
      const savedReceipt = restoredEntry.receipt;
      delete restoredEntry.receipt;
      writeFileSync(coverageStatePath, JSON.stringify(restored));
      const legacy = await call('review_coverage', { projectPath: project });
      assert.equal(legacy.parsed?.coverage?.covered, true, JSON.stringify(legacy.result));
      assert.equal(legacy.parsed?.coverage?.receiptId, undefined);
      // A hand-written review with a plausible receipt but no evidence chain is
      // not genuine: coverage must refuse it.
      const forgedState = JSON.parse(readFileSync(coverageStatePath, 'utf8'));
      const forgedEntry = forgedState.reviews.find((review: any) => review.id === secondId);
      forgedEntry.evidence = [];
      delete forgedEntry.risk;
      forgedEntry.receipt = savedReceipt;
      writeFileSync(coverageStatePath, JSON.stringify(forgedState));
      const noChain = await call('review_coverage', { projectPath: project });
      assert.equal(noChain.parsed?.coverage?.covered, false, JSON.stringify(noChain.result));
      writeFileSync(coverageStatePath, JSON.stringify(restored));

      writeFileSync(join(project, 'app.ts'), 'export const x = 2;\n');
      const uncovered = await call('review_coverage', { projectPath: project });
      assert.equal(uncovered.parsed?.ok, true, JSON.stringify(uncovered.result));
      assert.equal(uncovered.parsed.coverage.covered, false);
      assert.equal(uncovered.parsed.coverage.reviewId, undefined);
    });
  });

  test('review_abandon releases a stuck review: status is abandoned, seal rejects and coverage stays uncovered', async () => {
    const project = await tempGitProject();
    await withReviewSession(async (call) => {
      writeFileSync(join(project, 'app.sh'), '#!/bin/sh\n');
      const assessed = await call('review_assess', { projectPath: project });
      const started = await call('review_start', {
        projectPath: project,
        consent: { diffSha256: assessed.parsed.assessment.diffSha256 },
      });
      assert.equal(started.parsed?.ok, true, JSON.stringify(started.result));
      const reviewId = started.parsed.review.id as string;

      const captured = await call('review_capture', {
        projectPath: project, reviewId, lens: 'risk', severity: 'warning', message: 'partial progress',
      });
      assert.equal(captured.parsed?.ok, true, JSON.stringify(captured.result));

      const abandoned = await call('review_abandon', { projectPath: project, reviewId, reason: 'reviewer went missing', by: 'operator' });
      assert.equal(abandoned.parsed?.ok, true, JSON.stringify(abandoned.result));
      assert.equal(abandoned.parsed.review.status, 'abandoned');
      assert.equal(abandoned.parsed.review.abandonReason, 'reviewer went missing');
      assert.equal(abandoned.parsed.review.abandonedBy, 'operator');
      assert.equal(typeof abandoned.parsed.review.abandonedAt, 'string');
      assert.equal(abandoned.parsed.review.receipt, undefined);
      const lastEvent = abandoned.parsed.review.evidence[abandoned.parsed.review.evidence.length - 1];
      assert.equal(lastEvent.kind, 'abandoned');
      assert.equal(lastEvent.abandonReason, 'reviewer went missing');

      const sealed = await call('review_seal', { projectPath: project, reviewId });
      assert.equal(sealed.result?.isError, true, JSON.stringify(sealed.result));
      assert.equal(sealed.parsed?.ok, false);
      assert.match(String(sealed.parsed?.error), /cannot seal a abandoned review/);

      const coverage = await call('review_coverage', { projectPath: project });
      assert.equal(coverage.parsed?.ok, true, JSON.stringify(coverage.result));
      assert.equal(coverage.parsed.coverage.covered, false);
    });
  });

  test('review_invalidate succeeds on a pristine review and rejects once a finding was captured', async () => {
    const project = await tempGitProject();
    await withReviewSession(async (call) => {
      writeFileSync(join(project, 'app.sh'), '#!/bin/sh\n');
      const assessed = await call('review_assess', { projectPath: project });
      const started = await call('review_start', {
        projectPath: project,
        consent: { diffSha256: assessed.parsed.assessment.diffSha256 },
      });
      assert.equal(started.parsed?.ok, true, JSON.stringify(started.result));
      const reviewId = started.parsed.review.id as string;

      const invalidated = await call('review_invalidate', { projectPath: project, reviewId, reason: 'started against the wrong base' });
      assert.equal(invalidated.parsed?.ok, true, JSON.stringify(invalidated.result));
      assert.equal(invalidated.parsed.review.status, 'invalidated');
      assert.equal(invalidated.parsed.review.invalidateReason, 'started against the wrong base');
      assert.equal(typeof invalidated.parsed.review.invalidatedAt, 'string');
      assert.equal(invalidated.parsed.review.evidence.length, 2);
      assert.equal(invalidated.parsed.review.evidence[1].kind, 'invalidated');

      const second = await call('review_start', {
        projectPath: project,
        consent: { diffSha256: assessed.parsed.assessment.diffSha256 },
      });
      assert.equal(second.parsed?.ok, true, JSON.stringify(second.result));
      const secondId = second.parsed.review.id as string;
      const captured = await call('review_capture', {
        projectPath: project, reviewId: secondId, lens: 'risk', severity: 'warning', message: 'evidence exists now',
      });
      assert.equal(captured.parsed?.ok, true, JSON.stringify(captured.result));
      const rejected = await call('review_invalidate', { projectPath: project, reviewId: secondId, reason: 'pretend nothing happened' });
      assert.equal(rejected.result?.isError, true, JSON.stringify(rejected.result));
      assert.equal(rejected.parsed?.ok, false);
      assert.match(String(rejected.parsed?.error), /pristine/);
    });
  });

  test('a new review can supersede an abandoned review and inherits its lineage id', async () => {
    const project = await tempGitProject();
    await withReviewSession(async (call) => {
      writeFileSync(join(project, 'app.txt'), 'v2\n');
      const first = await call('review_start', { projectPath: project });
      assert.equal(first.parsed?.ok, true, JSON.stringify(first.result));
      const firstId = first.parsed.review.id as string;

      const abandoned = await call('review_abandon', { projectPath: project, reviewId: firstId, reason: 'stale attempt' });
      assert.equal(abandoned.parsed?.ok, true, JSON.stringify(abandoned.result));
      assert.equal(abandoned.parsed.review.status, 'abandoned');

      const assessed = await call('review_assess', { projectPath: project });
      const second = await call('review_start', {
        projectPath: project,
        consent: { diffSha256: assessed.parsed.assessment.diffSha256 },
        supersedes: firstId,
        disposition: 'scope_changed',
        dispositionReason: 'released predecessor replaced for a fresh capture',
        actor: 'review-coordinator',
      });
      assert.equal(second.parsed?.ok, true, JSON.stringify(second.result));
      assert.equal(second.parsed.review.supersedes, firstId);
      assert.equal(second.parsed.review.lineageId, firstId, 'the replacement inherits the released lineage');
    });
  });

  test('superseding without a declared recovery disposition refuses naming it, and with one freezes provenance', async () => {
    const project = await tempGitProject();
    await withReviewSession(async (call) => {
      writeFileSync(join(project, 'app.txt'), 'v2\n');
      const first = await call('review_start', { projectPath: project });
      assert.equal(first.parsed?.ok, true, JSON.stringify(first.result));
      const firstId = first.parsed.review.id as string;
      const predecessorRevision = first.parsed.review.revision as number;

      const bare = await call('review_start', { projectPath: project, supersedes: firstId });
      assert.equal(bare.result?.isError, true, JSON.stringify(bare.result));
      assert.equal(bare.parsed?.ok, false);
      assert.match(String(bare.parsed?.error), /disposition/);

      const dispositionOnly = await call('review_start', {
        projectPath: project,
        supersedes: firstId,
        disposition: 'scope_changed',
      });
      assert.equal(dispositionOnly.parsed?.ok, false, JSON.stringify(dispositionOnly.result));
      assert.match(String(dispositionOnly.parsed?.error), /dispositionReason/);

      const orphan = await call('review_start', {
        projectPath: project,
        disposition: 'scope_changed',
        dispositionReason: 'no predecessor named',
        actor: 'review-coordinator',
      });
      assert.equal(orphan.parsed?.ok, false, JSON.stringify(orphan.result));
      assert.match(String(orphan.parsed?.error), /recovery disposition requires supersedes/);

      const second = await call('review_start', {
        projectPath: project,
        supersedes: firstId,
        disposition: 'scope_changed',
        dispositionReason: 'candidate scope moved',
        actor: 'review-coordinator',
      });
      assert.equal(second.parsed?.ok, true, JSON.stringify(second.result));
      const secondId = second.parsed.review.id as string;
      assert.equal(second.parsed.review.recovery.predecessorLineageId, firstId);
      assert.equal(second.parsed.review.recovery.predecessorRevision, predecessorRevision);
      assert.equal(second.parsed.review.recovery.consumedCorrectionAttempts, 0);

      const fetched = await call('review_get', { projectPath: project, reviewId: secondId });
      assert.equal(fetched.parsed?.ok, true, JSON.stringify(fetched.result));
      assert.deepEqual(fetched.parsed.review.recovery, second.parsed.review.recovery);
      assert.equal(fetched.parsed.review.evidence[0].recovery.predecessorRevision, predecessorRevision);
    });
  });

  test('generation: a supersession chain freezes generations 1, 2, 3 in summaries and a second supersede of B refuses as a fork', async () => {
    const project = await tempGitProject();
    await withReviewSession(async (call) => {
      writeFileSync(join(project, 'app.txt'), 'v2\n');
      const first = await call('review_start', { projectPath: project });
      assert.equal(first.parsed?.ok, true, JSON.stringify(first.result));
      assert.equal(first.parsed.review.generation, 1);
      const firstId = first.parsed.review.id as string;

      const second = await call('review_start', {
        projectPath: project,
        supersedes: firstId,
        disposition: 'scope_changed',
        dispositionReason: 'scope settled after the first pass',
        actor: 'review-coordinator',
      });
      assert.equal(second.parsed?.ok, true, JSON.stringify(second.result));
      assert.equal(second.parsed.review.generation, 2);
      const secondId = second.parsed.review.id as string;

      const third = await call('review_start', {
        projectPath: project,
        supersedes: secondId,
        disposition: 'scope_changed',
        dispositionReason: 'scope settled after the second pass',
        actor: 'review-coordinator',
      });
      assert.equal(third.parsed?.ok, true, JSON.stringify(third.result));
      assert.equal(third.parsed.review.generation, 3);
      const thirdId = third.parsed.review.id as string;

      const listed = await call('review_list', { projectPath: project });
      assert.equal(listed.parsed?.ok, true, JSON.stringify(listed.result));
      const generationById = new Map((listed.parsed.reviews as any[]).map((review: any) => [review.id, review.generation]));
      assert.equal(generationById.get(firstId), 1);
      assert.equal(generationById.get(secondId), 2);
      assert.equal(generationById.get(thirdId), 3);

      const fork = await call('review_start', {
        projectPath: project,
        supersedes: secondId,
        disposition: 'scope_changed',
        dispositionReason: 'trying to fork the lineage',
        actor: 'review-coordinator',
      });
      assert.equal(fork.result?.isError, true, JSON.stringify(fork.result));
      assert.equal(fork.parsed?.ok, false);
      assert.match(String(fork.parsed?.error), /already has a successor/);

      const afterFork = await call('review_list', { projectPath: project });
      assert.equal(afterFork.parsed.reviews.length, 3, 'the refused fork creates nothing');
    });
  });

  test('generation: a legacy stored review without generation superseded gets generation 2', async () => {
    const project = await tempGitProject();
    await withReviewSession(async (call) => {
      writeFileSync(join(project, 'app.txt'), 'v2\n');
      const first = await call('review_start', { projectPath: project });
      assert.equal(first.parsed?.ok, true, JSON.stringify(first.result));
      const firstId = first.parsed.review.id as string;

      const statePath = join(project, '.gentle-mcp', 'state.json');
      const stored = JSON.parse(readFileSync(statePath, 'utf8'));
      const legacyEntry = stored.reviews.find((review: any) => review.id === firstId);
      delete legacyEntry.generation;
      delete legacyEntry.evidence[0].generation;
      writeFileSync(statePath, JSON.stringify(stored));

      const second = await call('review_start', {
        projectPath: project,
        supersedes: firstId,
        disposition: 'scope_changed',
        dispositionReason: 'legacy predecessor replaced',
        actor: 'review-coordinator',
      });
      assert.equal(second.parsed?.ok, true, JSON.stringify(second.result));
      assert.equal(second.parsed.review.generation, 2);
    });
  });

  test('recovery disposition preconditions: invalidated needs an invalidated predecessor and escalated needs maintainer authorization', async () => {
    const project = await tempGitProject();
    await withReviewSession(async (call) => {
      writeFileSync(join(project, 'app.txt'), 'v2\n');
      const first = await call('review_start', { projectPath: project });
      const firstId = first.parsed.review.id as string;

      const invalidated = await call('review_start', {
        projectPath: project,
        supersedes: firstId,
        disposition: 'invalidated',
        dispositionReason: 'predecessor declared invalid',
        actor: 'review-coordinator',
      });
      assert.equal(invalidated.parsed?.ok, false, JSON.stringify(invalidated.result));
      assert.match(String(invalidated.parsed?.error), /disposition invalidated requires an invalidated predecessor/);

      const escalated = await call('review_start', {
        projectPath: project,
        supersedes: firstId,
        disposition: 'escalated',
        dispositionReason: 'risk raised by the maintainer',
        actor: 'review-coordinator',
      });
      assert.equal(escalated.parsed?.ok, false, JSON.stringify(escalated.result));
      assert.match(String(escalated.parsed?.error), /maintainerAuthorization/);
    });
  });

  test('a scope_changed successor of a correcting predecessor inherits the consumed correction attempt and cannot correct again', async () => {
    const project = await tempGitProject();
    await withReviewSession(async (call) => {
      writeFileSync(join(project, 'app.sh'), '#!/bin/sh\n');
      const assessed = await call('review_assess', { projectPath: project });
      const first = await call('review_start', {
        projectPath: project,
        consent: { diffSha256: assessed.parsed.assessment.diffSha256 },
      });
      assert.equal(first.parsed?.ok, true, JSON.stringify(first.result));
      const firstId = first.parsed.review.id as string;
      await captureAllLenses(call, project, firstId, 'risk', 'app.sh');
      const sealed = await call('review_seal', { projectPath: project, reviewId: firstId });
      assert.equal(sealed.parsed.review.verdict, 'changes_requested');
      const correcting = await call('review_correction_start', { projectPath: project, reviewId: firstId });
      assert.equal(correcting.parsed?.ok, true, JSON.stringify(correcting.result));
      const predecessorRevision = correcting.parsed.review.evidence.length as number;

      const second = await call('review_start', {
        projectPath: project,
        consent: { diffSha256: assessed.parsed.assessment.diffSha256 },
        supersedes: firstId,
        disposition: 'scope_changed',
        dispositionReason: 'correction scope moved to a fresh candidate',
        actor: 'review-coordinator',
      });
      assert.equal(second.parsed?.ok, true, JSON.stringify(second.result));
      assert.equal(second.parsed.review.recovery.consumedCorrectionAttempts, 1);
      assert.equal(second.parsed.review.recovery.predecessorRevision, predecessorRevision);
      const secondId = second.parsed.review.id as string;

      await captureAllLenses(call, project, secondId, 'risk', 'app.sh');
      const sealedSecond = await call('review_seal', { projectPath: project, reviewId: secondId });
      assert.equal(sealedSecond.parsed.review.verdict, 'changes_requested', JSON.stringify(sealedSecond.result));
      const refused = await call('review_correction_start', { projectPath: project, reviewId: secondId });
      assert.equal(refused.result?.isError, true, JSON.stringify(refused.result));
      assert.equal(refused.parsed?.ok, false);
      assert.match(String(refused.parsed?.error), /correction round already consumed by predecessor recovery/);
    });
  });

  test('abandon and invalidate refuse an acknowledged approved review and its receipt still covers', async () => {
    const project = await tempGitProject();
    await withReviewSession(async (call) => {
      writeFileSync(join(project, 'app.sh'), '#!/bin/sh\n');
      const assessed = await call('review_assess', { projectPath: project });
      const started = await call('review_start', {
        projectPath: project,
        consent: { diffSha256: assessed.parsed.assessment.diffSha256 },
      });
      assert.equal(started.parsed?.ok, true, JSON.stringify(started.result));
      const reviewId = started.parsed.review.id as string;
      await captureAllLenses(call, project, reviewId, 'no-blocker', 'app.sh');
      const sealed = await call('review_seal', { projectPath: project, reviewId });
      assert.equal(sealed.parsed?.ok, true, JSON.stringify(sealed.result));
      const acked = await call('review_ack', { projectPath: project, reviewId, by: 'reviewer' });
      assert.equal(acked.parsed?.ok, true, JSON.stringify(acked.result));
      assert.equal(typeof acked.parsed.review.receipt?.id, 'string');

      const abandon = await call('review_abandon', { projectPath: project, reviewId, reason: 'trying to release it anyway' });
      assert.equal(abandon.result?.isError, true, JSON.stringify(abandon.result));
      assert.equal(abandon.parsed?.ok, false);
      assert.match(String(abandon.parsed?.error), /cannot abandon a acknowledged review/);

      const invalidate = await call('review_invalidate', { projectPath: project, reviewId, reason: 'trying to release it anyway' });
      assert.equal(invalidate.result?.isError, true, JSON.stringify(invalidate.result));
      assert.equal(invalidate.parsed?.ok, false);
      assert.match(String(invalidate.parsed?.error), /pristine/);

      const coverage = await call('review_coverage', { projectPath: project });
      assert.equal(coverage.parsed?.ok, true, JSON.stringify(coverage.result));
      assert.equal(coverage.parsed.coverage.covered, true, 'a refused release must not disturb the approved receipt');
      assert.equal(coverage.parsed.coverage.reviewId, reviewId);
    });
  });

  test('review_status derives the next transition for a fresh candidate and mid-review', async () => {
    const project = await tempGitProject();
    await withReviewSession(async (call) => {
      writeFileSync(join(project, 'app.sh'), '#!/bin/sh\n');
      const fresh = await call('review_status', { projectPath: project });
      assert.equal(fresh.parsed?.ok, true, JSON.stringify(fresh.result));
      assert.equal(fresh.parsed.status.transition.kind, 'execute');
      assert.equal(fresh.parsed.status.transition.reasonCode, 'fresh_target_ready');
      assert.equal(fresh.parsed.status.transition.execute.operation, 'review.start');
      assert.equal(fresh.parsed.status.transition.execute.binding.revision, 0);
      assert.equal(fresh.parsed.status.revision, 0);

      const assessed = await call('review_assess', { projectPath: project });
      const started = await call('review_start', {
        projectPath: project,
        consent: { diffSha256: assessed.parsed.assessment.diffSha256 },
      });
      const reviewId = started.parsed.review.id as string;
      assert.equal(started.parsed.review.revision, 1, 'review_start summary carries revision = evidence length');

      const midReview = await call('review_status', { projectPath: project, reviewId });
      assert.equal(midReview.parsed?.ok, true, JSON.stringify(midReview.result));
      assert.equal(midReview.parsed.status.transition.kind, 'collect');
      assert.equal(midReview.parsed.status.transition.reasonCode, 'lens_capture_required');
      assert.equal(midReview.parsed.status.revision, 1);
      assert.equal(midReview.parsed.status.reviewId, reviewId);
      assert.ok(
        midReview.parsed.status.transition.collect.inputs.length > 0,
        'collect names the missing lens inputs',
      );
    });
  });

  test('review_capture with a stale expectedRevision conflicts and stores nothing; current revision succeeds and increments', async () => {
    const project = await tempGitProject();
    await withReviewSession(async (call) => {
      writeFileSync(join(project, 'app.sh'), '#!/bin/sh\n');
      const assessed = await call('review_assess', { projectPath: project });
      const started = await call('review_start', {
        projectPath: project,
        consent: { diffSha256: assessed.parsed.assessment.diffSha256 },
      });
      const reviewId = started.parsed.review.id as string;
      const beforeRevision = started.parsed.review.revision as number;
      assert.equal(beforeRevision, 1);

      const stale = await call('review_capture', {
        projectPath: project,
        reviewId,
        lens: 'risk',
        severity: 'warning',
        path: 'app.sh',
        line: 1,
        message: 'risk pass complete',
        expectedRevision: beforeRevision + 5,
      });
      assert.equal(stale.result?.isError, true, JSON.stringify(stale.result));
      assert.equal(stale.parsed?.ok, false);
      assert.match(String(stale.parsed?.error), /revision conflict/);

      const afterStale = await call('review_get', { projectPath: project, reviewId });
      assert.equal(afterStale.parsed.review.findings.length, 0, 'a revision-conflicted capture stores nothing');
      assert.equal(afterStale.parsed.review.revision, beforeRevision);

      const captured = await call('review_capture', {
        projectPath: project,
        reviewId,
        lens: 'risk',
        severity: 'warning',
        path: 'app.sh',
        line: 1,
        message: 'risk pass complete',
        expectedRevision: beforeRevision,
      });
      assert.equal(captured.parsed?.ok, true, JSON.stringify(captured.result));
      assert.equal(captured.parsed.review.revision, beforeRevision + 1, 'capture increments revision by exactly 1');
      assert.equal(captured.parsed.review.evidence.length, beforeRevision + 1);

      const listed = await call('review_list', { projectPath: project });
      const summary = listed.parsed.reviews.find((r: any) => r.id === reviewId);
      assert.equal(summary.revision, beforeRevision + 1, 'summary revision tracks the evidence length');
    });
  });

  test('review mutation without expectedRevision is refused and stores nothing (ADR 0026)', async () => {
    const project = await tempGitProject();
    await withReviewSession(async (call) => {
      writeFileSync(join(project, 'app.sh'), '#!/bin/sh\n');
      const assessed = await call('review_assess', { projectPath: project });
      const started = await call('review_start', {
        projectPath: project,
        consent: { diffSha256: assessed.parsed.assessment.diffSha256 },
      });
      const reviewId = started.parsed.review.id as string;
      const beforeRevision = started.parsed.review.revision as number;

      const status = await call('review_status', { projectPath: project, reviewId });
      assert.equal(status.parsed.status.revision, beforeRevision, 'status binding carries the revision mutations must pass');

      const missing = await call('review_capture', {
        projectPath: project,
        reviewId,
        lens: 'risk',
        severity: 'warning',
        path: 'app.sh',
        line: 1,
        message: 'risk pass complete',
        omitExpectedRevision: true,
      });
      assert.notEqual(missing.parsed?.ok, true, `missing expectedRevision must not succeed: ${JSON.stringify(missing.result)}`);
      assert.equal(missing.parsed?.ok === false || missing.result?.isError === true, true, JSON.stringify(missing.result));

      const after = await call('review_get', { projectPath: project, reviewId });
      assert.equal(after.parsed.review.findings.length, 0, 'a mutation without expectedRevision stores nothing');
      assert.equal(after.parsed.review.revision, beforeRevision, 'revision unchanged after refused mutation');
    });
  });

  test('revision increments by exactly 1 per mutation across start-capture-seal-ack when chaining returned revisions', async () => {
    const project = await tempGitProject();
    await withReviewSession(async (call) => {
      writeFileSync(join(project, 'app.sh'), '#!/bin/sh\n');
      const assessed = await call('review_assess', { projectPath: project });
      const started = await call('review_start', {
        projectPath: project,
        consent: { diffSha256: assessed.parsed.assessment.diffSha256 },
      });
      assert.equal(started.parsed?.ok, true, JSON.stringify(started.result));
      const reviewId = started.parsed.review.id as string;
      let revision = started.parsed.review.revision as number;
      assert.equal(revision, 1);

      for (const lens of ['risk', 'readability', 'reliability', 'resilience']) {
        const captured = await call('review_capture', {
          projectPath: project,
          reviewId,
          lens,
          severity: 'warning',
          path: 'app.sh',
          line: 1,
          message: `${lens} pass complete`,
          expectedRevision: revision,
        });
        assert.equal(captured.parsed?.ok, true, JSON.stringify(captured.result));
        assert.equal(captured.parsed.review.revision, revision + 1, 'capture increments revision by exactly 1');
        revision = captured.parsed.review.revision;
      }

      const sealed = await call('review_seal', { projectPath: project, reviewId, expectedRevision: revision });
      assert.equal(sealed.parsed?.ok, true, JSON.stringify(sealed.result));
      assert.equal(sealed.parsed.review.revision, revision + 1, 'seal increments revision by exactly 1');
      revision = sealed.parsed.review.revision;

      const acked = await call('review_ack', { projectPath: project, reviewId, by: 'reviewer', expectedRevision: revision });
      assert.equal(acked.parsed?.ok, true, JSON.stringify(acked.result));
      assert.equal(acked.parsed.review.revision, revision + 1, 'ack increments revision by exactly 1');
    });
  });
});

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function tempUnbornGitProject(): Promise<string> {
  const project = tempProject();
  await git(project, 'init', '-q');
  await git(project, 'config', 'user.email', 'test@gentle-mcp.local');
  await git(project, 'config', 'user.name', 'gentle-mcp test');
  await git(project, 'config', 'commit.gpgsign', 'false');
  writeFileSync(join(project, 'staged.sh'), '#!/bin/sh\n');
  await git(project, 'add', 'staged.sh');
  return project;
}

describe('review service races and unborn HEAD (built dist services)', () => {
  const NOW = '2026-01-01T00:00:00.000Z';
  const SHA = 'a'.repeat(64);
  const LENSES = ['risk', 'readability', 'reliability', 'resilience'];

  test('start race: a task created while capture is pending survives alongside the new review', async () => {
    const { createReviewService } = (await import('../../dist/server/review.js')) as any;
    const { createTaskService } = (await import('../../dist/server/tasks.js')) as any;
    const { JsonStateStore } = (await import('../../dist/adapters/json-state-store.js')) as any;
    const project = tempProject();
    const store = new JsonStateStore();
    const tasks = createTaskService(store, { newId: () => 'task-race-1', now: () => NOW });
    const gate = deferred<any>();
    const reviews = createReviewService(store, {
      newId: () => 'review-race-1',
      now: () => NOW,
      captureDiff: async () => gate.promise,
    });
    const startPromise = reviews.start(project, {});
    tasks.create(project, { title: 'Concurrent task' });
    gate.resolve({ diffSha256: SHA, filesChanged: ['app.txt'], baseRef: 'HEAD', patch: '' });
    const summary = await startPromise;
    assert.equal(summary.id, 'review-race-1');
    const reloaded = store.load(project);
    assert.deepEqual(reloaded.tasks.map((task: any) => task.id), ['task-race-1']);
    assert.deepEqual(reloaded.reviews.map((review: any) => review.id), ['review-race-1']);
  });

  test('seal race: a blocker captured during seal recapture is present and forces changes_requested', async () => {
    const { createReviewService } = (await import('../../dist/server/review.js')) as any;
    const { JsonStateStore } = (await import('../../dist/adapters/json-state-store.js')) as any;
    const project = tempProject();
    const store = new JsonStateStore();
    const sealGate = deferred<any>();
    let captureCalls = 0;
    const reviews = createReviewService(store, {
      newId: () => 'review-seal-race-1',
      now: () => NOW,
      captureDiff: async () => {
        captureCalls += 1;
        if (captureCalls === 1) {
          return {
            diffSha256: SHA,
            filesChanged: ['app.ts'],
            baseRef: 'HEAD',
            patch: '',
            frozenFiles: [{ path: 'app.ts', sha256: SHA, size: 1, lineCount: 1 }],
          };
        }
        return sealGate.promise;
      },
    });
    const started = await reviews.start(project, {
      lenses: ['risk', 'readability', 'reliability', 'resilience'],
      lensesReason: 'the seal race needs every lens captured',
      consent: { diffSha256: SHA },
    });
    for (const [index, lens] of LENSES.entries()) {
      reviews.capture(project, started.id, { lens, severity: 'warning', message: `${lens} pass complete`, expectedRevision: started.revision + index });
    }
    // The seal is bound to the revision after the late capture (ADR 0026):
    // a seal whose expected revision no longer matches inside the lock is
    // refused, so this caller binds the post-late-capture revision.
    const sealPromise = reviews.seal(project, started.id, started.revision + 5);
    reviews.capture(project, started.id, { lens: 'risk', severity: 'blocker', message: 'late blocker during seal', expectedRevision: started.revision + 4 });
    sealGate.resolve({
      diffSha256: SHA,
      filesChanged: ['app.ts'],
      baseRef: 'HEAD',
      patch: '',
      frozenFiles: [{ path: 'app.ts', sha256: SHA, size: 1, lineCount: 1 }],
    });
    const sealed = await sealPromise;
    assert.equal(sealed.verdict, 'changes_requested');
    assert.ok(
      sealed.findings.some((finding: any) => finding.severity === 'blocker' && finding.message === 'late blocker during seal'),
      `findings: ${JSON.stringify(sealed.findings)}`,
    );
    const reloaded = store.load(project).reviews[0];
    assert.equal(reloaded.verdict, 'changes_requested');
    assert.equal(reloaded.findings.length, 5);
  });

  test('unborn HEAD review seals through the service with an empty stored baseRef', async () => {
    const { createReviewService } = (await import('../../dist/server/review.js')) as any;
    const { JsonStateStore } = (await import('../../dist/adapters/json-state-store.js')) as any;
    const project = await tempUnbornGitProject();
    const reviews = createReviewService(new JsonStateStore());
    const assessed = await reviews.assess(project);
    const started = await reviews.start(project, { consent: { diffSha256: assessed.diffSha256 } });
    assert.equal(started.baseRef, '');
    assert.deepEqual(started.filesChanged, ['staged.sh'], 'unchanged staged content must be fingerprinted at start');
    for (const [index, lens] of LENSES.entries()) {
      reviews.capture(project, started.id, { lens, severity: 'warning', message: `${lens} pass complete`, expectedRevision: started.revision + index });
    }
    const sealed = await reviews.seal(project, started.id, started.revision + 4);
    assert.equal(sealed.status, 'verdict_ready');
    assert.equal(sealed.verdict, 'approved');
    assert.equal(sealed.baseRef, '');
  });

  test('unborn HEAD seal reports stale when the staged file is edited after capture', async () => {
    const { createReviewService } = (await import('../../dist/server/review.js')) as any;
    const { JsonStateStore } = (await import('../../dist/adapters/json-state-store.js')) as any;
    const project = await tempUnbornGitProject();
    const reviews = createReviewService(new JsonStateStore());
    const assessed = await reviews.assess(project);
    const started = await reviews.start(project, { consent: { diffSha256: assessed.diffSha256 } });
    for (const [index, lens] of LENSES.entries()) {
      reviews.capture(project, started.id, { lens, severity: 'warning', message: `${lens} pass complete`, expectedRevision: started.revision + index });
    }
    writeFileSync(join(project, 'staged.sh'), '#!/bin/sh\nstaged v2 edited\n');
    await assert.rejects(() => reviews.seal(project, started.id, started.revision + 4), /review is stale: diff changed since capture/);
  });

  test('unborn HEAD seal reports stale when changed content is re-staged after capture', async () => {
    const { createReviewService } = (await import('../../dist/server/review.js')) as any;
    const { JsonStateStore } = (await import('../../dist/adapters/json-state-store.js')) as any;
    const project = await tempUnbornGitProject();
    const reviews = createReviewService(new JsonStateStore());
    const assessed = await reviews.assess(project);
    const started = await reviews.start(project, { consent: { diffSha256: assessed.diffSha256 } });
    assert.equal(started.baseRef, '');
    for (const [index, lens] of LENSES.entries()) {
      reviews.capture(project, started.id, { lens, severity: 'warning', message: `${lens} pass complete`, expectedRevision: started.revision + index });
    }
    writeFileSync(join(project, 'staged.sh'), '#!/bin/sh\nstaged v2 restaged\n');
    await git(project, 'add', 'staged.sh');
    await assert.rejects(() => reviews.seal(project, started.id, started.revision + 4), /review is stale: diff changed since capture/);
  });

  test('context totals: more than ten open reviews carry the full total, truncated flag, and rendered total count', async () => {
    const { buildContext } = (await import('../../dist/server/skills.js')) as any;
    const { createReview } = (await import('../../dist/domain/review.js')) as any;
    const reviews = Array.from({ length: 12 }, (_, index) =>
      createReview({ id: `r-${index}`, baseRef: 'HEAD', diffSha256: SHA, filesChanged: ['app.txt'], now: NOW }),
    );
    const state = {
      schemaVersion: 1,
      project: { rootPath: '/work/p', name: 'p' },
      createdAt: NOW,
      setups: {},
      tasks: [],
      reviews,
    };
    const store = { load: () => state, save: () => undefined };
    const loader = () => ({ entries: [], readSkillFile: () => '' });
    const { context, text } = buildContext(store, loader, { projectRoot: '/work/p', budgetChars: 20_000 });
    assert.equal(context.openReviews.length, 10);
    assert.equal(context.openReviewsTotal, 12);
    assert.equal(context.openReviewsTruncated, true);
    assert.ok(String(text).includes('open reviews (12):'), `text: ${text}`);
  });
});

describe('review lens execution over the built service', () => {
  const NOW = '2026-01-01T00:00:00.000Z';
  const SHA = 'a'.repeat(64);
  const MOVED = 'b'.repeat(64);
  const PATCH = 'diff --git a/app.ts b/app.ts\n+const x = 1;\n';

  // One medium candidate whose only planned lens is reliability. `hashes`
  // sequences the diff fingerprint per capture: start consumes the first,
  // the pre-execution re-check the second, the post-execution one the third
  // (a shorter list repeats its last value).
  async function startedReview(options: { hashes?: string[]; executeLens?: any; materializeProbe?: any; runProbeCommand?: any; lenses?: string[]; patch?: string; frozenFiles?: any[] } = {}) {
    const { createReviewService } = (await import('../../dist/server/review.js')) as any;
    const { JsonStateStore } = (await import('../../dist/adapters/json-state-store.js')) as any;
    const project = tempProject();
    const store = new JsonStateStore();
    const hashes = options.hashes ?? [SHA];
    const patch = options.patch ?? PATCH;
    const frozenFiles = options.frozenFiles ?? [{ path: 'app.ts', sha256: SHA, size: 12, lineCount: 3 }];
    let captureCalls = 0;
    const reviews = createReviewService(store, {
      newId: () => 'review-exec-1',
      now: () => NOW,
      captureDiff: async () => {
        const hash = hashes[Math.min(captureCalls, hashes.length - 1)];
        captureCalls += 1;
        return {
          diffSha256: hash,
          filesChanged: frozenFiles.map((file: any) => file.path),
          baseRef: 'HEAD',
          patch,
          frozenFiles,
          originalChangedLines: 1,
        };
      },
      ...(options.executeLens !== undefined ? { executeLens: options.executeLens } : {}),
      ...(options.runProbeCommand !== undefined ? { runProbeCommand: options.runProbeCommand } : {}),
      materializeProbe:
        options.materializeProbe ??
        (async () => ({ probeDir: join(project, 'probe-fixture'), verifiedFiles: 1, dispose: async () => undefined })),
    });
    const lenses = options.lenses ?? ['reliability'];
    const started = await reviews.start(
      project,
      lenses.length > 0
        ? {
            lenses,
            lensesReason: 'one lens executes over the frozen candidate',
            consent: { diffSha256: SHA },
          }
        : {},
    );
    return { project, store, reviews, started };
  }

  test('executeLens admits the validated findings and the verdict machinery sees the lens', async () => {
    const requests: any[] = [];
    const { project, reviews, started } = await startedReview({
      executeLens: async (request: any) => {
        requests.push(request);
        return {
          attestedBy: 'fake-lens',
          findings: [
            { lens: 'reliability', severity: 'warning', path: 'app.ts', line: 2, message: '  error path is covered  ' },
          ],
        };
      },
    });
    const executed = await reviews.executeLens(project, started.id, {
      lens: 'reliability',
      expectedRevision: started.revision,
    });
    assert.equal(requests.length, 1);
    assert.equal(requests[0].reviewId, started.id);
    assert.equal(requests[0].lens, 'reliability');
    assert.equal(requests[0].diffSha256, SHA);
    assert.equal(requests[0].patch, PATCH, 'the executor receives the frozen patch text');
    assert.deepEqual(requests[0].frozenFiles, [{ path: 'app.ts', sha256: SHA, size: 12, lineCount: 3 }]);
    assert.equal(executed.findings.length, 1);
    assert.equal(executed.findings[0].message, 'error path is covered');
    assert.equal(executed.findings[0].attestedBy, 'fake-lens');
    assert.equal(executed.findings[0].recordedAt, NOW);
    assert.equal(executed.evidence.length, started.revision + 1);
    const sealed = await reviews.seal(project, started.id, started.revision + 1);
    assert.equal(sealed.verdict, 'approved');
    assert.deepEqual(sealed.findings.map((finding: any) => finding.lens), ['reliability']);
  });

  test('a candidate that moved before execution is refused as candidate_moved and stores nothing', async () => {
    let executed = 0;
    const { project, store, reviews, started } = await startedReview({
      hashes: [SHA, MOVED],
      executeLens: async () => {
        executed += 1;
        return { attestedBy: 'fake-lens', findings: [] };
      },
    });
    await assert.rejects(
      () => reviews.executeLens(project, started.id, { lens: 'reliability', expectedRevision: started.revision }),
      /candidate_moved/,
    );
    assert.equal(executed, 0, 'the executor never runs against a moved candidate');
    assert.equal(store.load(project).reviews[0].findings.length, 0);
  });

  test('a lens outside the frozen plan is refused as lens_not_planned before any capture', async () => {
    let executed = 0;
    const { project, reviews, started } = await startedReview({
      executeLens: async () => {
        executed += 1;
        return { attestedBy: 'fake-lens', findings: [] };
      },
    });
    await assert.rejects(
      () => reviews.executeLens(project, started.id, { lens: 'risk', expectedRevision: started.revision }),
      /lens_not_planned/,
    );
    assert.equal(executed, 0);
  });

  test('a stale expectedRevision is refused before the executor runs', async () => {
    let executed = 0;
    const { project, reviews, started } = await startedReview({
      executeLens: async () => {
        executed += 1;
        return { attestedBy: 'fake-lens', findings: [] };
      },
    });
    await assert.rejects(
      () => reviews.executeLens(project, started.id, { lens: 'reliability', expectedRevision: 0 }),
      /revision conflict/,
    );
    assert.equal(executed, 0);
  });

  test('a malformed result stores nothing even when an earlier finding in it is valid', async () => {
    const { project, store, reviews, started } = await startedReview({
      executeLens: async () => ({
        attestedBy: 'fake-lens',
        findings: [
          { lens: 'reliability', severity: 'warning', message: 'valid first finding' },
          { lens: 'reliability', severity: 'critical', message: 'unknown severity' },
        ],
      }),
    });
    await assert.rejects(
      () => reviews.executeLens(project, started.id, { lens: 'reliability', expectedRevision: started.revision }),
      /malformed_result/,
    );
    assert.equal(store.load(project).reviews[0].findings.length, 0, 'validation happens before any admission');
  });

  test('a clean execution that reports no finding is refused and stores nothing', async () => {
    const { project, store, reviews, started } = await startedReview({
      executeLens: async () => ({ attestedBy: 'fake-lens', findings: [] }),
    });
    await assert.rejects(
      () => reviews.executeLens(project, started.id, { lens: 'reliability', expectedRevision: started.revision }),
      /malformed_result/,
    );
    assert.equal(store.load(project).reviews[0].findings.length, 0, 'a silent lens leaves no misleading success');
  });

  test('a service without an executor refuses as executor_unavailable instead of crashing', async () => {
    const { project, reviews, started } = await startedReview();
    await assert.rejects(
      () => reviews.executeLens(project, started.id, { lens: 'reliability', expectedRevision: started.revision }),
      /executor_unavailable/,
    );
  });

  test('a candidate that moves during execution is refused as candidate_moved and stores nothing', async () => {
    let executed = 0;
    const { project, store, reviews, started } = await startedReview({
      hashes: [SHA, SHA, MOVED],
      executeLens: async () => {
        executed += 1;
        return {
          attestedBy: 'fake-lens',
          findings: [{ lens: 'reliability', severity: 'warning', message: 'looks fine' }],
        };
      },
    });
    await assert.rejects(
      () => reviews.executeLens(project, started.id, { lens: 'reliability', expectedRevision: started.revision }),
      /candidate_moved/,
    );
    assert.equal(executed, 1, 'the second drift check runs after the executor');
    assert.equal(store.load(project).reviews[0].findings.length, 0, 'a late drift stores nothing');
  });

  test('relay request returns a prompt with the fixture patch and stores nothing', async () => {
    const { project, store, reviews, started } = await startedReview();
    const before = store.load(project).reviews[0];
    const request = await reviews.relayRequest(project, started.id, {
      lens: 'reliability',
      expectedRevision: started.revision,
    });
    assert.equal(request.reviewId, started.id);
    assert.equal(request.lens, 'reliability');
    assert.equal(request.expectedRevision, started.revision);
    assert.ok(request.prompt.includes(PATCH), `relay prompt must carry the fixture patch: ${request.prompt}`);
    assert.ok(request.prompt.includes('+const x = 1;'), `relay prompt must carry the patch text: ${request.prompt}`);
    const after = store.load(project).reviews[0];
    assert.equal(after.findings.length, 0, 'relay request stores no findings');
    assert.equal(after.evidence.length, before.evidence.length, 'relay request records no evidence');
    assert.equal(after.evidence.length, started.revision, 'relay request bumps no revision');
  });

  test('relay request on a moved candidate refuses candidate_moved and stores nothing', async () => {
    const { project, store, reviews, started } = await startedReview({ hashes: [SHA, MOVED] });
    await assert.rejects(
      () => reviews.relayRequest(project, started.id, { lens: 'reliability', expectedRevision: started.revision }),
      /candidate_moved/,
    );
    assert.equal(store.load(project).reviews[0].findings.length, 0);
    assert.equal(store.load(project).reviews[0].evidence.length, started.revision);
  });

  test('relay request on an unplanned lens refuses lens_not_planned', async () => {
    const { project, reviews, started } = await startedReview();
    await assert.rejects(
      () => reviews.relayRequest(project, started.id, { lens: 'risk', expectedRevision: started.revision }),
      /lens_not_planned/,
    );
  });

  test('relay submit admits a valid submitted result with the host attestedBy and one clock, then seals approved', async () => {
    const { project, reviews, started } = await startedReview();
    await reviews.relayRequest(project, started.id, { lens: 'reliability', expectedRevision: started.revision });
    const submitted = await reviews.relaySubmit(project, started.id, {
      lens: 'reliability',
      expectedRevision: started.revision,
      attestedBy: 'host-agent',
      findings: [
        { lens: 'reliability', severity: 'warning', path: 'app.ts', line: 2, message: '  error path is covered  ' },
      ],
    });
    assert.equal(submitted.findings.length, 1);
    assert.equal(submitted.findings[0].message, 'error path is covered');
    assert.equal(submitted.findings[0].attestedBy, 'host-agent', 'the submitted attestedBy is bound to the finding');
    assert.equal(submitted.findings[0].recordedAt, NOW);
    assert.equal(submitted.evidence.length, started.revision + 1);
    const sealed = await reviews.seal(project, started.id, started.revision + 1);
    assert.equal(sealed.verdict, 'approved');
    assert.deepEqual(sealed.findings.map((finding: any) => finding.lens), ['reliability']);
  });

  test('relay submit with empty findings refuses malformed_result and stores nothing', async () => {
    const { project, store, reviews, started } = await startedReview();
    await assert.rejects(
      () =>
        reviews.relaySubmit(project, started.id, {
          lens: 'reliability',
          expectedRevision: started.revision,
          attestedBy: 'host-agent',
          findings: [],
        }),
      /malformed_result/,
    );
    assert.equal(store.load(project).reviews[0].findings.length, 0);
    assert.equal(store.load(project).reviews[0].evidence.length, started.revision);
  });

  test('relay submit with a malformed tail refuses the whole result and stores nothing', async () => {
    const { project, store, reviews, started } = await startedReview();
    await assert.rejects(
      () =>
        reviews.relaySubmit(project, started.id, {
          lens: 'reliability',
          expectedRevision: started.revision,
          attestedBy: 'host-agent',
          findings: [
            { lens: 'reliability', severity: 'warning', message: 'valid first finding' },
            { lens: 'reliability', severity: 'critical', message: 'unknown severity' },
          ],
        }),
      /malformed_result/,
    );
    assert.equal(store.load(project).reviews[0].findings.length, 0, 'a malformed tail admits no valid head');
  });

  test('relay submit after the candidate moved between request and submit refuses candidate_moved and stores nothing', async () => {
    // Hash sequence: start SHA -> request SHA -> submit MOVED.
    const { project, store, reviews, started } = await startedReview({ hashes: [SHA, SHA, MOVED] });
    await reviews.relayRequest(project, started.id, { lens: 'reliability', expectedRevision: started.revision });
    await assert.rejects(
      () =>
        reviews.relaySubmit(project, started.id, {
          lens: 'reliability',
          expectedRevision: started.revision,
          attestedBy: 'host-agent',
          findings: [{ lens: 'reliability', severity: 'warning', message: 'looks fine' }],
        }),
      /candidate_moved/,
    );
    assert.equal(store.load(project).reviews[0].findings.length, 0);
    assert.equal(store.load(project).reviews[0].evidence.length, started.revision);
  });

  test('relay submit with a stale revision refuses before admission and stores nothing', async () => {
    const { project, store, reviews, started } = await startedReview();
    await assert.rejects(
      () =>
        reviews.relaySubmit(project, started.id, {
          lens: 'reliability',
          expectedRevision: 0,
          attestedBy: 'host-agent',
          findings: [{ lens: 'reliability', severity: 'warning', message: 'looks fine' }],
        }),
      /revision conflict/,
    );
    assert.equal(store.load(project).reviews[0].findings.length, 0);
  });

  const delay = (ms: number) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms));

  test('plan execution admits every lens in canonical plan order even when the executor resolves in reverse', async () => {
    const plan = ['risk', 'readability', 'reliability'];
    const delays: Record<string, number> = { risk: 60, readability: 40, reliability: 20 };
    const { project, store, reviews, started } = await startedReview({
      lenses: plan,
      executeLens: async (request: any) => {
        await delay(delays[request.lens] ?? 0);
        return {
          attestedBy: 'fake-lens',
          findings: [{ lens: request.lens, severity: 'warning', message: `${request.lens} finding` }],
        };
      },
    });
    const result = await reviews.executePlan(project, started.id, { expectedRevision: started.revision });
    assert.deepEqual(
      result.lenses,
      plan.map((lens) => ({ lens, ok: true, findings: 1 })),
    );
    assert.deepEqual(
      result.review.findings.map((finding: any) => finding.lens),
      plan,
      'stored finding order is plan order, not completion order',
    );
    assert.deepEqual(
      store.load(project).reviews[0].findings.map((finding: any) => finding.lens),
      plan,
    );
    assert.deepEqual(result.review.findings.map((finding: any) => finding.message), plan.map((lens) => `${lens} finding`));
    const sealed = await reviews.seal(project, started.id, result.review.evidence.length);
    assert.equal(sealed.verdict, 'approved');
  });

  test('plan execution launches lenses concurrently with at least two in flight', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const { project, reviews, started } = await startedReview({
      lenses: ['risk', 'reliability'],
      executeLens: async (request: any) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          await delay(40);
          return {
            attestedBy: 'fake-lens',
            findings: [{ lens: request.lens, severity: 'warning', message: `${request.lens} finding` }],
          };
        } finally {
          inFlight -= 1;
        }
      },
    });
    const result = await reviews.executePlan(project, started.id, { expectedRevision: started.revision });
    assert.ok(result.lenses.every((entry: any) => entry.ok === true), `outcomes: ${JSON.stringify(result.lenses)}`);
    assert.ok(maxInFlight >= 2, `expected at least 2 concurrent executions, saw max ${maxInFlight}`);
  });

  test('plan execution with one malformed lens records ok:false malformed_result, admits the others, and seal refuses incomplete', async () => {
    const { project, store, reviews, started } = await startedReview({
      lenses: ['risk', 'readability', 'reliability'],
      executeLens: async (request: any) => {
        if (request.lens === 'readability') {
          return {
            attestedBy: 'fake-lens',
            findings: [{ lens: 'readability', severity: 'critical', message: 'unknown severity' }],
          };
        }
        return {
          attestedBy: 'fake-lens',
          findings: [{ lens: request.lens, severity: 'warning', message: `${request.lens} finding` }],
        };
      },
    });
    const result = await reviews.executePlan(project, started.id, { expectedRevision: started.revision });
    assert.equal(result.lenses.length, 3);
    assert.deepEqual(result.lenses[0], { lens: 'risk', ok: true, findings: 1 });
    assert.equal(result.lenses[1].lens, 'readability');
    assert.equal(result.lenses[1].ok, false);
    assert.match(result.lenses[1].error, /malformed_result/);
    assert.deepEqual(result.lenses[2], { lens: 'reliability', ok: true, findings: 1 });
    assert.deepEqual(
      store.load(project).reviews[0].findings.map((finding: any) => finding.lens),
      ['risk', 'reliability'],
      'stored findings exist exactly for ok lenses',
    );
    await assert.rejects(
      () => reviews.seal(project, started.id, result.review.evidence.length),
      /missing lenses: readability/,
    );
  });

  test('plan execution with one executor timeout records executor_timeout and admits the other lenses', async () => {
    const { LensExecutionRefusedError } = (await import('../../dist/domain/review-execution.js')) as any;
    const { project, store, reviews, started } = await startedReview({
      lenses: ['risk', 'reliability', 'resilience'],
      executeLens: async (request: any) => {
        if (request.lens === 'reliability') {
          throw new LensExecutionRefusedError('executor_timeout', 'fake executor timed out');
        }
        return {
          attestedBy: 'fake-lens',
          findings: [{ lens: request.lens, severity: 'warning', message: `${request.lens} finding` }],
        };
      },
    });
    const result = await reviews.executePlan(project, started.id, { expectedRevision: started.revision });
    assert.deepEqual(result.lenses[0], { lens: 'risk', ok: true, findings: 1 });
    assert.equal(result.lenses[1].lens, 'reliability');
    assert.equal(result.lenses[1].ok, false);
    assert.match(result.lenses[1].error, /executor_timeout/);
    assert.deepEqual(result.lenses[2], { lens: 'resilience', ok: true, findings: 1 });
    assert.deepEqual(
      store.load(project).reviews[0].findings.map((finding: any) => finding.lens),
      ['risk', 'resilience'],
    );
  });

  test('plan execution on a moved candidate refuses candidate_moved and never calls the executor', async () => {
    let executed = 0;
    const { project, store, reviews, started } = await startedReview({
      hashes: [SHA, MOVED],
      lenses: ['risk', 'reliability'],
      executeLens: async () => {
        executed += 1;
        return { attestedBy: 'fake-lens', findings: [] };
      },
    });
    await assert.rejects(
      () => reviews.executePlan(project, started.id, { expectedRevision: started.revision }),
      /candidate_moved/,
    );
    assert.equal(executed, 0, 'the executor never runs against a moved candidate');
    assert.equal(store.load(project).reviews[0].findings.length, 0);
  });

  test('plan execution with a stale revision is refused before execution', async () => {
    let executed = 0;
    const { project, reviews, started } = await startedReview({
      lenses: ['risk', 'reliability'],
      executeLens: async () => {
        executed += 1;
        return { attestedBy: 'fake-lens', findings: [] };
      },
    });
    await assert.rejects(
      () => reviews.executePlan(project, started.id, { expectedRevision: 0 }),
      /revision conflict/,
    );
    assert.equal(executed, 0);
  });

  test('plan execution without an executor refuses executor_unavailable for the whole call', async () => {
    const { project, reviews, started } = await startedReview({ lenses: ['risk', 'reliability'] });
    await assert.rejects(
      () => reviews.executePlan(project, started.id, { expectedRevision: started.revision }),
      /executor_unavailable/,
    );
  });

  test('plan execution on a passive empty plan succeeds with zero outcomes and leaves the review unchanged', async () => {
    let executed = 0;
    const { project, store, reviews, started } = await startedReview({
      lenses: [],
      frozenFiles: [{ path: 'README.md', sha256: SHA, size: 12, lineCount: 3 }],
      executeLens: async () => {
        executed += 1;
        return { attestedBy: 'fake-lens', findings: [] };
      },
    });
    const result = await reviews.executePlan(project, started.id, { expectedRevision: started.revision });
    assert.deepEqual(result.lenses, []);
    assert.equal(executed, 0, 'an empty plan executes nothing');
    assert.equal(result.review.id, started.id);
    assert.equal(result.review.findings.length, 0);
    assert.equal(result.review.evidence.length, started.revision);
    assert.equal(store.load(project).reviews[0].evidence.length, started.revision);
  });

  test('relay plan request returns a prompt per planned lens with its own instruction and stores nothing', async () => {
    const plan = ['risk', 'readability', 'reliability'];
    const { project, store, reviews, started } = await startedReview({ lenses: plan });
    const before = store.load(project).reviews[0];
    const result = await reviews.relayPlanRequest(project, started.id, { expectedRevision: started.revision });
    assert.equal(result.reviewId, started.id);
    assert.equal(result.expectedRevision, started.revision);
    assert.deepEqual(result.lenses.map((entry: any) => entry.lens), plan);
    const instructions: Record<string, string> = {
      risk: 'What can break if this ships as-is',
      readability: 'Can the next reader tell what changed and why',
      reliability: 'Error paths: what happens on failure',
    };
    for (const entry of result.lenses) {
      assert.equal(entry.ok, true, `entry for ${entry.lens}: ${JSON.stringify(entry)}`);
      assert.ok(entry.prompt.includes(`You are executing one review lens: ${entry.lens}.`), `prompt names its lens: ${entry.prompt}`);
      assert.ok(entry.prompt.includes(instructions[entry.lens]), `prompt carries the ${entry.lens} instruction: ${entry.prompt}`);
      assert.ok(entry.prompt.includes(PATCH), `prompt carries the patch: ${entry.prompt}`);
    }
    const after = store.load(project).reviews[0];
    assert.equal(after.findings.length, 0, 'relay plan request stores no findings');
    assert.equal(after.evidence.length, before.evidence.length, 'relay plan request records no evidence');
    assert.equal(after.evidence.length, started.revision, 'relay plan request bumps no revision');
  });

  test('relay plan request on a moved candidate refuses candidate_moved for the whole call', async () => {
    const { project, store, reviews, started } = await startedReview({ hashes: [SHA, MOVED], lenses: ['risk', 'reliability'] });
    await assert.rejects(
      () => reviews.relayPlanRequest(project, started.id, { expectedRevision: started.revision }),
      /candidate_moved/,
    );
    assert.equal(store.load(project).reviews[0].findings.length, 0);
    assert.equal(store.load(project).reviews[0].evidence.length, started.revision);
  });

  test('relay plan request with an over-budget patch marks every lens ok:false context_budget_exceeded and stores nothing', async () => {
    const { project, store, reviews, started } = await startedReview({
      lenses: ['risk', 'reliability'],
      patch: `diff --git a/app.ts b/app.ts\n+${'x'.repeat(4 * 1024 * 1024)}\n`,
    });
    const result = await reviews.relayPlanRequest(project, started.id, { expectedRevision: started.revision });
    assert.deepEqual(result.lenses.map((entry: any) => entry.lens), ['risk', 'reliability']);
    for (const entry of result.lenses) {
      assert.equal(entry.ok, false, `entry for ${entry.lens} must refuse over budget`);
      assert.match(entry.error, /context_budget_exceeded/);
      assert.equal(entry.prompt, undefined, 'a refused entry carries no prompt');
    }
    assert.equal(store.load(project).reviews[0].findings.length, 0);
    assert.equal(store.load(project).reviews[0].evidence.length, started.revision);
  });

  // Relayed refutation (feature 0051): a blocker is captured by capturer-x,
  // the host refuter is handed a prompt, and its submission is admitted
  // through the same domain refutation the direct review_refute path uses.
  async function startedReviewWithBlocker(options: { hashes?: string[]; severity?: string; materializeProbe?: any; runProbeCommand?: any } = {}) {
    const ctx = await startedReview({ hashes: options.hashes, materializeProbe: options.materializeProbe, runProbeCommand: options.runProbeCommand });
    const captured = ctx.reviews.capture(ctx.project, ctx.started.id, {
      lens: 'reliability',
      severity: options.severity ?? 'blocker',
      path: 'app.ts',
      line: 2,
      message: 'guarded upstream is not checked',
      attestedBy: 'capturer-x',
      expectedRevision: ctx.started.revision,
    });
    return { ...ctx, captured, revision: captured.evidence.length };
  }

  test('relay refute request returns a prompt naming the blocker and capturer and stores nothing', async () => {
    const { project, store, reviews, started, revision } = await startedReviewWithBlocker();
    const before = store.load(project).reviews[0];
    const request = await reviews.relayRefuteRequest(project, started.id, {
      findingIndex: 0,
      expectedRevision: revision,
    });
    assert.equal(request.reviewId, started.id);
    assert.equal(request.findingIndex, 0);
    assert.equal(request.expectedRevision, revision);
    assert.ok(request.prompt.includes('guarded upstream is not checked'), `prompt must carry the blocker: ${request.prompt}`);
    assert.ok(request.prompt.includes('capturer-x'), `prompt must name the capturer: ${request.prompt}`);
    const after = store.load(project).reviews[0];
    assert.equal(after.findings[0].refutedBy, undefined, 'relay refute request stores no refutation');
    assert.equal(after.evidence.length, before.evidence.length, 'relay refute request records no evidence');
    assert.equal(after.evidence.length, revision, 'relay refute request bumps no revision');
  });

  test('relay refute request returns the probeDir and points its prompt at the probe tree, storing nothing', async () => {
    const requests: any[] = [];
    const probeDir = join(tmpdir(), 'gentle-mcp-probe-service-fixture', 'tree');
    const { project, store, reviews, started, revision } = await startedReviewWithBlocker({
      materializeProbe: async (request: any) => {
        requests.push(request);
        return { probeDir, verifiedFiles: 1, dispose: async () => undefined };
      },
    });
    const before = store.load(project).reviews[0];
    const request = await reviews.relayRefuteRequest(project, started.id, {
      findingIndex: 0,
      expectedRevision: revision,
    });
    assert.equal(requests.length, 1, 'the materializer runs once for the relay refute request');
    assert.equal(requests[0].projectRoot, project);
    assert.equal(requests[0].baseRef, 'HEAD');
    assert.equal(requests[0].patch, PATCH);
    assert.deepEqual(requests[0].frozenFiles, [{ path: 'app.ts', sha256: SHA, size: 12, lineCount: 3 }]);
    assert.equal(request.probeDir, probeDir);
    assert.ok(request.prompt.includes(probeDir), `prompt must name the probe tree: ${request.prompt}`);
    assert.match(request.prompt, /reproduce/i, `prompt must instruct reproducing inside the probe tree: ${request.prompt}`);
    const after = store.load(project).reviews[0];
    assert.equal(after.findings[0].refutedBy, undefined, 'relay refute request stores no refutation');
    assert.equal(after.evidence.length, before.evidence.length, 'relay refute request records no evidence');
  });

  test('relay refute request whose final prompt exceeds the budget disposes the probe tree and stores nothing', async () => {
    const { MAX_PROMPT_BYTES, composeRefutationPrompt } = (await import('../../dist/domain/review-execution.js')) as any;
    let disposeCalls = 0;
    // Calibrate from the real budget constant and the real composer: the
    // draft prompt (no probe section) fits, the final prompt with a long
    // probeDir does not, so the refusal can only happen after materialization.
    // The blocker the harness captures, in the fields the composer reads.
    const finding = {
      lens: 'reliability',
      severity: 'blocker',
      path: 'app.ts',
      line: 2,
      message: 'guarded upstream is not checked',
      attestedBy: 'capturer-x',
    };
    const base = {
      reviewId: 'review-exec-1',
      findingIndex: 0,
      baseRef: 'HEAD',
      diffSha256: SHA,
      patch: PATCH,
      frozenFiles: [{ path: 'app.ts', sha256: SHA, size: 12, lineCount: 3 }],
      finding,
    };
    const draftBytes = Buffer.byteLength(composeRefutationPrompt(base), 'utf8');
    const oneCharBytes = Buffer.byteLength(composeRefutationPrompt({ ...base, probeDir: 'x' }), 'utf8');
    const overhead = oneCharBytes - draftBytes - 1;
    assert.ok(draftBytes <= MAX_PROMPT_BYTES, `draft prompt must fit the budget (${draftBytes} <= ${MAX_PROMPT_BYTES})`);
    const longProbeDir = 'p'.repeat(MAX_PROMPT_BYTES - draftBytes - overhead + 65);
    const { project, store, reviews, started, revision } = await startedReviewWithBlocker({
      materializeProbe: async () => ({
        probeDir: longProbeDir,
        verifiedFiles: 1,
        dispose: async () => {
          disposeCalls += 1;
        },
      }),
    });
    const before = store.load(project).reviews[0];
    await assert.rejects(
      () => reviews.relayRefuteRequest(project, started.id, { findingIndex: 0, expectedRevision: revision }),
      (error: any) => {
        assert.equal(error.code, 'context_budget_exceeded');
        return true;
      },
    );
    assert.equal(disposeCalls, 1, 'a final-budget refusal disposes the materialized probe tree exactly once');
    const after = store.load(project).reviews[0];
    assert.equal(after.findings[0].refutedBy, undefined, 'a budget refusal stores no refutation');
    assert.equal(after.evidence.length, before.evidence.length, 'a budget refusal records no evidence');
  });

  test('relay refute request on a legacy review without a stored manifest materializes from the hash-matched capture', async () => {
    const requests: any[] = [];
    const probeDir = join(tmpdir(), 'gentle-mcp-probe-legacy-fixture', 'tree');
    const { project, store, reviews, started, revision } = await startedReviewWithBlocker({
      materializeProbe: async (request: any) => {
        requests.push(request);
        return { probeDir, verifiedFiles: 1, dispose: async () => undefined };
      },
    });
    // Legacy shape: the stored review predates frozen manifests, so its
    // stored frozenFiles is undefined; the recapture (hash-matched above)
    // is the only manifest source that names the frozen bytes.
    const state = store.load(project);
    state.reviews[0].frozenFiles = undefined;
    store.save(project, state);
    assert.deepEqual(store.load(project).reviews[0].frozenFiles ?? [], [], 'fixture must be legacy-shaped (no stored manifest entries)');
    const request = await reviews.relayRefuteRequest(project, started.id, {
      findingIndex: 0,
      expectedRevision: revision,
    });
    assert.equal(requests.length, 1, 'the materializer runs once for the relay refute request');
    assert.deepEqual(
      requests[0].frozenFiles,
      [{ path: 'app.ts', sha256: SHA, size: 12, lineCount: 3 }],
      'the materializer receives the captured manifest, not the absent stored one',
    );
    assert.equal(request.probeDir, probeDir);
    assert.ok(request.prompt.includes(`app.ts sha256=${SHA}`), `prompt manifest must come from the capture: ${request.prompt}`);
    assert.ok(!request.prompt.includes('(no frozen files)'), 'prompt manifest must be non-empty for a legacy review');
  });

  test('relay refute request with a refusing probe materializer propagates probe_materialization_failed and stores nothing', async () => {
    const { ProbeTreeRefusedError } = (await import('../../dist/domain/probe-tree.js')) as any;
    const { project, store, reviews, started, revision } = await startedReviewWithBlocker({
      materializeProbe: async () => {
        throw new ProbeTreeRefusedError('probe_materialization_failed', 'the frozen candidate could not be materialized');
      },
    });
    const before = store.load(project).reviews[0];
    await assert.rejects(
      () => reviews.relayRefuteRequest(project, started.id, { findingIndex: 0, expectedRevision: revision }),
      (error: any) => {
        assert.equal(error.code, 'probe_materialization_failed');
        assert.match(error.message, /^probe_materialization_failed: /);
        return true;
      },
    );
    const after = store.load(project).reviews[0];
    assert.equal(after.findings[0].refutedBy, undefined, 'a refused materialization stores no refutation');
    assert.equal(after.evidence.length, before.evidence.length, 'a refused materialization records no evidence');
  });

  test('relay refute request on a moved candidate refuses before the probe materializer runs', async () => {
    let materialized = 0;
    const { store, reviews, project, started, revision } = await startedReviewWithBlocker({
      hashes: [SHA, MOVED],
      materializeProbe: async () => {
        materialized += 1;
        return { probeDir: join(tmpdir(), 'gentle-mcp-probe-moved-fixture'), verifiedFiles: 1, dispose: async () => undefined };
      },
    });
    await assert.rejects(
      () => reviews.relayRefuteRequest(project, started.id, { findingIndex: 0, expectedRevision: revision }),
      /candidate_moved/,
    );
    assert.equal(materialized, 0, 'the candidate-moved check precedes materialization');
    assert.equal(store.load(project).reviews[0].evidence.length, revision);
  });

  test('relay refute submit by an independent refuter admits with a citation and seals approved', async () => {
    const { project, store, reviews, started, revision } = await startedReviewWithBlocker();
    await reviews.relayRefuteRequest(project, started.id, { findingIndex: 0, expectedRevision: revision });
    const submitted = await reviews.relayRefuteSubmit(project, started.id, {
      findingIndex: 0,
      expectedRevision: revision,
      by: 'refuter-y',
      reason: 'guarded upstream',
      path: 'app.ts',
      line: 1,
    });
    assert.equal(submitted.findings[0].refutedBy, 'refuter-y');
    assert.equal(submitted.findings[0].refutedReason, 'guarded upstream');
    assert.match(String(submitted.findings[0].refutationDigest), /^[0-9a-f]{64}$/);
    assert.equal(store.load(project).reviews[0].evidence.length, revision + 1);
    const sealed = await reviews.seal(project, started.id, revision + 1);
    assert.equal(sealed.verdict, 'approved', 'a refuted blocker no longer moves the verdict');
  });

  test('relay refute submit by the capturer refuses the independence rule and stores nothing', async () => {
    const { project, store, reviews, started, revision } = await startedReviewWithBlocker();
    await reviews.relayRefuteRequest(project, started.id, { findingIndex: 0, expectedRevision: revision });
    await assert.rejects(
      () =>
        reviews.relayRefuteSubmit(project, started.id, {
          findingIndex: 0,
          expectedRevision: revision,
          by: 'capturer-x',
          reason: 'self refutation',
        }),
      /cannot be refuted by the identity that captured it/,
    );
    const stored = store.load(project).reviews[0];
    assert.equal(stored.findings[0].refutedBy, undefined);
    assert.equal(stored.evidence.length, revision);
  });

  test('relay refute submit after the candidate moved refuses candidate_moved and stores nothing', async () => {
    // Hash sequence: start SHA -> request SHA -> submit MOVED.
    const { project, store, reviews, started, revision } = await startedReviewWithBlocker({ hashes: [SHA, SHA, MOVED] });
    await reviews.relayRefuteRequest(project, started.id, { findingIndex: 0, expectedRevision: revision });
    await assert.rejects(
      () =>
        reviews.relayRefuteSubmit(project, started.id, {
          findingIndex: 0,
          expectedRevision: revision,
          by: 'refuter-y',
          reason: 'guarded upstream',
        }),
      /candidate_moved/,
    );
    const stored = store.load(project).reviews[0];
    assert.equal(stored.findings[0].refutedBy, undefined);
    assert.equal(stored.evidence.length, revision);
  });

  test('relay refute submit with a stale revision refuses and stores nothing', async () => {
    const { project, store, reviews, started, revision } = await startedReviewWithBlocker();
    await reviews.relayRefuteRequest(project, started.id, { findingIndex: 0, expectedRevision: revision });
    await assert.rejects(
      () =>
        reviews.relayRefuteSubmit(project, started.id, {
          findingIndex: 0,
          expectedRevision: 0,
          by: 'refuter-y',
          reason: 'guarded upstream',
        }),
      /revision conflict/,
    );
    assert.equal(store.load(project).reviews[0].findings[0].refutedBy, undefined);
    assert.equal(store.load(project).reviews[0].evidence.length, revision);
  });

  test('a second relay refute submit on the already-refuted finding refuses and stores nothing more', async () => {
    const { project, store, reviews, started, revision } = await startedReviewWithBlocker();
    await reviews.relayRefuteSubmit(project, started.id, {
      findingIndex: 0,
      expectedRevision: revision,
      by: 'refuter-y',
      reason: 'guarded upstream',
    });
    await assert.rejects(
      () =>
        reviews.relayRefuteSubmit(project, started.id, {
          findingIndex: 0,
          expectedRevision: revision + 1,
          by: 'refuter-y',
          reason: 'guarded upstream',
        }),
      /already refuted/,
    );
    assert.equal(store.load(project).reviews[0].evidence.length, revision + 1);
  });

  test('relay refute request on an out-of-range index refuses and stores nothing', async () => {
    const { project, store, reviews, started, revision } = await startedReviewWithBlocker();
    await assert.rejects(
      () => reviews.relayRefuteRequest(project, started.id, { findingIndex: 99, expectedRevision: revision }),
      /finding index out of range: 99/,
    );
    assert.equal(store.load(project).reviews[0].findings[0].refutedBy, undefined);
    assert.equal(store.load(project).reviews[0].evidence.length, revision);
  });

  test('relay refute request on a warning finding refuses and stores nothing', async () => {
    const { project, store, reviews, started, revision } = await startedReviewWithBlocker({ severity: 'warning' });
    await assert.rejects(
      () => reviews.relayRefuteRequest(project, started.id, { findingIndex: 0, expectedRevision: revision }),
      /only blocker findings can be refuted/,
    );
    assert.equal(store.load(project).reviews[0].findings[0].refutedBy, undefined);
    assert.equal(store.load(project).reviews[0].evidence.length, revision);
  });

  // Server-side replay (feature 0053): a claimed reproduction is replayed in
  // a FRESH submit-time probe tree and admitted only on exit+stdout match.
  function replayFixture(result: { exitCode: number | null; stdout: string }) {
    let disposeCalls = 0;
    let materializeCalls = 0;
    const runRequests: any[] = [];
    const submitProbeDir = join(tmpdir(), 'gentle-mcp-probe-submitBBB', 'tree');
    return {
      submitProbeDir,
      get disposeCalls() { return disposeCalls; },
      get materializeCalls() { return materializeCalls; },
      runRequests,
      materializeProbe: async () => {
        materializeCalls += 1;
        return { probeDir: submitProbeDir, verifiedFiles: 1, dispose: async () => { disposeCalls += 1; } };
      },
      runProbeCommand: async (request: any) => {
        runRequests.push(request);
        return { stderr: '', ...result };
      },
    };
  }

  const replayInput = (reproduction: any) => ({
    findingIndex: 0,
    expectedRevision: 0, // replaced by caller
    by: 'refuter-y',
    reason: 'reproduced in probe',
    reproduction,
  });

  test('relay refute replay: a matching claim admits the refutation and disposes the fresh probe', async () => {
    const fx = replayFixture({ exitCode: 3, stdout: 'boom happened\n' });
    const { project, store, reviews, started, revision } = await startedReviewWithBlocker({
      materializeProbe: fx.materializeProbe,
      runProbeCommand: fx.runProbeCommand,
    });
    const submitted = await reviews.relayRefuteSubmit(project, started.id, {
      ...replayInput({ argv: ['node', 'check.mjs'], exitCode: 3, stdout: 'boom happened\n' }),
      expectedRevision: revision,
    });
    assert.equal(submitted.findings[0].refutedBy, 'refuter-y');
    assert.equal(fx.materializeCalls, 1, 'replay materializes exactly one fresh probe');
    assert.equal(fx.disposeCalls, 1, 'the replay probe is disposed');
    assert.equal(fx.runRequests.length, 1);
    assert.equal(fx.runRequests[0].cwd, fx.submitProbeDir, 'replay runs inside the submit-time probe, never a request-time dir');
    assert.deepEqual([...fx.runRequests[0].argv], ['node', 'check.mjs']);
    assert.equal(fx.runRequests[0].timeoutMs, 60_000);
    assert.equal(fx.runRequests[0].maxStdoutBytes, 256 * 1024);
    assert.equal(store.load(project).reviews[0].evidence.length, revision + 1);
  });

  test('relay refute replay: exit mismatch refuses replay_mismatch, stores nothing, disposes the probe', async () => {
    const fx = replayFixture({ exitCode: 0, stdout: 'boom happened\n' });
    const { project, store, reviews, started, revision } = await startedReviewWithBlocker({
      materializeProbe: fx.materializeProbe,
      runProbeCommand: fx.runProbeCommand,
    });
    await assert.rejects(
      () => reviews.relayRefuteSubmit(project, started.id, {
        ...replayInput({ argv: ['node', 'check.mjs'], exitCode: 3, stdout: 'boom happened\n' }),
        expectedRevision: revision,
      }),
      (error: any) => {
        assert.equal(error.code, 'replay_mismatch');
        assert.match(error.message, /claimed exit 3/);
        assert.match(error.message, /actual exit 0/);
        return true;
      },
    );
    assert.equal(fx.disposeCalls, 1);
    const stored = store.load(project).reviews[0];
    assert.equal(stored.findings[0].refutedBy, undefined);
    assert.equal(stored.evidence.length, revision);
  });

  test('relay refute replay: stdout mismatch refuses replay_mismatch and stores nothing', async () => {
    const fx = replayFixture({ exitCode: 3, stdout: 'something else\n' });
    const { project, store, reviews, started, revision } = await startedReviewWithBlocker({
      materializeProbe: fx.materializeProbe,
      runProbeCommand: fx.runProbeCommand,
    });
    await assert.rejects(
      () => reviews.relayRefuteSubmit(project, started.id, {
        ...replayInput({ argv: ['node', 'check.mjs'], exitCode: 3, stdout: 'boom happened\n' }),
        expectedRevision: revision,
      }),
      /replay_mismatch/,
    );
    assert.equal(fx.disposeCalls, 1);
    const stored = store.load(project).reviews[0];
    assert.equal(stored.findings[0].refutedBy, undefined);
    assert.equal(stored.evidence.length, revision);
  });

  test('relay refute replay: path-variant stdout still matches after probe-path normalization', async () => {
    const claimed = 'ran in C:\\Temp\\gentle-mcp-probe-requestAAA\\tree\n';
    const fx = replayFixture({ exitCode: 0, stdout: 'ran in C:\\Temp\\gentle-mcp-probe-submitBBB\\tree\n' });
    const { reviews, project, started, revision } = await startedReviewWithBlocker({
      materializeProbe: fx.materializeProbe,
      runProbeCommand: fx.runProbeCommand,
    });
    const submitted = await reviews.relayRefuteSubmit(project, started.id, {
      ...replayInput({ argv: ['node', 'check.mjs'], exitCode: 0, stdout: claimed }),
      expectedRevision: revision,
    });
    assert.equal(submitted.findings[0].refutedBy, 'refuter-y', 'probe-path variants normalize to a match');
    assert.equal(fx.disposeCalls, 1);
  });

  test('relay refute replay: a malformed claim refuses replay_malformed before the materializer runs', async () => {
    const fx = replayFixture({ exitCode: 0, stdout: '' });
    const { project, store, reviews, started, revision } = await startedReviewWithBlocker({
      materializeProbe: fx.materializeProbe,
      runProbeCommand: fx.runProbeCommand,
    });
    await assert.rejects(
      () => reviews.relayRefuteSubmit(project, started.id, {
        ...replayInput({ argv: [], exitCode: 0, stdout: '' }),
        expectedRevision: revision,
      }),
      (error: any) => {
        assert.equal(error.code, 'replay_malformed');
        assert.match(error.message, /^replay_malformed: /);
        return true;
      },
    );
    assert.equal(fx.materializeCalls, 0, 'a malformed claim never materializes a probe');
    assert.equal(fx.runRequests.length, 0);
    const stored = store.load(project).reviews[0];
    assert.equal(stored.findings[0].refutedBy, undefined);
    assert.equal(stored.evidence.length, revision);
  });

  test('relay refute replay: a runner refusal propagates typed, disposes the probe, and stores nothing', async () => {
    const { ProbeTreeRefusedError } = (await import('../../dist/domain/probe-tree.js')) as any;
    let disposeCalls = 0;
    const { project, store, reviews, started, revision } = await startedReviewWithBlocker({
      materializeProbe: async () => ({
        probeDir: join(tmpdir(), 'gentle-mcp-probe-timeoutfx', 'tree'),
        verifiedFiles: 1,
        dispose: async () => { disposeCalls += 1; },
      }),
      runProbeCommand: async () => {
        throw new ProbeTreeRefusedError('replay_timeout', 'the replay exceeded its timeout');
      },
    });
    await assert.rejects(
      () => reviews.relayRefuteSubmit(project, started.id, {
        ...replayInput({ argv: ['node', 'slow.mjs'], exitCode: 0, stdout: '' }),
        expectedRevision: revision,
      }),
      (error: any) => {
        assert.equal(error.code, 'replay_timeout');
        return true;
      },
    );
    assert.equal(disposeCalls, 1, 'the probe is disposed even when the runner refuses');
    const stored = store.load(project).reviews[0];
    assert.equal(stored.findings[0].refutedBy, undefined);
    assert.equal(stored.evidence.length, revision);
  });

  test('relay refute replay: submit without a reproduction never materializes or runs a probe command', async () => {
    const fx = replayFixture({ exitCode: 0, stdout: '' });
    const { reviews, project, started, revision } = await startedReviewWithBlocker({
      materializeProbe: fx.materializeProbe,
      runProbeCommand: fx.runProbeCommand,
    });
    const submitted = await reviews.relayRefuteSubmit(project, started.id, {
      findingIndex: 0,
      expectedRevision: revision,
      by: 'refuter-y',
      reason: 'guarded upstream',
    });
    assert.equal(submitted.findings[0].refutedBy, 'refuter-y');
    assert.equal(fx.materializeCalls, 0, 'without reproduction, behaviour is exactly as before');
    assert.equal(fx.runRequests.length, 0);
  });
});

describe('probe command runner adapter', () => {
  function scriptIn(dir: string, name: string, body: string): string {
    const path = join(dir, name);
    writeFileSync(path, body);
    return path;
  }

  test('probe runner: a script printing known stdout with exit 3 returns that exit and stdout', async () => {
    const { createProbeCommandRunner } = (await import('../../dist/adapters/probe-runner.js')) as any;
    const dir = mkdtempSync(join(tmpdir(), 'gentle-mcp-probe-runner-'));
    try {
      const script = scriptIn(dir, 'ok.mjs', "process.stdout.write('hello replay\\n'); process.exitCode = 3;\n");
      const result = await createProbeCommandRunner()({ cwd: dir, argv: [process.execPath, script] });
      assert.equal(result.exitCode, 3);
      assert.equal(result.stdout, 'hello replay\n');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('probe runner: a sleeping script over a short timeout refuses replay_timeout', async () => {
    const { createProbeCommandRunner } = (await import('../../dist/adapters/probe-runner.js')) as any;
    const dir = mkdtempSync(join(tmpdir(), 'gentle-mcp-probe-runner-'));
    try {
      const script = scriptIn(dir, 'slow.mjs', 'setTimeout(() => undefined, 10_000);\n');
      await assert.rejects(
        () => createProbeCommandRunner()({ cwd: dir, argv: [process.execPath, script], timeoutMs: 150 }),
        (error: any) => {
          assert.equal(error.code, 'replay_timeout');
          return true;
        },
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('probe runner: a nonexistent executable refuses replay_unavailable', async () => {
    const { createProbeCommandRunner } = (await import('../../dist/adapters/probe-runner.js')) as any;
    const dir = mkdtempSync(join(tmpdir(), 'gentle-mcp-probe-runner-'));
    try {
      await assert.rejects(
        () => createProbeCommandRunner()({ cwd: dir, argv: ['gentle-mcp-definitely-not-a-real-executable-xyz'] }),
        (error: any) => {
          assert.equal(error.code, 'replay_unavailable');
          return true;
        },
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('probe runner: stdout over the cap refuses replay_output_too_large instead of truncating', async () => {
    const { createProbeCommandRunner } = (await import('../../dist/adapters/probe-runner.js')) as any;
    const dir = mkdtempSync(join(tmpdir(), 'gentle-mcp-probe-runner-'));
    try {
      const script = scriptIn(dir, 'loud.mjs', "process.stdout.write('x'.repeat(10_000));\n");
      await assert.rejects(
        () => createProbeCommandRunner()({ cwd: dir, argv: [process.execPath, script], maxStdoutBytes: 100 }),
        (error: any) => {
          assert.equal(error.code, 'replay_output_too_large');
          return true;
        },
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('probe tree materializer adapter', () => {
  function sha256OfFile(path: string): string {
    return createHash('sha256').update(readFileSync(path)).digest('hex');
  }

  async function probeFixture(): Promise<{ project: string; captured: any }> {
    const project = tempProject();
    await git(project, 'init', '-q');
    await git(project, 'config', 'user.email', 'test@gentle-mcp.local');
    await git(project, 'config', 'user.name', 'gentle-mcp test');
    await git(project, 'config', 'commit.gpgsign', 'false');
    writeFileSync(join(project, 'a.ts'), 'export const a = 1;\n');
    writeFileSync(join(project, 'keep.ts'), 'export const keep = 1;\n');
    writeFileSync(join(project, 'b.ts'), 'export const b = 1;\n');
    await git(project, 'add', '.');
    await git(project, 'commit', '-q', '-m', 'initial');
    writeFileSync(join(project, 'a.ts'), 'export const a = 2;\n');
    writeFileSync(join(project, 'new.ts'), 'export const n = 1;\n');
    await git(project, 'rm', '-q', 'b.ts');
    const { captureDiff } = (await import('../../dist/adapters/git-diff.js')) as any;
    const captured = await captureDiff(project, 'HEAD');
    return { project, captured };
  }

  test('probe materializer adapter reproduces modified, untracked and deleted files over the base tree', async () => {
    const { project, captured } = await probeFixture();
    const { createProbeMaterializer } = (await import('../../dist/adapters/probe-tree.js')) as any;
    const materialize = createProbeMaterializer();
    const result = await materialize({
      projectRoot: project,
      baseRef: captured.baseRef,
      patch: captured.patch,
      frozenFiles: captured.frozenFiles,
    });
    try {
      const byPath = new Map(captured.frozenFiles.map((file: any) => [file.path, file]));
      assert.equal(sha256OfFile(join(result.probeDir, 'a.ts')), byPath.get('a.ts').sha256);
      assert.equal(sha256OfFile(join(result.probeDir, 'new.ts')), byPath.get('new.ts').sha256);
      assert.equal(existsSync(join(result.probeDir, 'b.ts')), false, 'deleted frozen file must be absent');
      assert.equal(readFileSync(join(result.probeDir, 'keep.ts'), 'utf8'), 'export const keep = 1;\n');
      assert.equal(result.verifiedFiles, captured.frozenFiles.filter((file: any) => !file.deleted).length);
    } finally {
      rmSync(result.probeDir, { recursive: true, force: true });
      rmSync(join(dirname(result.probeDir)), { recursive: true, force: true });
    }
  });

  test('probe materializer tampered manifest refuses probe_materialization_failed and removes the probe root', async () => {
    const { project, captured } = await probeFixture();
    const tampered = captured.frozenFiles.map((file: any) =>
      file.path === 'new.ts' ? { ...file, sha256: '0'.repeat(64) } : file,
    );
    const probeRoots = () => new Set(readdirSync(tmpdir()).filter((name: string) => name.startsWith('gentle-mcp-probe-')));
    const before = probeRoots();
    const { createProbeMaterializer } = (await import('../../dist/adapters/probe-tree.js')) as any;
    const materialize = createProbeMaterializer();
    await assert.rejects(
      () =>
        materialize({
          projectRoot: project,
          baseRef: captured.baseRef,
          patch: captured.patch,
          frozenFiles: tampered,
        }),
      /probe_materialization_failed/,
    );
    const leaked = [...probeRoots()].filter((name) => !before.has(name));
    assert.deepEqual(leaked, [], 'a refused materialization removes the whole probe root');
  });

  function canCreateSymlink(t: any, project: string): boolean {
    try {
      symlinkSync(join(project, 'target.txt'), join(project, '.symlink-capability'));
      rmSync(join(project, '.symlink-capability'), { force: true });
      return true;
    } catch {
      t.skip(
        'creating a symlink requires elevated privilege on this host (Windows without Developer Mode/admin rights; '
          + 'with core.symlinks=false git checks a committed symlink out as a plain text file, so no materializer '
          + 'input can plant a real link in the probe tree)',
      );
      return false;
    }
  }

  async function initProbeRepo(project: string): Promise<void> {
    await git(project, 'init', '-q');
    await git(project, 'config', 'user.email', 'test@gentle-mcp.local');
    await git(project, 'config', 'user.name', 'gentle-mcp test');
    await git(project, 'config', 'commit.gpgsign', 'false');
    await git(project, 'config', 'core.symlinks', 'true');
  }

  // Commit path -> targetText as a git symlink (mode 120000) without the
  // worktree file itself being a link: the blob content is the target name.
  async function commitSymlink(project: string, path: string, targetText: string): Promise<void> {
    const blobFile = join(project, '.symlink-blob');
    writeFileSync(blobFile, targetText);
    const { stdout } = await execFileAsync('git', ['hash-object', '-w', blobFile], { cwd: project, encoding: 'utf8' });
    rmSync(blobFile, { force: true });
    await git(project, 'update-index', '--add', '--cacheinfo', `120000,${stdout.trim()},${path}`);
  }

  test('probe materializer refuses a manifest entry whose probe path is a symlink, even when its target bytes match', async (t) => {
    const project = tempProject();
    await initProbeRepo(project);
    const targetContent = 'export const t = 1;\n';
    writeFileSync(join(project, 'target.txt'), targetContent);
    if (!canCreateSymlink(t, project)) return;
    await git(project, 'add', 'target.txt');
    await commitSymlink(project, 'link.ts', 'target.txt');
    await git(project, 'commit', '-q', '-m', 'initial');
    const { createProbeMaterializer } = (await import('../../dist/adapters/probe-tree.js')) as any;
    const materialize = createProbeMaterializer();
    const targetSha = createHash('sha256').update(targetContent).digest('hex');
    await assert.rejects(
      () =>
        materialize({
          projectRoot: project,
          baseRef: 'HEAD',
          patch: '',
          // The entry hashes the bytes read *through* the link: a reader
          // that follows the symlink sees a perfect match and keeps it.
          frozenFiles: [{ path: 'link.ts', sha256: targetSha, size: Buffer.byteLength(targetContent), lineCount: 1 }],
        }),
      /probe_symlink_refused/,
    );
  });

  test('probe materializer refuses a manifest entry under a symlinked parent directory in the probe tree', async (t) => {
    const project = tempProject();
    await initProbeRepo(project);
    const content = 'export const f = 1;\n';
    mkdirSync(join(project, 'realdir'));
    writeFileSync(join(project, 'realdir', 'file.ts'), content);
    writeFileSync(join(project, 'target.txt'), '');
    if (!canCreateSymlink(t, project)) return;
    await git(project, 'add', 'realdir/file.ts');
    await commitSymlink(project, 'dirlink', 'realdir');
    await git(project, 'commit', '-q', '-m', 'initial');
    const { createProbeMaterializer } = (await import('../../dist/adapters/probe-tree.js')) as any;
    const materialize = createProbeMaterializer();
    const sha = createHash('sha256').update(content).digest('hex');
    await assert.rejects(
      () =>
        materialize({
          projectRoot: project,
          baseRef: 'HEAD',
          patch: '',
          frozenFiles: [{ path: 'dirlink/file.ts', sha256: sha, size: Buffer.byteLength(content), lineCount: 1 }],
        }),
      /probe_symlink_refused/,
    );
  });

  test('probe materializer with an unborn baseRef verifies overlay-only entries', async () => {
    const project = tempProject();
    await git(project, 'init', '-q');
    await git(project, 'config', 'user.email', 'test@gentle-mcp.local');
    await git(project, 'config', 'user.name', 'gentle-mcp test');
    await git(project, 'config', 'commit.gpgsign', 'false');
    writeFileSync(join(project, 'a.ts'), 'export const a = 1;\n');
    const { captureDiff } = (await import('../../dist/adapters/git-diff.js')) as any;
    const captured = await captureDiff(project, '');
    assert.equal(captured.baseRef, '', 'fixture must capture against the unborn-HEAD label');
    const { createProbeMaterializer } = (await import('../../dist/adapters/probe-tree.js')) as any;
    const result = await createProbeMaterializer()({
      projectRoot: project,
      baseRef: '',
      patch: captured.patch,
      frozenFiles: captured.frozenFiles,
    });
    try {
      const entry = captured.frozenFiles.find((file: any) => file.path === 'a.ts');
      assert.ok(entry, 'unborn capture must manifest the untracked file');
      assert.equal(sha256OfFile(join(result.probeDir, 'a.ts')), entry.sha256);
      assert.equal(result.verifiedFiles, captured.frozenFiles.filter((file: any) => !file.deleted).length);
    } finally {
      await result.dispose?.();
      rmSync(dirname(result.probeDir), { recursive: true, force: true });
    }
  });

  test('probe materializer replays a binary file change byte-for-byte', async () => {
    const project = tempProject();
    await git(project, 'init', '-q');
    await git(project, 'config', 'user.email', 'test@gentle-mcp.local');
    await git(project, 'config', 'user.name', 'gentle-mcp test');
    await git(project, 'config', 'commit.gpgsign', 'false');
    const beforeBytes = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
    const afterBytes = Buffer.concat([Buffer.from(Array.from({ length: 256 }, (_, i) => 255 - i)), Buffer.from([0, 0, 10, 13])]);
    writeFileSync(join(project, 'bin.dat'), beforeBytes);
    await git(project, 'add', '.');
    await git(project, 'commit', '-q', '-m', 'initial');
    writeFileSync(join(project, 'bin.dat'), afterBytes);
    const { captureDiff } = (await import('../../dist/adapters/git-diff.js')) as any;
    const captured = await captureDiff(project, 'HEAD');
    const { createProbeMaterializer } = (await import('../../dist/adapters/probe-tree.js')) as any;
    const result = await createProbeMaterializer()({
      projectRoot: project,
      baseRef: captured.baseRef,
      patch: captured.patch,
      frozenFiles: captured.frozenFiles,
    });
    try {
      const entry = captured.frozenFiles.find((file: any) => file.path === 'bin.dat');
      assert.ok(entry?.binary, 'capture must flag the binary entry');
      assert.deepEqual(readFileSync(join(result.probeDir, 'bin.dat')), afterBytes);
      assert.equal(sha256OfFile(join(result.probeDir, 'bin.dat')), entry.sha256);
    } finally {
      await result.dispose?.();
      rmSync(dirname(result.probeDir), { recursive: true, force: true });
    }
  });

  test('probe materializer refuses a path-escaping manifest entry and writes nothing outside the probe root', async () => {
    const { project, captured } = await probeFixture();
    const evil = { path: '../evil.ts', sha256: '0'.repeat(64), size: 1, lineCount: 1 };
    const probeRoots = () => new Set(readdirSync(tmpdir()).filter((name: string) => name.startsWith('gentle-mcp-probe-')));
    const before = probeRoots();
    const { createProbeMaterializer } = (await import('../../dist/adapters/probe-tree.js')) as any;
    await assert.rejects(
      () =>
        createProbeMaterializer()({
          projectRoot: project,
          baseRef: captured.baseRef,
          patch: captured.patch,
          frozenFiles: [evil, ...captured.frozenFiles],
        }),
      /probe_materialization_failed/,
    );
    assert.equal(existsSync(join(project, 'evil.ts')), false, 'nothing may be written inside the project');
    assert.equal(existsSync(join(dirname(project), 'evil.ts')), false, 'nothing may escape beside the project');
    assert.equal(existsSync(join(tmpdir(), 'evil.ts')), false, 'nothing may escape into the temp root');
    const leaked = [...probeRoots()].filter((name) => !before.has(name));
    assert.deepEqual(leaked, [], 'a refused materialization removes the whole probe root');
  });

  test('probe materializer refuses an entry over the size cap before reading the worktree file', async () => {
    const { project, captured } = await probeFixture();
    const oversized = captured.frozenFiles.map((file: any) =>
      file.path === 'a.ts' ? { ...file, size: 16 * 1024 * 1024 + 1 } : file,
    );
    const { createProbeMaterializer } = (await import('../../dist/adapters/probe-tree.js')) as any;
    await assert.rejects(
      () =>
        createProbeMaterializer()({
          projectRoot: project,
          baseRef: captured.baseRef,
          patch: captured.patch,
          frozenFiles: oversized,
        }),
      /probe_materialization_failed: frozen entry exceeds the 16 MiB probe cap/,
    );
  });

  test('probe materializer returns the probeDir under the pkg prefix for a subdirectory project', async () => {
    const project = tempProject();
    await git(project, 'init', '-q');
    await git(project, 'config', 'user.email', 'test@gentle-mcp.local');
    await git(project, 'config', 'user.name', 'gentle-mcp test');
    await git(project, 'config', 'commit.gpgsign', 'false');
    const pkg = join(project, 'pkg');
    mkdirSync(pkg);
    writeFileSync(join(pkg, 'code.ts'), 'export const c = 1;\n');
    writeFileSync(join(pkg, 'keep.ts'), 'export const keep = 1;\n');
    await git(project, 'add', '.');
    await git(project, 'commit', '-q', '-m', 'initial');
    writeFileSync(join(pkg, 'code.ts'), 'export const c = 2;\n');
    writeFileSync(join(pkg, 'new.ts'), 'export const n = 1;\n');
    const { captureDiff } = (await import('../../dist/adapters/git-diff.js')) as any;
    const captured = await captureDiff(pkg, 'HEAD');
    const { createProbeMaterializer } = (await import('../../dist/adapters/probe-tree.js')) as any;
    const result = await createProbeMaterializer()({
      projectRoot: pkg,
      baseRef: captured.baseRef,
      patch: captured.patch,
      frozenFiles: captured.frozenFiles,
    });
    try {
      assert.equal(result.probeDir.split(/[\\/]/).at(-1), 'pkg', 'probeDir must sit under the pkg prefix');
      const byPath = new Map(captured.frozenFiles.map((file: any) => [file.path, file]));
      assert.equal(sha256OfFile(join(result.probeDir, 'code.ts')), byPath.get('code.ts').sha256);
      assert.equal(sha256OfFile(join(result.probeDir, 'new.ts')), byPath.get('new.ts').sha256);
      assert.equal(readFileSync(join(result.probeDir, 'keep.ts'), 'utf8'), 'export const keep = 1;\n');
    } finally {
      await result.dispose?.();
      rmSync(dirname(dirname(result.probeDir)), { recursive: true, force: true });
    }
  });
});

describe('command review executor adapter', () => {
  const SHA = 'a'.repeat(64);
  const REQUEST = {
    reviewId: 'review-exec-1',
    lens: 'reliability',
    baseRef: 'HEAD',
    diffSha256: SHA,
    patch: 'diff --git a/app.ts b/app.ts\n+const x = 1;\n',
    frozenFiles: [{ path: 'app.ts', sha256: SHA, size: 12, lineCount: 3 }],
  };

  function executorScript(source: string): string {
    const dir = mkdtempSync(join(tmpdir(), 'gentle-mcp-executor-'));
    const file = join(dir, 'executor.mjs');
    writeFileSync(file, source);
    return file;
  }

  test('a command executor reads the composed prompt from stdin and returns its JSON result', async () => {
    const { createCommandExecutor } = (await import('../../dist/adapters/command-executor.js')) as any;
    const file = executorScript(
      [
        "let input = '';",
        "process.stdin.setEncoding('utf8');",
        "process.stdin.on('data', (chunk) => { input += chunk; });",
        "process.stdin.on('end', () => {",
        "  const sawLens = input.includes('reliability');",
        "  const sawPatch = input.includes('+const x = 1;');",
        "  process.stdout.write(JSON.stringify({ findings: [{ lens: 'reliability', severity: 'suggestion', message: `lens:${sawLens} patch:${sawPatch}` }] }));",
        '});',
      ].join('\n'),
    );
    const execute = createCommandExecutor({ command: process.execPath, args: [file] });
    const result = await execute(REQUEST);
    assert.match(result.attestedBy, /^command:/);
    assert.equal(result.findings.length, 1);
    assert.equal(result.findings[0].message, 'lens:true patch:true');
  });

  test('an executor that outlives the timeout is refused as executor_timeout', async () => {
    const { createCommandExecutor } = (await import('../../dist/adapters/command-executor.js')) as any;
    const file = executorScript('setInterval(() => {}, 1000);\n');
    const execute = createCommandExecutor({ command: process.execPath, args: [file], timeoutMs: 150 });
    await assert.rejects(() => execute(REQUEST), /executor_timeout/);
  });

  test('an executor that prints non-JSON is refused as malformed_result', async () => {
    const { createCommandExecutor } = (await import('../../dist/adapters/command-executor.js')) as any;
    const file = executorScript("process.stdout.write('not json');\n");
    const execute = createCommandExecutor({ command: process.execPath, args: [file] });
    await assert.rejects(() => execute(REQUEST), /malformed_result/);
  });

  test('an executor result with the wrong shape is refused as malformed_result', async () => {
    const { createCommandExecutor } = (await import('../../dist/adapters/command-executor.js')) as any;
    const file = executorScript("process.stdout.write(JSON.stringify({ findings: 'none' }));\n");
    const execute = createCommandExecutor({ command: process.execPath, args: [file] });
    await assert.rejects(() => execute(REQUEST), /malformed_result/);
  });

  test('a command that cannot be spawned is refused as executor_unavailable', async () => {
    const { createCommandExecutor } = (await import('../../dist/adapters/command-executor.js')) as any;
    const execute = createCommandExecutor({ command: 'gentle-mcp-no-such-executor-xyz' });
    await assert.rejects(() => execute(REQUEST), /executor_unavailable/);
  });

  test('a prompt over the 4 MiB budget is refused before the command is spawned', async () => {
    const { createCommandExecutor } = (await import('../../dist/adapters/command-executor.js')) as any;
    // The command does not exist: context_budget_exceeded can only win when
    // the budget check runs before the spawn.
    const execute = createCommandExecutor({ command: 'gentle-mcp-no-such-executor-xyz' });
    await assert.rejects(
      () => execute({ ...REQUEST, patch: 'x'.repeat(4 * 1024 * 1024 + 1) }),
      /context_budget_exceeded/,
    );
  });

  test('an unset or blank GENTLE_MCP_LENS_EXECUTOR configures no executor', async () => {
    const { commandExecutorFromEnv } = (await import('../../dist/adapters/command-executor.js')) as any;
    assert.equal(commandExecutorFromEnv({}), undefined);
    assert.equal(commandExecutorFromEnv({ GENTLE_MCP_LENS_EXECUTOR: '' }), undefined);
    assert.equal(commandExecutorFromEnv({ GENTLE_MCP_LENS_EXECUTOR: '   ' }), undefined);
  });

  test('a named GENTLE_MCP_LENS_EXECUTOR resolves to an executor that spawns it', async () => {
    const { commandExecutorFromEnv } = (await import('../../dist/adapters/command-executor.js')) as any;
    // The env form names the executable only and passes no extra arguments,
    // so this pins the resolution (set, padded, blank) without spawning.
    assert.equal(typeof commandExecutorFromEnv({ GENTLE_MCP_LENS_EXECUTOR: process.execPath }), 'function');
    assert.equal(typeof commandExecutorFromEnv({ GENTLE_MCP_LENS_EXECUTOR: `  ${process.execPath}  ` }), 'function');
  });

  test('a command-line GENTLE_MCP_LENS_EXECUTOR runs the named script and returns its findings', async () => {
    const { commandExecutorFromEnv } = (await import('../../dist/adapters/command-executor.js')) as any;
    const file = executorScript(
      [
        "let input = '';",
        "process.stdin.setEncoding('utf8');",
        "process.stdin.on('data', (chunk) => { input += chunk; });",
        "process.stdin.on('end', () => {",
        "  const sawLens = input.includes('reliability');",
        "  const sawPatch = input.includes('+const x = 1;');",
        "  process.stdout.write(JSON.stringify({ findings: [{ lens: 'reliability', severity: 'warning', message: `lens:${sawLens} patch:${sawPatch}` }] }));",
        '});',
      ].join('\n'),
    );
    // Both tokens are quoted: process.execPath itself may contain spaces
    // (C:\Program Files\nodejs\node.exe on Windows), and the env value is a
    // command line whose first token is the command and the rest are args.
    const execute = commandExecutorFromEnv({ GENTLE_MCP_LENS_EXECUTOR: `"${process.execPath}" "${file}"` });
    assert.equal(typeof execute, 'function');
    const result = await execute(REQUEST);
    assert.match(result.attestedBy, /^command:/);
    assert.equal(result.findings.length, 1);
    assert.equal(result.findings[0].lens, 'reliability');
    assert.equal(result.findings[0].severity, 'warning');
    assert.equal(result.findings[0].message, 'lens:true patch:true');
  });

  test('a quoted script path containing a space in GENTLE_MCP_LENS_EXECUTOR still resolves and runs', async () => {
    const { commandExecutorFromEnv } = (await import('../../dist/adapters/command-executor.js')) as any;
    const spacedDir = join(mkdtempSync(join(tmpdir(), 'gentle-mcp-executor-')), 'executor dir');
    mkdirSync(spacedDir, { recursive: true });
    const file = join(spacedDir, 'executor.mjs');
    writeFileSync(
      file,
      "process.stdout.write(JSON.stringify({ findings: [{ lens: 'reliability', severity: 'suggestion', message: 'spaced script ran' }] }));\n",
    );
    const execute = commandExecutorFromEnv({ GENTLE_MCP_LENS_EXECUTOR: `"${process.execPath}" "${file}"` });
    assert.equal(typeof execute, 'function');
    const result = await execute(REQUEST);
    assert.equal(result.findings[0].message, 'spaced script ran');
  });

  test('a bare existing executable path in GENTLE_MCP_LENS_EXECUTOR still resolves as one command', async () => {
    const { commandExecutorFromEnv } = (await import('../../dist/adapters/command-executor.js')) as any;
    // Back-compat: a value that exists wholesale as a path is the command
    // with no arguments, even when the path contains spaces. Resolution
    // only: spawning node with no args would read stdin as JS.
    assert.equal(typeof commandExecutorFromEnv({ GENTLE_MCP_LENS_EXECUTOR: process.execPath }), 'function');
    // One pair of surrounding quotes around such a wholesale path is
    // stripped before the exists check, so the quoted form resolves too.
    assert.equal(typeof commandExecutorFromEnv({ GENTLE_MCP_LENS_EXECUTOR: `"${process.execPath}"` }), 'function');
  });

  test('a quotes-only GENTLE_MCP_LENS_EXECUTOR configures no executor', async () => {
    const { commandExecutorFromEnv } = (await import('../../dist/adapters/command-executor.js')) as any;
    assert.equal(commandExecutorFromEnv({ GENTLE_MCP_LENS_EXECUTOR: '""' }), undefined);
    assert.equal(commandExecutorFromEnv({ GENTLE_MCP_LENS_EXECUTOR: '"   "' }), undefined);
    assert.equal(commandExecutorFromEnv({ GENTLE_MCP_LENS_EXECUTOR: '  ""  ' }), undefined);
  });
});

describe('provider review executor adapter', () => {
  // Fake provider binaries are node scripts in temp dirs. The provider
  // executor spawns `bin` shell-less, so the fake is named as a command line
  // (node + script), the same token form the command-executor env accepts:
  // the runtime's own argv follows the script (claude `-p --output-format
  // json`, codex `exec ... -o <file>`, pi `-p --mode text @prompt.txt`).
  const SHA = 'a'.repeat(64);
  const REQUEST = {
    reviewId: 'review-exec-1',
    lens: 'reliability',
    baseRef: 'HEAD',
    diffSha256: SHA,
    patch: 'diff --git a/app.ts b/app.ts\n+const x = 1;\n',
    frozenFiles: [{ path: 'app.ts', sha256: SHA, size: 12, lineCount: 3 }],
  };

  function providerScript(source: string): string {
    const dir = mkdtempSync(join(tmpdir(), 'gentle-mcp-provider-'));
    const file = join(dir, 'fake-provider.mjs');
    writeFileSync(file, source);
    return file;
  }

  function fakeBin(file: string): string {
    return `"${process.execPath}" "${file}"`;
  }

  function claudeFakeSource(resultText: string): string {
    return [
      "let input = '';",
      "process.stdin.setEncoding('utf8');",
      "process.stdin.on('data', (chunk) => { input += chunk; });",
      "process.stdin.on('end', () => {",
      `  const result = ${JSON.stringify(resultText)};`,
      "  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', result }) + '\\n');",
      '});',
      '',
    ].join('\n');
  }

  // Fake codex: reads the prompt from stdin, resolves the `-o` path from its
  // own argv, records argv/cwd to a marker file, emits stdout noise, and
  // writes the configured text to the `-o` file ONLY when the stdin prompt
  // carries the lens-instruction marker and the patch — proving stdin
  // delivery (a prompt passed any other way yields no findings JSON).
  function codexFake(textToWrite: string): { file: string; marker: string } {
    const dir = mkdtempSync(join(tmpdir(), 'gentle-mcp-codex-'));
    const file = join(dir, 'fake-codex.mjs');
    const marker = join(dir, 'codex-marker.json');
    writeFileSync(
      file,
      [
        "import { writeFileSync } from 'node:fs';",
        "let input = '';",
        "process.stdin.setEncoding('utf8');",
        "process.stdin.on('data', (chunk) => { input += chunk; });",
        "process.stdin.on('end', () => {",
        "  const outIdx = process.argv.indexOf('-o');",
        "  const outPath = outIdx >= 0 ? process.argv[outIdx + 1] : null;",
        `  writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), outPath }));`,
        "  process.stdout.write('codex stdout noise\\n');",
        "  const sawPrompt = input.includes('You are executing one review lens: reliability.') && input.includes('+const x = 1;');",
        '  if (!outPath) { process.exit(4); }',
        `  writeFileSync(outPath, sawPrompt ? ${JSON.stringify(textToWrite)} : 'prose without findings');`,
        '});',
        '',
      ].join('\n'),
    );
    return { file, marker };
  }

  // Fake pi: resolves the `@<file>` prompt token from its own argv, reads
  // that file relative to its cwd, records argv/cwd/cwd entries to a marker
  // file, and prints the configured text to stdout ONLY when the @file
  // prompt carries the lens-instruction marker and the patch — proving
  // @file delivery (pi --help verifies `@files...` inclusion and `-p`
  // print mode, but never claims stdin delivery, and a positional prompt
  // arg would break at the 4 MiB budget on Windows argv limits).
  function piFake(textToWrite: string): { file: string; marker: string } {
    const dir = mkdtempSync(join(tmpdir(), 'gentle-mcp-pi-'));
    const file = join(dir, 'fake-pi.mjs');
    const marker = join(dir, 'pi-marker.json');
    writeFileSync(
      file,
      [
        "import { readFileSync, readdirSync, writeFileSync } from 'node:fs';",
        "import { join } from 'node:path';",
        "  const fileArg = process.argv.slice(2).find((arg) => arg.startsWith('@'));",
        "  const promptPath = fileArg !== undefined ? join(process.cwd(), fileArg.slice(1)) : null;",
        "  const prompt = promptPath !== null ? readFileSync(promptPath, 'utf8') : '';",
        `  writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), entries: readdirSync(process.cwd()) }));`,
        "  const sawPrompt = prompt.includes('You are executing one review lens: reliability.') && prompt.includes('+const x = 1;');",
        `  process.stdout.write(sawPrompt ? ${JSON.stringify(textToWrite)} : 'prose without findings');`,
        '',
      ].join('\n'),
    );
    return { file, marker };
  }

  // Fake opencode: resolves the `-f <file>` prompt token from its own argv,
  // reads that file relative to its cwd (opencode `run` takes the message as
  // an argv argument and `-f` attaches a file, so the composed prompt cannot
  // travel as the message), records argv/cwd/entries/prompt/opencode.json to a
  // marker file, and prints the configured text to stdout ONLY when the
  // prompt carries the lens-instruction marker and the patch.
  function opencodeFake(textToWrite: string): { file: string; marker: string } {
    const dir = mkdtempSync(join(tmpdir(), 'gentle-mcp-opencode-'));
    const file = join(dir, 'fake-opencode.mjs');
    const marker = join(dir, 'opencode-marker.json');
    writeFileSync(
      file,
      [
        "import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';",
        "import { join } from 'node:path';",
        '  const argv = process.argv.slice(2);',
        "  const fileIdx = argv.indexOf('-f');",
        "  const promptPath = fileIdx >= 0 ? join(process.cwd(), argv[fileIdx + 1]) : null;",
        "  const prompt = promptPath !== null && existsSync(promptPath) ? readFileSync(promptPath, 'utf8') : '';",
        "  const configPath = join(process.cwd(), 'opencode.json');",
        "  const config = existsSync(configPath) ? JSON.parse(readFileSync(configPath, 'utf8')) : null;",
        `  writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ argv, cwd: process.cwd(), entries: readdirSync(process.cwd()), prompt, config }));`,
        "  const sawPrompt = prompt.includes('You are executing one review lens: reliability.') && prompt.includes('+const x = 1;');",
        `  process.stdout.write(sawPrompt ? ${JSON.stringify(textToWrite)} : 'prose without findings');`,
        '',
      ].join('\n'),
    );
    return { file, marker };
  }

  test('a claude provider fake emitting an --output-format json envelope admits its findings', async () => {
    const { createProviderExecutor } = (await import('../../dist/adapters/provider-executor.js')) as any;
    const findings = [{ lens: 'reliability', severity: 'warning', message: 'fake claude finding' }];
    const file = providerScript(
      [
        "let input = '';",
        "process.stdin.setEncoding('utf8');",
        "process.stdin.on('data', (chunk) => { input += chunk; });",
        "process.stdin.on('end', () => {",
        `  const sawPrompt = input.includes('reliability') && input.includes('+const x = 1;');`,
        `  const result = JSON.stringify({ findings: [{ lens: 'reliability', severity: 'warning', message: 'fake claude finding prompt:' + sawPrompt }] });`,
        "  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', result }) + '\\n');",
        '});',
        '',
      ].join('\n'),
    );
    const execute = createProviderExecutor({ runtime: 'claude', bin: fakeBin(file) });
    const result = await execute(REQUEST);
    assert.equal(result.attestedBy, 'provider:claude');
    assert.deepEqual(result.findings, [{ ...findings[0], message: 'fake claude finding prompt:true' }]);
  });

  test('a claude provider executor with a model option attests provider:claude:<model> and passes --model', async () => {
    const { createProviderExecutor } = (await import('../../dist/adapters/provider-executor.js')) as any;
    const file = providerScript(
      [
        "let input = '';",
        "process.stdin.setEncoding('utf8');",
        "process.stdin.on('data', (chunk) => { input += chunk; });",
        "process.stdin.on('end', () => {",
        "  const modelArg = process.argv.includes('--model') ? process.argv[process.argv.indexOf('--model') + 1] : '(none)';",
        "  const result = JSON.stringify({ findings: [{ lens: 'reliability', severity: 'suggestion', message: 'model:' + modelArg }] });",
        "  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', result }) + '\\n');",
        '});',
        '',
      ].join('\n'),
    );
    const execute = createProviderExecutor({ runtime: 'claude', bin: fakeBin(file), model: 'fake-model-1' });
    const result = await execute(REQUEST);
    assert.equal(result.attestedBy, 'provider:claude:fake-model-1');
    assert.equal(result.findings[0].message, 'model:fake-model-1');
  });

  test('a codex provider fake reading stdin and writing the -o file admits its findings with attestedBy provider:codex', async () => {
    const { createProviderExecutor } = (await import('../../dist/adapters/provider-executor.js')) as any;
    const { file, marker } = codexFake(
      JSON.stringify({ findings: [{ lens: 'reliability', severity: 'warning', message: 'fake codex finding' }] }),
    );
    const execute = createProviderExecutor({ runtime: 'codex', bin: fakeBin(file) });
    const result = await execute(REQUEST);
    assert.equal(result.attestedBy, 'provider:codex');
    assert.deepEqual(result.findings, [{ lens: 'reliability', severity: 'warning', message: 'fake codex finding' }]);
    const recorded = JSON.parse(readFileSync(marker, 'utf8')) as { argv: string[]; cwd: string; outPath: string };
    assert.equal(recorded.argv[0], 'exec');
    const sandboxIdx = recorded.argv.indexOf('--sandbox');
    assert.ok(sandboxIdx >= 0 && recorded.argv[sandboxIdx + 1] === 'read-only', `argv: ${recorded.argv.join(' ')}`);
    assert.ok(recorded.argv.includes('--ephemeral'), `argv: ${recorded.argv.join(' ')}`);
    assert.ok(recorded.argv.includes('--skip-git-repo-check'), `argv: ${recorded.argv.join(' ')}`);
    assert.ok(recorded.argv.includes('-o'), `argv: ${recorded.argv.join(' ')}`);
    assert.ok(!recorded.argv.some((arg) => arg.includes('You are executing one review lens')), 'the prompt must travel on stdin, never argv');
    assert.ok(!recorded.argv.some((arg) => arg.startsWith('--dangerously')), `argv: ${recorded.argv.join(' ')}`);
    assert.equal(dirname(recorded.outPath), recorded.cwd, 'the -o last-message file must live inside the per-execution temp cwd');
    assert.equal(existsSync(recorded.cwd), false, 'the per-execution temp cwd must be removed after success');
  });

  test('a codex provider executor with a model option attests provider:codex:<model> and passes --model', async () => {
    const { createProviderExecutor } = (await import('../../dist/adapters/provider-executor.js')) as any;
    const { file, marker } = codexFake(
      JSON.stringify({ findings: [{ lens: 'reliability', severity: 'suggestion', message: 'fake codex model finding' }] }),
    );
    const execute = createProviderExecutor({ runtime: 'codex', bin: fakeBin(file), model: 'fake-codex-model-1' });
    const result = await execute(REQUEST);
    assert.equal(result.attestedBy, 'provider:codex:fake-codex-model-1');
    const recorded = JSON.parse(readFileSync(marker, 'utf8')) as { argv: string[] };
    const modelIdx = recorded.argv.indexOf('--model');
    assert.ok(modelIdx >= 0 && recorded.argv[modelIdx + 1] === 'fake-codex-model-1', `argv: ${recorded.argv.join(' ')}`);
  });

  test('a codex provider fake exiting non-zero is refused as executor_unavailable', async () => {
    const { createProviderExecutor } = (await import('../../dist/adapters/provider-executor.js')) as any;
    const file = providerScript("process.stderr.write('fake codex boom');\nprocess.exit(3);\n");
    const execute = createProviderExecutor({ runtime: 'codex', bin: fakeBin(file) });
    await assert.rejects(() => execute(REQUEST), /executor_unavailable/);
  });

  test('a codex provider fake writing prose without findings JSON to the -o file is refused as malformed_result', async () => {
    const { createProviderExecutor } = (await import('../../dist/adapters/provider-executor.js')) as any;
    const { file } = codexFake('I reviewed it in prose and found nothing to encode.');
    const execute = createProviderExecutor({ runtime: 'codex', bin: fakeBin(file) });
    await assert.rejects(() => execute(REQUEST), /malformed_result/);
  });

  test('a codex provider fake that never writes the -o file but exits 0 is refused as malformed_result', async () => {
    const { createProviderExecutor } = (await import('../../dist/adapters/provider-executor.js')) as any;
    const file = providerScript(
      [
        "let input = '';",
        "process.stdin.setEncoding('utf8');",
        "process.stdin.on('data', (chunk) => { input += chunk; });",
        "process.stdin.on('end', () => { process.stdout.write('noise with no -o write\\n'); });",
        '',
      ].join('\n'),
    );
    const execute = createProviderExecutor({ runtime: 'codex', bin: fakeBin(file) });
    await assert.rejects(() => execute(REQUEST), /malformed_result/);
  });

  test('a sleeping codex provider fake is refused as executor_timeout and its temp cwd is removed after the refusal', async () => {
    const { createProviderExecutor } = (await import('../../dist/adapters/provider-executor.js')) as any;
    const dir = mkdtempSync(join(tmpdir(), 'gentle-mcp-codex-sleep-'));
    const file = join(dir, 'fake-codex-sleep.mjs');
    const marker = join(dir, 'cwd-marker.json');
    writeFileSync(
      file,
      [
        "import { writeFileSync } from 'node:fs';",
        `writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ cwd: process.cwd() }));`,
        'setInterval(() => {}, 1000);',
        '',
      ].join('\n'),
    );
    const execute = createProviderExecutor({ runtime: 'codex', bin: fakeBin(file), timeoutMs: 2000 });
    await assert.rejects(() => execute(REQUEST), /executor_timeout/);
    const recorded = JSON.parse(readFileSync(marker, 'utf8')) as { cwd: string };
    assert.equal(existsSync(recorded.cwd), false, 'the per-execution temp cwd must be removed after a timeout refusal');
  });

  test('an over-budget prompt is refused as context_budget_exceeded before the codex binary is spawned', async () => {
    const { createProviderExecutor } = (await import('../../dist/adapters/provider-executor.js')) as any;
    const dir = mkdtempSync(join(tmpdir(), 'gentle-mcp-codex-'));
    const marker = join(dir, 'spawned.marker');
    const file = join(dir, 'fake-codex.mjs');
    writeFileSync(
      file,
      `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(marker)}, 'spawned');\nsetInterval(() => {}, 1000);\n`,
    );
    const execute = createProviderExecutor({ runtime: 'codex', bin: fakeBin(file) });
    await assert.rejects(
      () => execute({ ...REQUEST, patch: 'x'.repeat(4 * 1024 * 1024 + 1) }),
      /context_budget_exceeded/,
    );
    assert.equal(existsSync(marker), false, 'the fake codex binary must never be spawned over budget');
  });

  test('a pi provider fake reading the @file prompt admits its stdout findings with attestedBy provider:pi', async () => {
    const { createProviderExecutor } = (await import('../../dist/adapters/provider-executor.js')) as any;
    const { file, marker } = piFake(
      JSON.stringify({ findings: [{ lens: 'reliability', severity: 'warning', message: 'fake pi finding' }] }),
    );
    const execute = createProviderExecutor({ runtime: 'pi', bin: fakeBin(file) });
    const result = await execute(REQUEST);
    assert.equal(result.attestedBy, 'provider:pi');
    assert.deepEqual(result.findings, [{ lens: 'reliability', severity: 'warning', message: 'fake pi finding' }]);
    const recorded = JSON.parse(readFileSync(marker, 'utf8')) as { argv: string[]; cwd: string; entries: string[] };
    assert.ok(recorded.argv.includes('-p'), `argv: ${recorded.argv.join(' ')}`);
    const modeIdx = recorded.argv.indexOf('--mode');
    assert.ok(modeIdx >= 0 && recorded.argv[modeIdx + 1] === 'text', `argv: ${recorded.argv.join(' ')}`);
    for (const flag of ['--no-tools', '--no-mcp', '--no-session', '--no-context-files', '--no-extensions']) {
      assert.ok(recorded.argv.includes(flag), `argv must include ${flag}: ${recorded.argv.join(' ')}`);
    }
    assert.ok(recorded.argv.includes('@prompt.txt'), `argv: ${recorded.argv.join(' ')}`);
    assert.ok(!recorded.argv.some((arg) => arg.includes('You are executing one review lens')), 'the prompt must travel by @file, never as a prompt positional');
    assert.deepEqual(recorded.entries, ['prompt.txt'], 'the spawn cwd must contain only the prompt file');
    assert.equal(existsSync(recorded.cwd), false, 'the per-execution temp cwd must be removed after success');
  });

  test('a pi provider executor with a model option attests provider:pi:<model> and passes --model', async () => {
    const { createProviderExecutor } = (await import('../../dist/adapters/provider-executor.js')) as any;
    const { file, marker } = piFake(
      JSON.stringify({ findings: [{ lens: 'reliability', severity: 'suggestion', message: 'fake pi model finding' }] }),
    );
    const execute = createProviderExecutor({ runtime: 'pi', bin: fakeBin(file), model: 'fake-pi-model-1' });
    const result = await execute(REQUEST);
    assert.equal(result.attestedBy, 'provider:pi:fake-pi-model-1');
    const recorded = JSON.parse(readFileSync(marker, 'utf8')) as { argv: string[] };
    const modelIdx = recorded.argv.indexOf('--model');
    assert.ok(modelIdx >= 0 && recorded.argv[modelIdx + 1] === 'fake-pi-model-1', `argv: ${recorded.argv.join(' ')}`);
  });

  test('a pi provider fake exiting non-zero is refused as executor_unavailable', async () => {
    const { createProviderExecutor } = (await import('../../dist/adapters/provider-executor.js')) as any;
    const file = providerScript("process.stderr.write('fake pi boom');\nprocess.exit(3);\n");
    const execute = createProviderExecutor({ runtime: 'pi', bin: fakeBin(file) });
    await assert.rejects(() => execute(REQUEST), /executor_unavailable/);
  });

  test('a pi provider fake printing prose without findings JSON is refused as malformed_result', async () => {
    const { createProviderExecutor } = (await import('../../dist/adapters/provider-executor.js')) as any;
    const { file } = piFake('I reviewed it in prose and found nothing to encode.');
    const execute = createProviderExecutor({ runtime: 'pi', bin: fakeBin(file) });
    await assert.rejects(() => execute(REQUEST), /malformed_result/);
  });

  test('a sleeping pi provider fake is refused as executor_timeout and its temp cwd is removed after the refusal', async () => {
    const { createProviderExecutor } = (await import('../../dist/adapters/provider-executor.js')) as any;
    const dir = mkdtempSync(join(tmpdir(), 'gentle-mcp-pi-sleep-'));
    const file = join(dir, 'fake-pi-sleep.mjs');
    const marker = join(dir, 'cwd-marker.json');
    writeFileSync(
      file,
      [
        "import { writeFileSync } from 'node:fs';",
        `writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ cwd: process.cwd() }));`,
        'setInterval(() => {}, 1000);',
        '',
      ].join('\n'),
    );
    const execute = createProviderExecutor({ runtime: 'pi', bin: fakeBin(file), timeoutMs: 2000 });
    await assert.rejects(() => execute(REQUEST), /executor_timeout/);
    const recorded = JSON.parse(readFileSync(marker, 'utf8')) as { cwd: string };
    assert.equal(existsSync(recorded.cwd), false, 'the per-execution temp cwd must be removed after a timeout refusal');
  });

  test('an opencode provider fake reading the -f prompt file admits its stdout findings with attestedBy provider:opencode', async () => {
    const { createProviderExecutor } = (await import('../../dist/adapters/provider-executor.js')) as any;
    const { composeLensPrompt } = (await import('../../dist/domain/review-execution.js')) as any;
    const { file, marker } = opencodeFake(
      JSON.stringify({ findings: [{ lens: 'reliability', severity: 'warning', message: 'fake opencode finding' }] }),
    );
    const execute = createProviderExecutor({ runtime: 'opencode', bin: fakeBin(file) });
    const result = await execute(REQUEST);
    assert.equal(result.attestedBy, 'provider:opencode');
    assert.deepEqual(result.findings, [{ lens: 'reliability', severity: 'warning', message: 'fake opencode finding' }]);
    const recorded = JSON.parse(readFileSync(marker, 'utf8')) as {
      argv: string[];
      cwd: string;
      entries: string[];
      prompt: string;
      config: any;
    };
    assert.equal(
      recorded.argv[0],
      'run',
      `the run subcommand must lead the argv: without it the CLI rejects every flag; argv: ${recorded.argv.join(' ')}`,
    );
    const agentIdx = recorded.argv.indexOf('--agent');
    assert.ok(agentIdx >= 0 && recorded.argv[agentIdx + 1] === 'gentle-reviewer', `argv: ${recorded.argv.join(' ')}`);
    const fileIdx = recorded.argv.indexOf('-f');
    assert.ok(fileIdx >= 0 && recorded.argv[fileIdx + 1] === 'prompt.txt', `argv: ${recorded.argv.join(' ')}`);
    assert.equal(
      recorded.argv[recorded.argv.length - 1],
      'Read the attached prompt file and answer exactly as it asks: one JSON object, nothing else.',
      'the argv message must be the fixed short instruction, never the composed prompt',
    );
    assert.ok(
      !recorded.argv.some((arg) => arg.includes('You are executing one review lens')),
      'the composed prompt must travel by -f file, never as an argv message',
    );
    assert.equal(recorded.prompt, composeLensPrompt(REQUEST), 'prompt.txt must carry the exact composed prompt');
    assert.deepEqual(recorded.entries.sort(), ['opencode.json', 'prompt.txt'], 'the spawn cwd must hold only the prompt file and the agent config');
    assert.deepEqual(recorded.config, {
      $schema: 'https://opencode.ai/config.json',
      agents: {
        'gentle-reviewer': {
          description: 'Read-only reviewer',
          mode: 'primary',
          permissions: [
            { action: '*', resource: '*', effect: 'deny' },
            { action: 'read', resource: '*', effect: 'allow' },
            { action: 'glob', resource: '*', effect: 'allow' },
            { action: 'grep', resource: '*', effect: 'allow' },
          ],
        },
      },
    });
    assert.equal(existsSync(recorded.cwd), false, 'the per-execution temp cwd must be removed after success');
  });

  test('an opencode provider executor with a model option attests provider:opencode:<model> and passes --model', async () => {
    const { createProviderExecutor } = (await import('../../dist/adapters/provider-executor.js')) as any;
    const { file, marker } = opencodeFake(
      JSON.stringify({ findings: [{ lens: 'reliability', severity: 'suggestion', message: 'fake opencode model finding' }] }),
    );
    const execute = createProviderExecutor({ runtime: 'opencode', bin: fakeBin(file), model: 'fake-opencode-model-1' });
    const result = await execute(REQUEST);
    assert.equal(result.attestedBy, 'provider:opencode:fake-opencode-model-1');
    const recorded = JSON.parse(readFileSync(marker, 'utf8')) as { argv: string[] };
    const modelIdx = recorded.argv.indexOf('--model');
    assert.ok(modelIdx >= 0 && recorded.argv[modelIdx + 1] === 'fake-opencode-model-1', `argv: ${recorded.argv.join(' ')}`);
  });

  test('an opencode provider fake exiting non-zero is refused as executor_unavailable even with its prompt and config present', async () => {
    const { createProviderExecutor } = (await import('../../dist/adapters/provider-executor.js')) as any;
    // Exit 7 only if the temp files are missing; exit 3 otherwise. The refusal
    // must be the non-zero exit (code 3), not a malformed-result read.
    const file = providerScript(
      [
        "import { existsSync } from 'node:fs';",
        "if (!existsSync('prompt.txt') || !existsSync('opencode.json')) process.exit(7);",
        "process.stderr.write('fake opencode boom');",
        'process.exit(3);',
        '',
      ].join('\n'),
    );
    const execute = createProviderExecutor({ runtime: 'opencode', bin: fakeBin(file) });
    await assert.rejects(() => execute(REQUEST), /executor_unavailable: opencode provider exited with code 3/);
  });

  test('a sleeping opencode provider fake is refused as executor_timeout and its temp cwd is removed after the refusal', async () => {
    const { createProviderExecutor } = (await import('../../dist/adapters/provider-executor.js')) as any;
    const dir = mkdtempSync(join(tmpdir(), 'gentle-mcp-opencode-sleep-'));
    const file = join(dir, 'fake-opencode-sleep.mjs');
    const marker = join(dir, 'cwd-marker.json');
    writeFileSync(
      file,
      [
        "import { writeFileSync } from 'node:fs';",
        `writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ cwd: process.cwd() }));`,
        'setInterval(() => {}, 1000);',
        '',
      ].join('\n'),
    );
    const execute = createProviderExecutor({ runtime: 'opencode', bin: fakeBin(file), timeoutMs: 2000 });
    await assert.rejects(() => execute(REQUEST), /executor_timeout/);
    const recorded = JSON.parse(readFileSync(marker, 'utf8')) as { cwd: string };
    assert.equal(existsSync(recorded.cwd), false, 'the per-execution temp cwd must be removed after a timeout refusal');
  });

  test('an opencode provider fake printing more than the stdout cap is refused as malformed_result', async () => {
    const { createProviderExecutor } = (await import('../../dist/adapters/provider-executor.js')) as any;
    const file = providerScript(`process.stdout.write('x'.repeat(${8 * 1024 * 1024 + 1}));\n`);
    const execute = createProviderExecutor({ runtime: 'opencode', bin: fakeBin(file) });
    await assert.rejects(() => execute(REQUEST), /malformed_result.*8388608 bytes on stdout/);
  });

  test('an over-budget prompt is refused as context_budget_exceeded before the opencode binary is spawned', async () => {
    const { createProviderExecutor } = (await import('../../dist/adapters/provider-executor.js')) as any;
    const dir = mkdtempSync(join(tmpdir(), 'gentle-mcp-opencode-'));
    const marker = join(dir, 'spawned.marker');
    const file = join(dir, 'fake-opencode.mjs');
    writeFileSync(
      file,
      `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(marker)}, 'spawned');\nsetInterval(() => {}, 1000);\n`,
    );
    const execute = createProviderExecutor({ runtime: 'opencode', bin: fakeBin(file) });
    await assert.rejects(
      () => execute({ ...REQUEST, patch: 'x'.repeat(4 * 1024 * 1024 + 1) }),
      /context_budget_exceeded/,
    );
    assert.equal(existsSync(marker), false, 'the fake opencode binary must never be spawned over budget');
  });

  test('a codex provider fake writing an oversized -o file is refused as malformed_result naming the size', async () => {
    const { createProviderExecutor } = (await import('../../dist/adapters/provider-executor.js')) as any;
    const oversized = 'x'.repeat(8 * 1024 * 1024 + 1);
    const { file } = codexFake(oversized);
    const execute = createProviderExecutor({ runtime: 'codex', bin: fakeBin(file) });
    await assert.rejects(() => execute(REQUEST), new RegExp(`malformed_result.*${8 * 1024 * 1024 + 1}`));
  });

  test('provider env resolution: opencode resolves case-insensitively with whitespace tolerated', async () => {
    const { providerExecutorFromEnv } = (await import('../../dist/adapters/provider-executor.js')) as any;
    assert.equal(typeof providerExecutorFromEnv({ GENTLE_MCP_LENS_PROVIDER: 'opencode' }), 'function');
    assert.equal(typeof providerExecutorFromEnv({ GENTLE_MCP_LENS_PROVIDER: '  OpenCode  ' }), 'function');
  });

  test('a provider binary exiting non-zero is refused as executor_unavailable', async () => {
    const { createProviderExecutor } = (await import('../../dist/adapters/provider-executor.js')) as any;
    const file = providerScript("process.stderr.write('fake provider boom');\nprocess.exit(3);\n");
    const execute = createProviderExecutor({ runtime: 'claude', bin: fakeBin(file) });
    await assert.rejects(() => execute(REQUEST), /executor_unavailable/);
  });

  test('provider stdout without any findings JSON is refused as malformed_result', async () => {
    const { createProviderExecutor } = (await import('../../dist/adapters/provider-executor.js')) as any;
    const file = providerScript(claudeFakeSource('I reviewed it in prose and found nothing to encode.'));
    const execute = createProviderExecutor({ runtime: 'claude', bin: fakeBin(file) });
    await assert.rejects(() => execute(REQUEST), /malformed_result/);
  });

  test('a provider binary that outlives the timeout is refused as executor_timeout', async () => {
    const { createProviderExecutor } = (await import('../../dist/adapters/provider-executor.js')) as any;
    const file = providerScript('setInterval(() => {}, 1000);\n');
    const execute = createProviderExecutor({ runtime: 'claude', bin: fakeBin(file), timeoutMs: 150 });
    await assert.rejects(() => execute(REQUEST), /executor_timeout/);
  });

  test('a provider that ignores SIGTERM is refused as executor_timeout only once the child is actually dead', async () => {
    const { createProviderExecutor } = (await import('../../dist/adapters/provider-executor.js')) as any;
    const file = providerScript('');
    const marker = join(dirname(file), 'sigterm-fake.pid');
    writeFileSync(
      file,
      [
        "import { writeFileSync } from 'node:fs';",
        "process.on('SIGTERM', () => {});",
        `writeFileSync(${JSON.stringify(marker)}, String(process.pid));`,
        'setInterval(() => {}, 1000);',
        '',
      ].join('\n'),
    );
    // Generous timeout: under full-suite parallel load the fake's own Node
    // startup alone can exceed a few hundred ms before it writes its pid
    // marker; 200 ms raced that startup and killed the fake pre-marker.
    const execute = createProviderExecutor({ runtime: 'claude', bin: fakeBin(file), timeoutMs: 5000 });
    await assert.rejects(() => execute(REQUEST), /executor_timeout/);
    // The refusal is delivered on the child's close, so by the time it is
    // observed the process must be dead (SIGTERM suffices on Windows, where
    // it already terminates; elsewhere the SIGKILL escalation lands it).
    const pid = Number(readFileSync(marker, 'utf8'));
    let alive = true;
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      try {
        process.kill(pid, 0);
      } catch {
        alive = false;
        break;
      }
      await new Promise((resolveSleep) => setTimeout(resolveSleep, 50));
    }
    if (alive) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Already gone between polls.
      }
    }
    assert.equal(alive, false, `sigterm-ignoring fake provider (pid ${pid}) must be dead when the refusal is observed`);
  });

  test('an over-budget prompt is refused as context_budget_exceeded before the provider binary is spawned', async () => {
    const { createProviderExecutor } = (await import('../../dist/adapters/provider-executor.js')) as any;
    const dir = mkdtempSync(join(tmpdir(), 'gentle-mcp-provider-'));
    const marker = join(dir, 'spawned.marker');
    const file = join(dir, 'fake-provider.mjs');
    writeFileSync(
      file,
      `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(marker)}, 'spawned');\nsetInterval(() => {}, 1000);\n`,
    );
    const execute = createProviderExecutor({ runtime: 'claude', bin: fakeBin(file) });
    await assert.rejects(
      () => execute({ ...REQUEST, patch: 'x'.repeat(4 * 1024 * 1024 + 1) }),
      /context_budget_exceeded/,
    );
    assert.equal(existsSync(marker), false, 'the fake provider binary must never be spawned over budget');
  });

  test('provider env resolution: unset or blank GENTLE_MCP_LENS_PROVIDER configures no executor', async () => {
    const { providerExecutorFromEnv } = (await import('../../dist/adapters/provider-executor.js')) as any;
    assert.equal(providerExecutorFromEnv({}), undefined);
    assert.equal(providerExecutorFromEnv({ GENTLE_MCP_LENS_PROVIDER: '' }), undefined);
    assert.equal(providerExecutorFromEnv({ GENTLE_MCP_LENS_PROVIDER: '   ' }), undefined);
  });

  test('provider env resolution: claude resolves case-insensitively with whitespace tolerated', async () => {
    const { providerExecutorFromEnv } = (await import('../../dist/adapters/provider-executor.js')) as any;
    assert.equal(typeof providerExecutorFromEnv({ GENTLE_MCP_LENS_PROVIDER: 'claude' }), 'function');
    assert.equal(typeof providerExecutorFromEnv({ GENTLE_MCP_LENS_PROVIDER: '  ClAuDe  ' }), 'function');
  });

  test('provider env resolution: an unknown non-blank provider throws naming it and listing supported providers', async () => {
    const { providerExecutorFromEnv } = (await import('../../dist/adapters/provider-executor.js')) as any;
    assert.throws(() => providerExecutorFromEnv({ GENTLE_MCP_LENS_PROVIDER: 'bogus' }), /"bogus".*supported providers are "claude", "codex", "pi", "opencode"/);
  });

  test('provider env resolution: codex resolves case-insensitively with whitespace tolerated', async () => {
    const { providerExecutorFromEnv } = (await import('../../dist/adapters/provider-executor.js')) as any;
    assert.equal(typeof providerExecutorFromEnv({ GENTLE_MCP_LENS_PROVIDER: 'codex' }), 'function');
    assert.equal(typeof providerExecutorFromEnv({ GENTLE_MCP_LENS_PROVIDER: '  CoDeX  ' }), 'function');
  });

  test('provider env resolution: pi resolves case-insensitively with whitespace tolerated', async () => {
    const { providerExecutorFromEnv } = (await import('../../dist/adapters/provider-executor.js')) as any;
    assert.equal(typeof providerExecutorFromEnv({ GENTLE_MCP_LENS_PROVIDER: 'pi' }), 'function');
    assert.equal(typeof providerExecutorFromEnv({ GENTLE_MCP_LENS_PROVIDER: '  Pi  ' }), 'function');
  });

  test('provider env resolution: GENTLE_MCP_LENS_PROVIDER_BIN reaches a pi executor with no overrides', async () => {
    const { providerExecutorFromEnv } = (await import('../../dist/adapters/provider-executor.js')) as any;
    const { file } = piFake(JSON.stringify({ findings: [{ lens: 'reliability', severity: 'suggestion', message: 'env pi bin fake' }] }));
    const execute = providerExecutorFromEnv({
      GENTLE_MCP_LENS_PROVIDER: 'pi',
      GENTLE_MCP_LENS_PROVIDER_BIN: `  ${fakeBin(file)}  `,
    });
    assert.equal(typeof execute, 'function');
    const result = await execute(REQUEST);
    assert.equal(result.attestedBy, 'provider:pi');
    assert.equal(result.findings[0].message, 'env pi bin fake');
  });

  test('provider env resolution: GENTLE_MCP_LENS_PROVIDER_BIN reaches a codex executor with no overrides', async () => {
    const { providerExecutorFromEnv } = (await import('../../dist/adapters/provider-executor.js')) as any;
    const { file } = codexFake(JSON.stringify({ findings: [{ lens: 'reliability', severity: 'suggestion', message: 'env codex bin fake' }] }));
    const execute = providerExecutorFromEnv({
      GENTLE_MCP_LENS_PROVIDER: 'codex',
      GENTLE_MCP_LENS_PROVIDER_BIN: `  ${fakeBin(file)}  `,
    });
    assert.equal(typeof execute, 'function');
    const result = await execute(REQUEST);
    assert.equal(result.attestedBy, 'provider:codex');
    assert.equal(result.findings[0].message, 'env codex bin fake');
  });

  test('provider env resolution: the model env reaches attestedBy through a fake provider binary', async () => {
    const { providerExecutorFromEnv } = (await import('../../dist/adapters/provider-executor.js')) as any;
    const file = providerScript(claudeFakeSource(JSON.stringify({ findings: [{ lens: 'reliability', severity: 'suggestion', message: 'env model fake' }] })));
    const execute = providerExecutorFromEnv(
      { GENTLE_MCP_LENS_PROVIDER: 'claude', GENTLE_MCP_LENS_PROVIDER_MODEL: '  env-model-1  ' },
      { bin: fakeBin(file) },
    );
    const result = await execute(REQUEST);
    assert.equal(result.attestedBy, 'provider:claude:env-model-1');
    assert.equal(result.findings[0].message, 'env model fake');
  });

  test('provider env resolution: GENTLE_MCP_LENS_PROVIDER_BIN reaches the executor with no overrides', async () => {
    const { providerExecutorFromEnv } = (await import('../../dist/adapters/provider-executor.js')) as any;
    const file = providerScript(claudeFakeSource(JSON.stringify({ findings: [{ lens: 'reliability', severity: 'suggestion', message: 'env bin fake' }] })));
    const execute = providerExecutorFromEnv({
      GENTLE_MCP_LENS_PROVIDER: 'claude',
      GENTLE_MCP_LENS_PROVIDER_BIN: `  ${fakeBin(file)}  `,
    });
    const result = await execute(REQUEST);
    assert.ok(result.attestedBy.startsWith('provider:claude'), `attestedBy: ${result.attestedBy}`);
    assert.equal(result.findings[0].message, 'env bin fake');
  });

  // Invocability only: the probe runs `<bin> --version` through the host shell
  // lookup (Windows resolves the npm .cmd/.ps1 shims that way; POSIX runs the
  // bare name directly). It proves the binary can be invoked and exits 0 —
  // it is NOT a live capture and must never be read as one.
  test('provider invocability probe: claude --version exits 0 when resolvable (invocability only, NOT live capture)', (t) => {
    const r = spawnSync('claude', ['--version'], { encoding: 'utf8', shell: process.platform === 'win32' });
    if (r.error !== undefined || r.status !== 0) {
      t.skip(`claude is not resolvable on this host (error: ${r.error?.code ?? r.status}); invocability probe only, not live capture`);
      return;
    }
    assert.equal(r.status, 0);
  });

  test('provider invocability probe: codex --version exits 0 when resolvable (invocability only, NOT live capture)', (t) => {
    const r = spawnSync('codex', ['--version'], { encoding: 'utf8', shell: process.platform === 'win32' });
    if (r.error !== undefined || r.status !== 0) {
      t.skip(`codex is not resolvable on this host (error: ${r.error?.code ?? r.status}); invocability probe only, not live capture`);
      return;
    }
    assert.equal(r.status, 0);
  });

  test('provider invocability probe: pi --version exits 0 when resolvable (invocability only, NOT live capture)', (t) => {
    const r = spawnSync('pi', ['--version'], { encoding: 'utf8', shell: process.platform === 'win32' });
    if (r.error !== undefined || r.status !== 0) {
      t.skip(`pi is not resolvable on this host (error: ${r.error?.code ?? r.status}); invocability probe only, not live capture`);
      return;
    }
    assert.equal(r.status, 0);
  });
});

describe('review_execute over stdio with GENTLE_MCP_LENS_EXECUTOR configured', () => {
  // A fake lens executor: reads the composed prompt, pulls the lens out of
  // the `You are executing one review lens: <lens>.` line, refuses (exit 2)
  // unless the prompt names the changed file, and prints one warning
  // finding for that lens. This is the composition index.ts binds at the
  // process edge; dropping that binding must turn the positive test red.
  function fakeLensExecutorScript(): string {
    const dir = mkdtempSync(join(tmpdir(), 'gentle-mcp-fake-lens-'));
    const file = join(dir, 'fake-lens.mjs');
    writeFileSync(
      file,
      [
        "let input = '';",
        "process.stdin.setEncoding('utf8');",
        "process.stdin.on('data', (chunk) => { input += chunk; });",
        "process.stdin.on('end', () => {",
        "  const match = input.match(/You are executing one review lens: ([a-z]+)\\./);",
        '  const lens = match?.[1];',
        "  if (!lens || !input.includes('app.ts')) {",
        "    process.stderr.write('fake lens executor: prompt missing the lens or app.ts');",
        '    process.exit(2);',
        '  }',
        "  process.stdout.write(JSON.stringify({ findings: [{ lens, severity: 'warning', message: `fake ${lens} execution over app.ts` }] }) + '\\n');",
        '});',
        '',
      ].join('\n'),
    );
    return file;
  }

  // One medium candidate (a new source file) whose only planned lens is
  // reliability, started over the session with assess consent.
  async function startMediumReview(
    call: (name: string, args: Record<string, unknown>) => Promise<any>,
    project: string,
  ): Promise<{ reviewId: string; revision: number; evidenceLength: number }> {
    writeFileSync(join(project, 'app.ts'), 'export const x = 1;\n');
    const assessed = await call('review_assess', { projectPath: project });
    assert.equal(assessed.parsed?.assessment?.tier, 'medium', JSON.stringify(assessed.result));
    assert.deepEqual(assessed.parsed.assessment.requiredLenses, ['reliability']);
    const started = await call('review_start', {
      projectPath: project,
      consent: { diffSha256: assessed.parsed.assessment.diffSha256 },
    });
    assert.equal(started.parsed?.ok, true, JSON.stringify(started.result));
    assert.deepEqual(started.parsed.review.requiredLenses, ['reliability']);
    return {
      reviewId: started.parsed.review.id as string,
      revision: started.parsed.review.revision as number,
      // review_start returns a summary (evidenceCount, no evidence array);
      // full payloads (execute/get) carry the evidence chain itself.
      evidenceLength: (started.parsed.review.evidenceCount ?? started.parsed.review.evidence?.length) as number,
    };
  }

  test('review_execute admits the configured executor finding over stdio and the review seals approved', async () => {
    const project = await tempGitProject();
    const script = fakeLensExecutorScript();
    // Both tokens quoted: process.execPath may itself contain spaces on
    // Windows (C:\Program Files\nodejs\node.exe).
    const env = { GENTLE_MCP_LENS_EXECUTOR: `"${process.execPath}" "${script}"` };
    await withReviewSession(async (call) => {
      const { reviewId, revision, evidenceLength } = await startMediumReview(call, project);
      const executed = await call('review_execute', {
        projectPath: project,
        reviewId,
        lens: 'reliability',
        expectedRevision: revision,
      });
      assert.equal(executed.parsed?.ok, true, JSON.stringify(executed.result));
      assert.equal(executed.parsed.review.evidence.length, evidenceLength + 1, 'the capture appends exactly one evidence event');
      assert.equal(executed.parsed.review.findings.length, 1);
      const finding = executed.parsed.review.findings[0];
      assert.equal(finding.lens, 'reliability');
      assert.equal(finding.severity, 'warning');
      assert.match(String(finding.attestedBy), /^command:/, JSON.stringify(finding));
      assert.equal(finding.message, 'fake reliability execution over app.ts');
      const sealed = await call('review_seal', { projectPath: project, reviewId });
      assert.equal(sealed.parsed?.ok, true, JSON.stringify(sealed.result));
      assert.equal(sealed.parsed.review.verdict, 'approved');
    }, env);
  });

  test('review_execute without GENTLE_MCP_LENS_EXECUTOR configured refuses executor_unavailable over stdio and stores no finding', async () => {
    const project = await tempGitProject();
    await withReviewSession(async (call) => {
      const { reviewId, revision, evidenceLength } = await startMediumReview(call, project);
      const executed = await call('review_execute', {
        projectPath: project,
        reviewId,
        lens: 'reliability',
        expectedRevision: revision,
      });
      assert.equal(executed.result?.isError, true, JSON.stringify(executed.result));
      assert.equal(executed.parsed?.ok, false);
      assert.match(String(executed.parsed?.error), /executor_unavailable/, JSON.stringify(executed.result));
      const got = await call('review_get', { projectPath: project, reviewId });
      assert.equal(got.parsed?.ok, true, JSON.stringify(got.result));
      assert.equal(got.parsed.review.findings.length, 0, 'a refused execution stores no finding');
      assert.equal(
        got.parsed.review.evidence?.length ?? got.parsed.review.evidenceCount,
        evidenceLength,
        'a refused execution appends no evidence',
      );
    }, {});
  });
});

describe('review_mode tool over stdio', () => {
  function tempHome(): string {
    const home = join(mkdtempSync(join(tmpdir(), 'gentle-mcp-home-')), 'home');
    mkdirSync(home, { recursive: true });
    return home;
  }

  function writeCloneState(project: string, reviewMode: string): void {
    mkdirSync(join(project, '.gentle-mcp'), { recursive: true });
    writeFileSync(
      join(project, '.gentle-mcp', 'state.json'),
      `${JSON.stringify({
        schemaVersion: 1,
        project: { rootPath: project, name: 'project' },
        createdAt: '2026-01-01T00:00:00.000Z',
        setups: {},
        tasks: [],
        reviews: [],
        reviewMode,
      }, null, 2)}\n`,
    );
  }

  test('tools/list names review_mode as read-only CLI-only status; default is on by default and creates no state', async () => {
    const project = tempProject();
    const home = tempHome();
    const { responses } = await runGenericSession([
      { method: 'tools/list', params: {} },
      { method: 'tools/call', params: { name: 'review_mode', arguments: { projectPath: project } } },
    ], { GENTLE_MCP_HOME: home });
    const tool = (responses[0].result?.tools ?? []).find((candidate: any) => candidate.name === 'review_mode');
    assert.ok(tool, `tools/list must include review_mode: ${JSON.stringify(responses[0].result)}`);
    assert.equal(tool.annotations?.readOnlyHint, true);
    assert.match(String(tool.description), /CLI-only/, 'review_mode description must state writes are CLI-only');
    const parsed = parsedTool(responses[1]);
    assert.equal(parsed?.ok, true, JSON.stringify(responses[1].result));
    assert.deepEqual(parsed.mode, { effective: 'on', source: 'default', global: 'unset', clone: 'unset' });
    assert.equal(existsSync(join(project, '.gentle-mcp', 'state.json')), false, 'review_mode status must be read-only');
    assert.equal(existsSync(join(home, '.gentle-mcp')), false, 'review_mode status must not create the global store');
  });

  test('a temp clone state with reviewMode off reports off and review_start rejects with disabled naming the CLI reversal', async () => {
    // Not a git project on purpose: the disabled check runs before capture,
    // so the rejection must be the disabled error, never a git error, and
    // nothing may be written.
    const project = tempProject();
    const home = tempHome();
    writeCloneState(project, 'off');
    const { responses } = await runGenericSession([
      { method: 'tools/call', params: { name: 'review_mode', arguments: { projectPath: project } } },
      { method: 'tools/call', params: { name: 'review_start', arguments: { projectPath: project } } },
    ], { GENTLE_MCP_HOME: home });
    const [modeRes, startRes] = responses;
    const parsedMode = parsedTool(modeRes);
    assert.equal(parsedMode?.ok, true, JSON.stringify(modeRes.result));
    assert.deepEqual(parsedMode.mode, { effective: 'off', source: 'clone', global: 'unset', clone: 'off' });
    assert.equal(startRes.result?.isError, true, JSON.stringify(startRes.result));
    assert.equal(parsedTool(startRes)?.ok, false);
    assert.match(String(parsedTool(startRes)?.error), /disabled/);
    assert.match(String(parsedTool(startRes)?.error), /gentle-mcp review-mode enable/);
    const state = JSON.parse(readFileSync(join(project, '.gentle-mcp', 'state.json'), 'utf8'));
    assert.deepEqual(state.reviews, [], 'a disabled review_start must write nothing');
    assert.equal(state.reviewMode, 'off');
  });

  test('review_coverage reports disabled:true when the clone mode is off', async () => {
    const project = await tempGitProject();
    const home = tempHome();
    writeCloneState(project, 'off');
    writeFileSync(join(project, 'app.txt'), 'v2\n');
    const { responses } = await runGenericSession([
      { method: 'tools/call', params: { name: 'review_coverage', arguments: { projectPath: project } } },
    ], { GENTLE_MCP_HOME: home });
    const parsed = parsedTool(responses[0]);
    assert.equal(parsed?.ok, true, JSON.stringify(responses[0].result));
    assert.equal(parsed.coverage.covered, false);
    assert.equal(parsed.coverage.disabled, true);
    assert.match(String(parsed.coverage.diffSha256), /^[0-9a-f]{64}$/);
    assert.equal(responses[0].result?.structuredContent?.coverage?.disabled, true);
  });

  test('a global store injected via deps pointing at a temp dir drives mode, and a corrupt global file fails closed', async () => {
    const { createReviewService } = (await import('../../dist/server/review.js')) as any;
    const { JsonStateStore } = (await import('../../dist/adapters/json-state-store.js')) as any;
    const { JsonReviewModeStore } = (await import('../../dist/adapters/json-review-mode-store.js')) as any;
    const project = tempProject();
    const dir = join(mkdtempSync(join(tmpdir(), 'gentle-mcp-global-mode-')), 'store');
    const globalStore = new JsonReviewModeStore(dir);
    assert.equal(globalStore.load(), undefined, 'a missing global review-mode file is unset');
    const reviews = createReviewService(new JsonStateStore(), { globalModeStore: globalStore });
    assert.deepEqual(reviews.mode(project), { effective: 'on', source: 'default', global: 'unset', clone: 'unset' });

    assert.deepEqual(reviews.setMode(project, 'global', 'off'), {
      effective: 'off',
      source: 'global',
      global: 'off',
      clone: 'unset',
    });
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'review-mode.json'), 'utf8')), { schemaVersion: 1, mode: 'off' });

    writeFileSync(join(dir, 'review-mode.json'), '{broken json');
    assert.equal(globalStore.load(), 'off', 'a corrupt global file must fail closed to off');
    assert.deepEqual(reviews.mode(project), { effective: 'off', source: 'global', global: 'off', clone: 'unset' });

    // Writing again through the store repairs the file; an invalid mode value fails closed too.
    assert.equal(reviews.setMode(project, 'global', 'on').effective, 'on');
    writeFileSync(join(dir, 'review-mode.json'), `${JSON.stringify({ schemaVersion: 1, mode: 'banana' })}\n`);
    assert.equal(reviews.mode(project).effective, 'off');
    assert.equal(reviews.mode(project).source, 'global');
  });

  test('a wholly corrupt clone state file projects off instead of throwing, and review_start rejects as disabled', async () => {
    // The mode is a safety net: an unreadable state must resolve toward
    // disabled (fail closed), never surface as a generic state error, and the
    // corrupt file must stay untouched - status is read-only.
    const project = tempProject();
    const home = tempHome();
    mkdirSync(join(project, '.gentle-mcp'), { recursive: true });
    const statePath = join(project, '.gentle-mcp', 'state.json');
    writeFileSync(statePath, '{broken json');
    const { responses } = await runGenericSession([
      { method: 'tools/call', params: { name: 'review_mode', arguments: { projectPath: project } } },
      { method: 'tools/call', params: { name: 'review_start', arguments: { projectPath: project } } },
    ], { GENTLE_MCP_HOME: home });
    const [modeRes, startRes] = responses;
    const parsedMode = parsedTool(modeRes);
    assert.equal(parsedMode?.ok, true, JSON.stringify(modeRes.result));
    assert.deepEqual(parsedMode.mode, { effective: 'off', source: 'clone', global: 'unset', clone: 'off' });
    assert.equal(startRes.result?.isError, true, JSON.stringify(startRes.result));
    assert.match(String(parsedTool(startRes)?.error), /disabled/);
    assert.equal(readFileSync(statePath, 'utf8'), '{broken json', 'review_mode status must not rewrite a corrupt state');
  });
});

describe('canonical skill copies', () => {
  function walkFiles(dir: string, base = dir): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) return walkFiles(full, base);
      return entry.isFile() ? [full.slice(base.length + 1)] : [];
    });
  }

  test('every canonical skill under skills/ is byte-identical to its Claude plugin copy', () => {
    const names = readdirSync(join(root, 'skills'), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    assert.ok(names.includes('workflow') && names.includes('review'), `canonical skills: ${JSON.stringify(names)}`);
    for (const name of names) {
      const canonicalDir = join(root, 'skills', name);
      const copyDir = join(root, 'plugins', 'claude-code', 'skills', name);
      const canonicalFiles = walkFiles(canonicalDir).sort();
      assert.deepEqual(walkFiles(copyDir).sort(), canonicalFiles, `${name}: Claude plugin copy file list differs`);
      for (const rel of canonicalFiles) {
        const canonical = readFileSync(join(canonicalDir, rel));
        const copy = readFileSync(join(copyDir, rel));
        assert.ok(copy.equals(canonical), `${name}/${rel} differs between canonical skill and Claude plugin copy`);
      }
    }
  });
});
