#!/usr/bin/env node
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { JsonStateStore } from './adapters/json-state-store.js';
import { buildContextText } from './server/context.js';
import { createReviewService, type ReviewCoverage } from './server/review.js';
import {
  defaultCodegraphCommand,
  defaultEngramCommand,
  setupHost,
  uninstallHost,
  type SetupHost,
  type SetupOptions,
} from './server/setup.js';
import { summarizeStatus } from './server/status.js';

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
  base?: string;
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

/** A parse failure that still knows which verb was read before it threw. */
function usageError(error: unknown, command: string | undefined): Error {
  const wrapped = error instanceof Error ? error : new Error(String(error));
  return Object.assign(wrapped, { command });
}

function parseFlags(args: string[]): { command: string; host?: string; flags: Flags } {
  const flags: Flags = { dryRun: false, json: false, registerEngram: false, skipEngramPlugin: false, registerCodegraph: false, registerContext7: false };
  const positional: string[] = [];
  try {
    parseArgs(args, flags, positional);
  } catch (error) {
    throw usageError(error, positional[0]);
  }
  const [command, host] = positional;
  if (command === undefined) throw new Error('usage: gentle-mcp <setup|uninstall|status|context|tui|gate> [claude|opencode] [--project DIR] [--config FILE] [--plugins-dir DIR] [--entrypoint FILE] [--register-engram] [--engram-bin TEMPLATE] [--skip-engram-plugin] [--register-codegraph] [--codegraph-bin TEMPLATE] [--register-context7] [--context7-url URL] [--base REF] [--dry-run] [--max-tasks N] [--json]');
  return { command, host, flags };
}

function parseArgs(args: string[], flags: Flags, positional: string[]): void {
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
      case '--base':
        flags.base = value();
        // '' is captureDiff's stored unborn-HEAD label, not a ref: forwarding it
        // would silently capture a different diff than the human asked for. A
        // hook or CI job must never read that as "the base was honored".
        if (flags.base.trim().length === 0) throw new Error('--base requires a non-empty ref');
        break;
      default:
        if (arg.startsWith('--')) throw new Error(`unknown flag ${arg}`);
        positional.push(arg);
    }
  }
}

function requireHost(host: string | undefined): SetupHost {
  if (host === 'claude' || host === 'opencode') return host;
  throw new Error(`expected host claude|opencode, got ${host ?? '(none)'}`);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  let parsed: { command: string; host?: string; flags: Flags };
  try {
    parsed = parseFlags(argv);
  } catch (error) {
    // A gate invocation that cannot even parse is a usage error: hooks and CI
    // rely on exit 2 (error) being distinct from 1 (not covered). The verb is
    // the one parseFlags already read before throwing, never a re-scan.
    if ((error as { command?: string }).command !== 'gate') throw error;
    console.error(`gentle-mcp: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 2;
    return;
  }
  const { command, host, flags } = parsed;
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
    const { context, text } = buildContextText({ projectRoot: projectPath, maxTasks: flags.maxTasks });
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
    process.exitCode = await runTui({ projectPath, entrypoint });
    return;
  }
  if (command === 'status') {
    const summary = summarizeStatus(new JsonStateStore(), projectPath);
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    return;
  }
  if (command === 'gate') {
    // One implementation, no duplicated matching: the gate is the same
    // coverage check the review_coverage MCP tool answers with.
    let coverage: ReviewCoverage;
    try {
      coverage = await createReviewService(new JsonStateStore()).coverage(projectPath, { baseRef: flags.base });
    } catch (error) {
      console.error(`gentle-mcp: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 2;
      return;
    }
    if (flags.json) {
      process.stdout.write(`${JSON.stringify(coverage, null, 2)}\n`);
    } else if (coverage.covered) {
      const receipt = coverage.receiptId !== undefined ? `receipt ${coverage.receiptId}, ` : '';
      process.stdout.write(`covered by ${coverage.reviewId} (${receipt}lineage ${coverage.lineageId})\n`);
    } else {
      process.stdout.write('not covered: this diff has no approved receipt\n');
      process.stdout.write('run a review, or check out the approved change\n');
    }
    process.exitCode = coverage.covered ? 0 : 1;
    return;
  }
  throw new Error(`unknown command ${command} (expected setup|uninstall|status|context|tui|gate)`);
}

main().catch((error: unknown) => {
  console.error(`gentle-mcp: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});

