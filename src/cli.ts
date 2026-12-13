#!/usr/bin/env node
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { JsonStateStore } from './adapters/json-state-store.js';
import { resolveOnPath, setupHost, uninstallHost, type SetupHost, type SetupOptions } from './server/setup.js';
import { buildContext, defaultCatalogLoader } from './server/skills.js';

interface Flags {
  project?: string;
  config?: string;
  pluginsDir?: string;
  entrypoint?: string;
  maxTasks?: string;
  engramBin?: string;
  registerEngram: boolean;
  skipEngramPlugin: boolean;
  codegraphBin?: string;
  registerCodegraph: boolean;
  context7Url?: string;
  registerContext7: boolean;
  json: boolean;
  dryRun: boolean;
}

/**
 * Tokenize a command template (`--engram-bin`) respecting single/double
 * quotes and backslash escapes, enough for paths with spaces. A backslash
 * escapes only `\\`, `\"`, `\'` and (outside quotes) a space — other
 * backslashes stay literal so Windows paths survive untouched.
 */
function parseCommandTemplate(template: string, label = '--engram-bin'): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: string | null = null;
  let started = false;
  const push = () => {
    if (started) tokens.push(current);
    current = '';
    started = false;
  };
  for (let i = 0; i < template.length; i++) {
    const ch = template[i];
    if (quote !== null) {
      if (ch === '\\' && i + 1 < template.length && (template[i + 1] === quote || template[i + 1] === '\\')) {
        current += template[++i];
        started = true;
      } else if (ch === quote) {
        quote = null;
        started = true;
      } else {
        current += ch;
        started = true;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
    } else if (ch === ' ' || ch === '\t') {
      push();
    } else if (ch === '\\' && i + 1 < template.length && (template[i + 1] === ' ' || template[i + 1] === '\\' || template[i + 1] === '"' || template[i + 1] === "'")) {
      current += template[++i];
      started = true;
    } else {
      current += ch;
      started = true;
    }
  }
  if (quote !== null) throw new Error(`invalid ${label} template: unterminated quote`);
  push();
  return tokens;
}

/** Default codegraph template: the `codegraph` binary resolved on PATH, plus `serve --mcp`. Throws before any write when absent. */
function defaultCodegraphCommand(): string[] {
  const resolved = resolveOnPath('codegraph');
  if (resolved === null) {
    throw new Error('codegraph binary not found on PATH; install CodeGraph or pass --codegraph-bin');
  }
  return [resolved, 'serve', '--mcp'];
}

/** Default engram template: the `engram` binary resolved on PATH, plus `mcp`. Throws before any write when absent. */
function defaultEngramCommand(): string[] {
  const resolved = resolveOnPath('engram');
  if (resolved === null) {
    throw new Error('engram binary not found on PATH; install Engram or pass --engram-bin');
  }
  return [resolved, 'mcp'];
}

function parseFlags(args: string[]): { command: string; host?: string; flags: Flags } {
  const flags: Flags = { dryRun: false, json: false, registerEngram: false, skipEngramPlugin: false, registerCodegraph: false, registerContext7: false };
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const value = () => {
      const next = args[++i];
      if (next === undefined) throw new Error(`${arg} requires a value`);
      return next;
    };
    switch (arg) {
      case '--project':
        flags.project = value();
        break;
      case '--config':
        flags.config = value();
        break;
      case '--plugins-dir':
        flags.pluginsDir = value();
        break;
      case '--entrypoint':
        flags.entrypoint = value();
        break;
      case '--dry-run':
        flags.dryRun = true;
        break;
      case '--json':
        flags.json = true;
        break;
      case '--max-tasks':
        flags.maxTasks = value();
        break;
      case '--register-engram':
        flags.registerEngram = true;
        break;
      case '--engram-bin':
        flags.engramBin = value();
        break;
      case '--skip-engram-plugin':
        flags.skipEngramPlugin = true;
        break;
      case '--register-codegraph':
        flags.registerCodegraph = true;
        break;
      case '--codegraph-bin':
        flags.codegraphBin = value();
        break;
      case '--register-context7':
        flags.registerContext7 = true;
        break;
      case '--context7-url':
        flags.context7Url = value();
        break;
      default:
        if (arg.startsWith('--')) throw new Error(`unknown flag ${arg}`);
        positional.push(arg);
    }
  }
  const [command, host] = positional;
  if (command === undefined) throw new Error('usage: gentle-mcp <setup|uninstall|status|context|tui> [claude|opencode] [--project DIR] [--config FILE] [--plugins-dir DIR] [--entrypoint FILE] [--register-engram] [--engram-bin TEMPLATE] [--skip-engram-plugin] [--register-codegraph] [--codegraph-bin TEMPLATE] [--register-context7] [--context7-url URL] [--dry-run] [--max-tasks N] [--json]');
  return { command, host, flags };
}

function requireHost(host: string | undefined): SetupHost {
  if (host === 'claude' || host === 'opencode') return host;
  throw new Error(`expected host claude|opencode, got ${host ?? '(none)'}`);
}

async function main(): Promise<void> {
  const { command, host, flags } = parseFlags(process.argv.slice(2));
  const projectPath = resolve(flags.project ?? process.cwd());
  const entrypoint = resolve(flags.entrypoint ?? join(dirname(fileURLToPath(import.meta.url)), 'index.js'));
  const opts: SetupOptions = {
    projectPath,
    configPath: flags.config,
    pluginsDir: flags.pluginsDir,
    entrypoint,
    dryRun: flags.dryRun,
  };

  if (command === 'setup' || command === 'uninstall') {
    const kind = requireHost(host);
    if (command === 'setup') {
      // --engram-bin implies registration. Resolution/parsing happens here,
      // before setupHost touches anything, so a missing binary fails clean.
      const registerEngram = flags.registerEngram || flags.engramBin !== undefined;
      if (registerEngram) {
        opts.registerEngram = true;
        if (flags.skipEngramPlugin) opts.engramPluginSetup = false;
        opts.engramCommand = flags.engramBin !== undefined ? parseCommandTemplate(flags.engramBin) : defaultEngramCommand();
        if (opts.engramCommand.length === 0) throw new Error('invalid --engram-bin template: empty command');
      }
      const registerCodegraph = flags.registerCodegraph || flags.codegraphBin !== undefined;
      if (registerCodegraph) {
        opts.registerCodegraph = true;
        opts.codegraphCommand = flags.codegraphBin !== undefined ? parseCommandTemplate(flags.codegraphBin, '--codegraph-bin') : defaultCodegraphCommand();
        if (opts.codegraphCommand.length === 0) throw new Error('invalid --codegraph-bin template: empty command');
      }
      if (flags.registerContext7 || flags.context7Url !== undefined) {
        opts.registerContext7 = true;
        if (flags.context7Url !== undefined) opts.context7Url = flags.context7Url;
      }
    }
    const result = command === 'setup' ? await setupHost(kind, opts) : await uninstallHost(kind, opts);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  if (command === 'context') {
    let maxTasks: number | undefined;
    if (flags.maxTasks !== undefined) {
      maxTasks = Number(flags.maxTasks);
      if (!Number.isInteger(maxTasks) || maxTasks < 0) {
        throw new Error(`--max-tasks must be a non-negative integer, got ${JSON.stringify(flags.maxTasks)}`);
      }
    }
    const { context, text } = buildContext(new JsonStateStore(), defaultCatalogLoader, {
      projectRoot: projectPath,
      maxTasks,
    });
    if (flags.json) {
      process.stdout.write(`${JSON.stringify({ ok: true, context, text }, null, 2)}\n`);
    } else {
      process.stdout.write(text.endsWith('\n') ? text : `${text}\n`);
    }
    return;
  }
  if (command === 'tui') {
    // Loaded here, never at module top level: the Ink UI must stay out of the
    // MCP server path and its bundle.
    const { runTui } = await import('./tui/run.js');
    process.exitCode = await runTui();
    return;
  }
  if (command === 'status') {
    const state = new JsonStateStore().load(projectPath);
    const summary = state === null
      ? { initialized: false, projectPath }
      : {
          initialized: true,
          projectPath: state.project.rootPath,
          name: state.project.name,
          createdAt: state.createdAt,
          setups: state.setups,
        };
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    return;
  }
  throw new Error(`unknown command ${command} (expected setup|uninstall|status|context|tui)`);
}

main().catch((error: unknown) => {
  console.error(`gentle-mcp: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
