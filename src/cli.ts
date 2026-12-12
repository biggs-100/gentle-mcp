#!/usr/bin/env node
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { JsonStateStore } from './adapters/json-state-store.js';
import { setupHost, uninstallHost, type SetupHost, type SetupOptions } from './server/setup.js';

interface Flags {
  project?: string;
  config?: string;
  pluginsDir?: string;
  entrypoint?: string;
  dryRun: boolean;
}

function parseFlags(args: string[]): { command: string; host?: string; flags: Flags } {
  const flags: Flags = { dryRun: false };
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
      default:
        if (arg.startsWith('--')) throw new Error(`unknown flag ${arg}`);
        positional.push(arg);
    }
  }
  const [command, host] = positional;
  if (command === undefined) throw new Error('usage: gentle-mcp <setup|uninstall|status> [claude|opencode] [--project DIR] [--config FILE] [--plugins-dir DIR] [--entrypoint FILE] [--dry-run]');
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
    const result = command === 'setup' ? await setupHost(kind, opts) : await uninstallHost(kind, opts);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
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
  throw new Error(`unknown command ${command} (expected setup|uninstall|status)`);
}

main().catch((error: unknown) => {
  console.error(`gentle-mcp: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
