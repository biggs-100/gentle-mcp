import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const readJson = (path: string) => JSON.parse(readFileSync(join(root, path), 'utf8')) as Record<string, any>;

type RpcResponse = { jsonrpc: string; id?: number; result?: any; error?: any };

// Minimal JSON-RPC client over the real stdio transport of the built entrypoint.
async function callOverStdio(): Promise<{ initialize: RpcResponse; list: RpcResponse; call: RpcResponse }> {
  const child = spawn(process.execPath, [join(root, 'dist/index.js')], {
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
  });

  test('tools/list contains health and calling it returns ok', async () => {
    const { list, call } = await callOverStdio();
    const names = (list.result?.tools ?? []).map((tool: any) => tool.name);
    assert.ok(names.includes('health'), `tools/list names: ${JSON.stringify(names)}`);
    assert.notEqual(call.result?.isError, true, JSON.stringify(call));
    const text = call.result?.content?.find((block: any) => block.type === 'text')?.text as string | undefined;
    assert.equal(typeof text, 'string', `expected a text block, got: ${JSON.stringify(call.result)}`);
    assert.equal(JSON.parse(text!).status, 'ok');
  });
});

describe('Claude Code plugin envelope', () => {
  test('plugin.json is valid and names gentle-mcp', () => {
    const plugin = readJson('plugins/claude-code/.claude-plugin/plugin.json');
    assert.equal(plugin.name, 'gentle-mcp');
    assert.equal(typeof plugin.version, 'string');
  });

  test('.mcp.json registers the server from the plugin root with the built dist entrypoint', () => {
    const mcp = readJson('plugins/claude-code/.mcp.json');
    const server = mcp.mcpServers?.['gentle-mcp'];
    assert.equal(server?.command, 'node');
    assert.ok(
      (server?.args ?? []).some((arg: string) => arg.includes('${CLAUDE_PLUGIN_ROOT}') && arg.endsWith('dist/index.js')),
      `args: ${JSON.stringify(server?.args)}`,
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
});

// Sequential tools/call over one stdio session; returns the parsed text-JSON of each call.
async function callMcpTools(calls: Array<{ name: string; args: Record<string, unknown> }>): Promise<any[]> {
  const child = spawn(process.execPath, [join(root, 'dist/index.js')], { cwd: root, stdio: ['pipe', 'pipe', 'pipe'] });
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
    const done = await call('task_transition', { projectPath: project, taskId, to: 'done', reason: 'evidence attached' });
    const attachAfterDone = await call('task_attach_evidence', { projectPath: project, taskId, kind: 'note', ref: 'too late' });
    const listDone = await call('task_list', { projectPath: project, status: 'done' });
    const listPending = await call('task_list', { projectPath: project, status: 'pending' });
    const fetched = await call('task_get', { projectPath: project, taskId });
    const missing = await call('task_get', { projectPath: project, taskId: 'no-such-task' });
    return { created, started, doneTooEarly, attached, done, attachAfterDone, listDone, listPending, fetched, missing };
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
    assert.match(String(flow.doneTooEarly.parsed?.error), /without evidence/);
    assert.equal(flow.doneTooEarly.result?.structuredContent?.ok, false);

    const expectedSha = createHash('sha256').update('npm test green', 'utf8').digest('hex');
    assert.equal(flow.attached.parsed.task.evidence.length, 1);
    assert.equal(flow.attached.parsed.task.evidence[0].kind, 'note');
    assert.equal(flow.attached.parsed.task.evidence[0].sha256, expectedSha);

    assert.equal(flow.done.parsed.task.status, 'done');
    assert.equal(flow.done.parsed.task.lastReason, 'evidence attached');

    assert.equal(flow.attachAfterDone.result?.isError, true, JSON.stringify(flow.attachAfterDone.result));
    assert.match(String(flow.attachAfterDone.parsed?.error), /cannot attach evidence/);

    assert.deepEqual(flow.listDone.parsed.tasks.map((t: any) => t.id), [taskId]);
    assert.equal(flow.listDone.parsed.tasks[0].evidenceCount, 1);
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
});

// Generic stdio session: sends arbitrary JSON-RPC requests after initialize
// and returns the raw responses, so protocol errors stay visible.
async function runGenericSession(
  requests: Array<{ method: string; params: unknown }>,
): Promise<{ initialize: RpcResponse; responses: RpcResponse[] }> {
  const child = spawn(process.execPath, [join(root, 'dist/index.js')], { cwd: root, stdio: ['pipe', 'pipe', 'pipe'] });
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

describe('workflow skill copies', () => {
  test('Claude plugin copies of the workflow skill are byte-identical to the canonical files', () => {
    for (const rel of ['SKILL.md', join('references', 'transitions.md')]) {
      const canonical = readFileSync(join(root, 'skills', 'workflow', rel));
      const copy = readFileSync(join(root, 'plugins', 'claude-code', 'skills', 'workflow', rel));
      assert.ok(copy.equals(canonical), `${rel} differs between canonical skill and Claude plugin copy`);
    }
  });
});
