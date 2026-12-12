import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { JsonStateStore } from '../adapters/json-state-store.js';
import {
  initialState,
  withSetup,
  withoutSetup,
  type HostKind,
} from '../domain/project-state.js';
import {
  mergeClaudeConfig,
  mergeOpenCodeConfig,
  removeClaudeEntry,
  removeOpenCodeEntry,
  type ConfigObject,
} from '../domain/setup-plan.js';
import type { StateStore } from '../ports/state-store.js';

export type SetupHost = HostKind;

export interface SetupOptions {
  projectPath: string;
  configPath?: string;
  pluginsDir?: string;
  skillsDir?: string;
  entrypoint: string;
  dryRun: boolean;
  now?: Date;
  store?: StateStore;
}

export interface SetupResult {
  host: SetupHost;
  configPath: string;
  entrypoint: string;
  changed: boolean;
  dryRun: boolean;
  backupPath?: string;
  pluginPath?: string;
  pluginRemoved?: boolean;
  pluginKept?: boolean;
  workflowSkillPaths?: string[];
  workflowSkillRemoved?: boolean;
  workflowSkillKept?: boolean;
  skillPaths?: string[];
  skillsRemoved?: string[];
  skillsKept?: string[];
}

const PLUGIN_TOKEN = '__GENTLE_MCP_ENTRYPOINT__';

export function defaultConfigPath(host: SetupHost): string {
  if (host === 'claude') return process.env.CLAUDE_CONFIG_PATH ?? join(homedir(), '.claude.json');
  return process.env.OPENCODE_CONFIG ?? join(homedir(), '.config', 'opencode', 'opencode.json');
}

export function defaultPluginsDir(): string {
  return join(homedir(), '.config', 'opencode', 'plugins');
}

function backupPathFor(configPath: string, nowIso: string): string {
  return `${configPath}.bak-${nowIso.replace(/[^0-9A-Za-z-]/g, '-')}`;
}

function serialize(config: ConfigObject): string {
  return `${JSON.stringify(config, null, 2)}\n`;
}

function atomicWrite(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.tmp-${process.pid}`;
  try {
    writeFileSync(temp, content);
    renameSync(temp, path);
  } catch (error) {
    try {
      unlinkSync(temp);
    } catch {
      // Temp already gone; surface the original error.
    }
    throw error;
  }
}

interface ExistingConfig {
  exists: boolean;
  raw?: string;
  config: ConfigObject;
}

function readConfig(path: string): ExistingConfig {
  if (!existsSync(path)) return { exists: false, config: {} };
  const raw = readFileSync(path, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    // Abort untouched: no backup, no write, no state (callers read before writing).
    throw new Error(`invalid JSON in config ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`invalid config ${path}: expected a JSON object`);
  }
  return { exists: true, raw, config: parsed as ConfigObject };
}

interface PluginPlan {
  pluginPath: string;
  desired: string;
  previous?: string;
  changed: boolean;
}

interface SkillFilePlan {
  skill: string;
  destPath: string;
  desired: string;
  previous?: string;
  changed: boolean;
}

function referenceRelPaths(skillDir: string): string[] {
  const referencesDir = join(skillDir, 'references');
  if (!existsSync(referencesDir)) return [];
  const out: string[] = [];
  const walk = (dir: string): void => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    for (const entry of entries) {
      if (entry.isDirectory()) walk(join(dir, entry.name));
      else if (entry.isFile()) out.push(join('references', dir.slice(referencesDir.length + 1), entry.name));
    }
  };
  walk(referencesDir);
  return out.sort();
}

/**
 * Every canonical skill under the package `skills/` directory, copied
 * byte-for-byte by `setup opencode` into `<skillsRoot>/<name>/`, where the
 * skills root is `<configDir>/skills` by default or the explicit `skillsDir`
 * override (which keeps meaning the skills root, with one subdir per skill).
 * Each skill contributes its `SKILL.md` plus every file under `references/`.
 * Repo root is two levels up from dist/server/setup.js (or src/server/setup.ts).
 */
function planSkills(opts: SetupOptions, configPath: string): SkillFilePlan[] {
  const skillsRoot = resolve(opts.skillsDir ?? join(dirname(configPath), 'skills'));
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const canonicalRoot = join(repoRoot, 'skills');
  const names = existsSync(canonicalRoot)
    ? readdirSync(canonicalRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
        .map((entry) => entry.name)
        .sort()
    : [];
  const plans: SkillFilePlan[] = [];
  for (const skill of names) {
    const skillDir = join(canonicalRoot, skill);
    for (const rel of ['SKILL.md', ...referenceRelPaths(skillDir)]) {
      const desired = readFileSync(join(skillDir, rel), 'utf8');
      const destPath = join(skillsRoot, skill, rel);
      const previous = existsSync(destPath) ? readFileSync(destPath, 'utf8') : undefined;
      plans.push({ skill, destPath, desired, previous, changed: previous !== desired });
    }
  }
  return plans;
}

function planPlugin(opts: SetupOptions, entrypoint: string): PluginPlan {
  const pluginsDir = resolve(opts.pluginsDir ?? defaultPluginsDir());
  const pluginPath = join(pluginsDir, 'gentle-mcp.ts');
  // From dist/server/setup.js or src/server/setup.ts, two levels up is the repo root.
  const sourcePath = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'plugins', 'opencode', 'gentle-mcp.ts');
  // The token sits inside a single-quoted JS string in the plugin source, so the
  // replacement must be JS-escaped: on Windows a raw path would be mangled by
  // backslash escapes (\U, \d, \t...) when the copied plugin is parsed. A replacer
  // function keeps `$` sequences in the path literal.
  const escaped = entrypoint.replaceAll('\\', '\\\\').replaceAll("'", "\\'");
  const desired = readFileSync(sourcePath, 'utf8').replaceAll(PLUGIN_TOKEN, () => escaped);
  const previous = existsSync(pluginPath) ? readFileSync(pluginPath, 'utf8') : undefined;
  return { pluginPath, desired, previous, changed: previous !== desired };
}

export async function setupHost(host: SetupHost, opts: SetupOptions): Promise<SetupResult> {
  const store = opts.store ?? new JsonStateStore();
  const nowIso = (opts.now ?? new Date()).toISOString();
  const projectRoot = resolve(opts.projectPath);
  const entrypoint = resolve(opts.entrypoint);
  const configPath = resolve(opts.configPath ?? defaultConfigPath(host));

  const existing = readConfig(configPath);
  const currentState = store.load(projectRoot); // validates the project root before any write
  const plan = host === 'claude' ? mergeClaudeConfig(existing.config, entrypoint) : mergeOpenCodeConfig(existing.config, entrypoint);
  const plugin = host === 'opencode' ? planPlugin(opts, entrypoint) : undefined;
  const skillPlan = host === 'opencode' ? planSkills(opts, configPath) : [];
  const changed = plan.changed || (plugin?.changed ?? false) || skillPlan.some((file) => file.changed);

  if (opts.dryRun) {
    return {
      host,
      configPath,
      entrypoint,
      changed,
      dryRun: true,
      pluginPath: plugin?.pluginPath,
      ...(host === 'opencode'
        ? {
            workflowSkillPaths: skillPlan.filter((file) => file.skill === 'workflow').map((file) => file.destPath),
            skillPaths: skillPlan.map((file) => file.destPath),
          }
        : {}),
    };
  }

  let backupPath: string | undefined;
  if (plan.changed) {
    if (existing.exists) {
      backupPath = backupPathFor(configPath, nowIso);
      copyFileSync(configPath, backupPath);
    }
    atomicWrite(configPath, serialize(plan.config));
  }
  if (plugin?.changed) atomicWrite(plugin.pluginPath, plugin.desired);
  for (const file of skillPlan) {
    if (file.changed) atomicWrite(file.destPath, file.desired);
  }

  try {
    await verifyEntrypoint(entrypoint, projectRoot);
  } catch (error) {
    // Roll back every byte this call touched, then fail loud.
    if (plan.changed) {
      if (existing.exists && existing.raw !== undefined) atomicWrite(configPath, existing.raw);
      else if (existsSync(configPath)) unlinkSync(configPath);
    }
    if (plugin?.changed) {
      if (plugin.previous !== undefined) atomicWrite(plugin.pluginPath, plugin.previous);
      else if (existsSync(plugin.pluginPath)) unlinkSync(plugin.pluginPath);
    }
    for (const file of skillPlan) {
      if (!file.changed) continue;
      if (file.previous !== undefined) atomicWrite(file.destPath, file.previous);
      else if (existsSync(file.destPath)) unlinkSync(file.destPath);
    }
    throw error;
  }

  const next = withSetup(currentState ?? initialState(projectRoot, nowIso), host, {
    configPath,
    entrypoint,
    registeredAt: nowIso,
  });
  store.save(projectRoot, next);
  return {
    host,
    configPath,
    entrypoint,
    changed,
    dryRun: false,
    backupPath,
    pluginPath: plugin?.pluginPath,
    ...(host === 'opencode'
      ? {
          workflowSkillPaths: skillPlan.filter((file) => file.skill === 'workflow').map((file) => file.destPath),
          skillPaths: skillPlan.map((file) => file.destPath),
        }
      : {}),
  };
}

export async function uninstallHost(host: SetupHost, opts: SetupOptions): Promise<SetupResult> {
  const store = opts.store ?? new JsonStateStore();
  const nowIso = (opts.now ?? new Date()).toISOString();
  const projectRoot = resolve(opts.projectPath);
  const entrypoint = resolve(opts.entrypoint);
  const configPath = resolve(opts.configPath ?? defaultConfigPath(host));

  const existing = readConfig(configPath);
  const currentState = store.load(projectRoot);
  const plan = host === 'claude' ? removeClaudeEntry(existing.config) : removeOpenCodeEntry(existing.config);

  let pluginPath: string | undefined;
  let pluginRemoved = false;
  let pluginKept = false;
  if (host === 'opencode') {
    pluginPath = join(resolve(opts.pluginsDir ?? defaultPluginsDir()), 'gentle-mcp.ts');
    if (existsSync(pluginPath)) {
      // Only remove a copy that is verifiably ours (it embeds our entrypoint,
      // in raw form or JS-escaped as written into the copied plugin file).
      const content = readFileSync(pluginPath, 'utf8');
      const escaped = entrypoint.replaceAll('\\', '\\\\').replaceAll("'", "\\'");
      if (content.includes(entrypoint) || content.includes(escaped)) pluginRemoved = true;
      else pluginKept = true;
    }
  }

  // Copied skills are removed per skill, all-or-nothing: a skill's existing
  // files are removed only when every one is byte-identical to canonical. If
  // any file of that skill differs, every file of that skill is kept and
  // reported, never a half-removed skill; other untouched skills still go.
  let workflowSkillPaths: string[] | undefined;
  let workflowSkillRemoved = false;
  let workflowSkillKept = false;
  let skillsRemoved: string[] = [];
  let skillsKept: string[] = [];
  const skillRemovals: string[] = [];
  if (host === 'opencode') {
    const skillPlan = planSkills(opts, configPath);
    workflowSkillPaths = skillPlan.filter((file) => file.skill === 'workflow').map((file) => file.destPath);
    const bySkill = new Map<string, SkillFilePlan[]>();
    for (const file of skillPlan) {
      const group = bySkill.get(file.skill) ?? [];
      group.push(file);
      bySkill.set(file.skill, group);
    }
    for (const [skill, files] of bySkill) {
      const existingFiles = files.filter((file) => existsSync(file.destPath));
      if (existingFiles.length === 0) continue;
      const allIdentical = existingFiles.every((file) => readFileSync(file.destPath, 'utf8') === file.desired);
      if (allIdentical) {
        skillRemovals.push(...existingFiles.map((file) => file.destPath));
        skillsRemoved.push(skill);
      } else {
        skillsKept.push(skill);
      }
    }
    workflowSkillRemoved = skillsRemoved.includes('workflow');
    workflowSkillKept = skillsKept.includes('workflow');
  }

  const changed = plan.changed || pluginRemoved || skillRemovals.length > 0;
  if (opts.dryRun) {
    return {
      host,
      configPath,
      entrypoint,
      changed,
      dryRun: true,
      pluginPath,
      pluginRemoved: false,
      pluginKept,
      ...(host === 'opencode'
        ? { workflowSkillPaths, workflowSkillRemoved: false, workflowSkillKept, skillsRemoved: [], skillsKept }
        : {}),
    };
  }

  let backupPath: string | undefined;
  if (plan.changed) {
    if (existing.exists) {
      backupPath = backupPathFor(configPath, nowIso);
      copyFileSync(configPath, backupPath);
    }
    atomicWrite(configPath, serialize(plan.config));
  }
  if (pluginRemoved && pluginPath) unlinkSync(pluginPath);
  for (const destPath of skillRemovals) unlinkSync(destPath);
  if (currentState) store.save(projectRoot, withoutSetup(currentState, host));
  return {
    host,
    configPath,
    entrypoint,
    changed,
    dryRun: false,
    backupPath,
    pluginPath,
    pluginRemoved,
    pluginKept,
    ...(host === 'opencode' ? { workflowSkillPaths, workflowSkillRemoved, workflowSkillKept, skillsRemoved, skillsKept } : {}),
  };
}

/** Spawn the built server and prove the full tool surface over stdio JSON-RPC. Always kills the child. */
export async function verifyEntrypoint(entrypoint: string, projectPath: string = process.cwd()): Promise<void> {
  const child = spawn(process.execPath, [resolve(entrypoint)], {
    cwd: resolve(projectPath),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    stderr = (stderr + chunk).slice(-2048);
  });

  type Msg = { id?: number; result?: any; error?: any };
  const pending = new Map<number, (msg: Msg) => void>();
  let buffer = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    buffer += chunk;
    let newline = buffer.indexOf('\n');
    while (newline >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line) {
        try {
          const msg = JSON.parse(line) as Msg;
          if (typeof msg.id === 'number') pending.get(msg.id)?.(msg);
        } catch {
          // Non-JSON on stdout is a broken entrypoint; the sequence below will fail on timeout/exit.
        }
      }
      newline = buffer.indexOf('\n');
    }
  });

  const fail = (message: string) => new Error(`entrypoint verification failed: ${message}${stderr.trim() ? ` (${stderr.trim()})` : ''}`);
  let settled = false;
  const timer = setTimeout(() => {
    if (!settled) {
      settled = true;
      child.kill('SIGKILL');
    }
  }, 15_000);
  const exited = new Promise<never>((_resolve, reject) => {
    child.on('exit', (code) => reject(fail(`server exited with code ${code} before answering`)));
    child.on('error', (error) => reject(fail(error.message)));
  });
  const send = (id: number, method: string, params: unknown): Promise<Msg> =>
    new Promise((resolvePromise) => {
      pending.set(id, resolvePromise);
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  try {
    const sequence = (async () => {
      const initialize = await send(1, 'initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'gentle-mcp-verify', version: '0.0.0' },
      });
      if (initialize.error || !initialize.result) throw fail(`initialize answered ${JSON.stringify(initialize)}`);
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
      const list = await send(2, 'tools/list', {});
      const names = ((list.result?.tools ?? []) as Array<{ name: string }>).map((t) => t.name);
      for (const required of ['health', 'project_init', 'setup_status', 'task_create', 'task_list', 'task_get', 'task_transition', 'task_attach_evidence', 'review_start', 'review_capture', 'review_seal', 'review_ack', 'review_get', 'review_list', 'skills_list', 'skills_get', 'context_get']) {
        if (!names.includes(required)) throw fail(`tools/list missing ${required}: ${JSON.stringify(names)}`);
      }
      // Verification stops at tools/list: calling project_init here would create
      // project state as a side effect, before setup has decided to record it.
    })();
    await Promise.race([sequence, exited]);
    settled = true;
  } finally {
    clearTimeout(timer);
    child.stdin.end();
    child.kill('SIGKILL');
  }
}
