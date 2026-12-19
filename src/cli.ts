#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { JsonStateStore } from './adapters/json-state-store.js';
import { FileReviewObjectStore } from './adapters/review-object-store.js';
import { parseComponentId, parsePresetId } from './domain/component-catalog.js';
import type { HostKind } from './domain/project-state.js';
import { buildContextText } from './server/context.js';
import { diagnoseState, formatDoctorReport, readStoredPatch, repairState } from './server/doctor.js';
import { exportReviewBundle, importReviewBundle } from './server/review-bundle.js';
import { createReviewService, type ReviewCoverage } from './server/review.js';
import {
  HOST_ADAPTERS,
  defaultCodegraphCommand,
  defaultEngramCommand,
  deleteBackup,
  generateSkillRegistry,
  listBackups,
  restoreBackup,
  setBackupPinned,
  setupHost,
  uninstallHost,
  type BackupServiceOptions,
  type SetupOptions,
} from './server/setup.js';
import { summarizeStatus } from './server/status.js';
import { formatSyncReport, syncAllHosts, syncHost, type SyncOptions } from './server/sync.js';
import { createUpdateService } from './server/update.js';

/** Valid host ids, derived from the adapter registry (ADR 0043/0044). */
const HOST_ID_LIST = Object.keys(HOST_ADAPTERS);
const HOST_IDS = HOST_ID_LIST.join('|');

/** The delivery gates a hook or CI job names, mirroring gentle-ai (ADR 0019). */
const GATE_NAMES = ['post-apply', 'pre-commit', 'pre-push', 'pre-pr', 'release'] as const;
type GateName = (typeof GATE_NAMES)[number];
/** Gates that compare against a long-lived ref, so a base is mandatory. */
const GATES_REQUIRING_BASE: readonly GateName[] = ['pre-push', 'pre-pr', 'release'];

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
  gate?: GateName;
  scope?: string;
  hostFlag?: string;
  backupId?: string;
  backupsDir?: string;
  /** Repeatable `--component <id>` tokens for a selected setup (feature 0078). */
  components?: string[];
  /** Repeatable `--preset <id>` tokens expanded into components for setup (feature 0082). */
  presets?: string[];
  channel?: string;
  force: boolean;
  applyUpdate: boolean;
  json: boolean;
  dryRun: boolean;
  /** `doctor --repair`: back up the state file and quarantine invalid reviews. */
  repair: boolean;
  /** `doctor --patch <review-id-or-diffSha256>`: print the stored patch bytes. */
  patch?: string;
  /** `export --out FILE`: write the bundle to this user-named path. */
  out?: string;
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
  const flags: Flags = { dryRun: false, json: false, force: false, applyUpdate: false, repair: false, registerEngram: false, skipEngramPlugin: false, registerCodegraph: false, registerContext7: false };
  const positional: string[] = [];
  try {
    parseArgs(args, flags, positional);
  } catch (error) {
    throw usageError(error, positional[0]);
  }
  const [command, host] = positional;
  if (command === undefined) throw new Error(`usage: gentle-mcp <setup|uninstall|status|context|tui|gate|review-mode|backup|update|skills|sync> [${HOST_IDS}|status|enable|disable|list|restore|delete|pin|unpin|registry] [--project DIR] [--config FILE] [--plugins-dir DIR] [--backups-dir DIR] [--host ${HOST_IDS}] [--id BACKUP_ID] [--entrypoint FILE] [--register-engram] [--engram-bin TEMPLATE] [--skip-engram-plugin] [--register-codegraph] [--codegraph-bin TEMPLATE] [--register-context7] [--context7-url URL] [--base REF] [--gate post-apply|pre-commit|pre-push|pre-pr|release] [--scope global|clone] [--channel latest|beta] [--force] [--apply] [--dry-run] [--max-tasks N] [--json]`);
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
      case '--gate': {
        const name = value();
        if (!(GATE_NAMES as readonly string[]).includes(name)) {
          throw new Error(`expected --gate ${GATE_NAMES.join('|')}, got ${name}`);
        }
        flags.gate = name as GateName;
        break;
      }
      case '--scope':
        flags.scope = value();
        break;
      case '--host':
        flags.hostFlag = value();
        break;
      case '--id':
        flags.backupId = value();
        break;
      case '--backups-dir':
        flags.backupsDir = value();
        break;
      case '--component':
        (flags.components ??= []).push(value());
        break;
      case '--preset':
        (flags.presets ??= []).push(value());
        break;
      case '--channel':
        flags.channel = value();
        break;
      case '--force':
        flags.force = true;
        break;
      case '--apply':
        flags.applyUpdate = true;
        break;
      case '--repair':
        flags.repair = true;
        break;
      case '--patch':
        flags.patch = value();
        break;
      case '--out':
        flags.out = value();
        break;
      default:
        if (arg.startsWith('--')) throw new Error(`unknown flag ${arg}`);
        positional.push(arg);
    }
  }
}

function requireHost(host: string | undefined): HostKind {
  // Valid host ids derive from the adapter registry (ADR 0043/0044):
  // registering a host makes it valid here with no second edit site.
  if (host !== undefined && HOST_ID_LIST.includes(host)) return host as HostKind;
  throw new Error(`expected host ${HOST_IDS}, got ${host ?? '(none)'}`);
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
  // --repair is a doctor-only switch: naming the verb keeps a stray flag from
  // silently doing nothing on another command.
  if (flags.repair && command !== 'doctor') {
    throw new Error('--repair applies to the doctor verb: run gentle-mcp doctor --repair');
  }
  // --patch is doctor-only too: it prints the stored patch bytes for one
  // review id or diff digest, so a stray flag elsewhere must not be ignored.
  if (flags.patch !== undefined && command !== 'doctor') {
    throw new Error('--patch applies to the doctor verb: run gentle-mcp doctor --patch <review-id-or-diffSha256>');
  }
  const projectPath = resolve(flags.project ?? process.cwd());
  const entrypoint = resolve(flags.entrypoint ?? join(dirname(fileURLToPath(import.meta.url)), 'index.js'));
  const opts: SetupOptions = {
    projectPath,
    configPath: flags.config,
    pluginsDir: flags.pluginsDir,
    entrypoint,
    dryRun: flags.dryRun,
    ...(flags.backupsDir !== undefined ? { backupsDir: flags.backupsDir } : {}),
  };

  if (command === 'setup' || command === 'uninstall') {
    const kind = requireHost(host);
    // Each token goes through the domain id constructor first: an unknown kind
    // is refused by the same typed error the catalog validation uses. Setup
    // reads it as a selection, uninstall as the components to remove.
    if (flags.components !== undefined) {
      opts.componentSelection = flags.components.map((token) => parseComponentId(token));
    }
    // A preset names what to install; removal is per component. Refusing it on
    // uninstall keeps the flag unambiguous, and the message names the runnable
    // setup continuation instead of leaving the operator with a dead end.
    if (flags.presets !== undefined) {
      if (command !== 'setup') {
        throw new Error('usage: gentle-mcp setup <host> --preset <id> expands a shipped preset into components');
      }
      opts.presetSelection = flags.presets.map((token) => parsePresetId(token));
    }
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
  if (command === 'sync') {
    // `sync [<host>] [--dry-run] [--json]`: with a host, reconcile that host;
    // without, every host that has a setup record, each in its own transaction.
    const syncOpts: SyncOptions = {
      projectPath,
      entrypoint,
      dryRun: flags.dryRun,
      ...(flags.config !== undefined ? { configPath: flags.config } : {}),
      ...(flags.pluginsDir !== undefined ? { pluginsDir: flags.pluginsDir } : {}),
      ...(flags.backupsDir !== undefined ? { backupsDir: flags.backupsDir } : {}),
    };
    const reports = host === undefined ? await syncAllHosts(syncOpts) : [await syncHost(requireHost(host), syncOpts)];
    if (flags.json) {
      process.stdout.write(`${JSON.stringify(host === undefined ? reports : reports[0], null, 2)}\n`);
    } else {
      for (const report of reports) process.stdout.write(formatSyncReport(report));
    }
    if (reports.some((report) => report.error !== undefined)) process.exitCode = 1;
    return;
  }
  if (command === 'skills') {
    // `skills registry [--project DIR] [--json]`: explicit refresh of the
    // generated `.atl/skill-registry.md` index (ADR 0044). A refused
    // generation (hand-written, markerless file) still prints its result
    // but exits 1, so scripts never read a refusal as success.
    if (host !== 'registry') {
      throw new Error(`expected skills action registry, got ${host ?? '(none)'}`);
    }
    const result = generateSkillRegistry(projectPath);
    if (flags.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else if (result.status === 'refused') {
      process.stdout.write(`skill registry refused: ${result.reason ?? result.registryPath}\n`);
    } else {
      process.stdout.write(`skill registry ${result.status}: ${result.registryPath} (${result.skillCount} skills)\n`);
    }
    if (result.status === 'refused') process.exitCode = 1;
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
    // Passive update advisory (ADR 0041): cache-derived only, never
    // fetched here. This verb's established contract is JSON in both
    // modes, so the advisory rides as a structural field (omitted when
    // no cache exists) instead of a human line after the JSON.
    let update: ReturnType<ReturnType<typeof createUpdateService>['cachedAdvisory']>;
    try {
      update = createUpdateService().cachedAdvisory();
    } catch {
      update = null;
    }
    const withUpdate = update === null ? summary : { ...summary, update };
    process.stdout.write(`${JSON.stringify(withUpdate, null, 2)}\n`);
    return;
  }
  if (command === 'update') {
    const updates = createUpdateService();
    const channelInput = flags.channel !== undefined ? { channel: flags.channel } : {};
    if (flags.applyUpdate) {
      // The one mutating path (ADR 0041): invalid channel, a failed
      // fetch, a missing npm-cli.js, or a non-zero install all throw and
      // exit 1 through main's catch, like sibling verbs.
      const result = await updates.applyUpdate(channelInput);
      if (flags.json) {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        process.stdout.write(`installed ${result.targetVersion} (${result.appliedTag})\n`);
        process.stdout.write(`${result.message}\n`);
      }
      return;
    }
    const result = await updates.checkForUpdate({ ...channelInput, force: flags.force });
    if (flags.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else if (result.status === 'update-available') {
      process.stdout.write(
        `update available: ${result.currentVersion} -> ${result.latestVersion} (channel ${result.channel}, checked ${result.checkedAt}${result.fromCache ? ', from cache' : ''})\n`,
      );
    } else if (result.status === 'up-to-date') {
      process.stdout.write(
        `up to date: ${result.currentVersion} (channel ${result.channel}, checked ${result.checkedAt}${result.fromCache ? ', from cache' : ''})\n`,
      );
    } else if (result.status === 'misconfigured') {
      process.stdout.write(`update check misconfigured: ${result.error}\n`);
    } else if (result.status === 'unavailable') {
      const lastKnown =
        result.lastKnown !== undefined
          ? `; last known ${result.lastKnown.latestVersion} checked ${result.lastKnown.checkedAt}`
          : '';
      process.stdout.write(`update check unavailable: ${result.error}${lastKnown}\n`);
    }
    // An explicit invocation that could not answer fails loudly; the
    // result above is still printed for --json consumers.
    if (result.status === 'unavailable' || result.status === 'misconfigured') process.exitCode = 1;
    return;
  }
  if (command === 'review-mode') {
    // The second positional is the action. Writes are CLI-only (ADR 0016):
    // the operator surface is the one place an agent-callable enable can
    // never undo a standing opt-out unbidden.
    const action = host;
    if (action !== 'status' && action !== 'enable' && action !== 'disable') {
      throw new Error(`expected review-mode action status|enable|disable, got ${action ?? '(none)'}`);
    }
    const scope = flags.scope ?? 'clone';
    if (scope !== 'global' && scope !== 'clone') {
      throw new Error(`expected --scope global|clone, got ${flags.scope}`);
    }
    const reviews = createReviewService(new JsonStateStore());
    const status =
      action === 'status'
        ? reviews.mode(projectPath)
        : reviews.setMode(projectPath, scope, action === 'enable' ? 'on' : 'off');
    if (flags.json) {
      process.stdout.write(`${JSON.stringify(status, null, 2)}\n`);
    } else {
      process.stdout.write(`receipt-driven development: ${status.effective} (decided by ${status.source})\n`);
      process.stdout.write(`global: ${status.global}\n`);
      process.stdout.write(`clone: ${status.clone}\n`);
    }
    return;
  }
  if (command === 'doctor') {
    // Diagnose is read-only; --repair is the explicit write that backs the
    // state file up before quarantining only schema-invalid review entries.
    // --dry-run is honored on that one writing path, as on every other verb
    // that mutates: it diagnoses and reports, and writes nothing.
    const store = new JsonStateStore();
    // --patch is a plain byte output (never JSON): resolve the id or digest to
    // the stored patch and print it verbatim; refusals go to stderr.
    if (flags.patch !== undefined) {
      const bytes = readStoredPatch(projectPath, store, new FileReviewObjectStore(), flags.patch);
      process.stdout.write(bytes);
      return;
    }
    const dryRun = flags.repair && flags.dryRun;
    const report = flags.repair && !dryRun ? repairState(projectPath, store, new Date()) : diagnoseState(projectPath, store);
    if (flags.json) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      process.stdout.write(formatDoctorReport(report, { dryRun }));
    }
    const hasProblems =
      !report.jsonValid ||
      !report.stateValid ||
      report.invalidReviews > 0 ||
      report.objects.corrupted.length > 0 ||
      report.objects.unreadable.length > 0 ||
      report.objects.error !== undefined ||
      report.objects.fallback !== undefined ||
      report.reviews.some((review) => review.evidenceValid === false);
    process.exitCode = report.repaired !== undefined || !hasProblems ? 0 : 1;
    return;
  }
  if (command === 'export') {
    // `export <review-id> [--project DIR] [--out FILE] [--json]`: one review's
    // verified evidence as one portable bundle. The review id is the second
    // positional, like the host slot of every other verb.
    if (host === undefined) {
      throw new Error('usage: gentle-mcp export <review-id> [--project DIR] [--out FILE] [--json]');
    }
    const { bundle, json } = exportReviewBundle(projectPath, host, new Date());
    if (flags.out !== undefined) {
      // The human named this path explicitly, so it is theirs, not
      // project-derived: no confinement applies beyond their own choice.
      const outPath = resolve(flags.out);
      writeFileSync(outPath, json);
      if (flags.json) {
        process.stdout.write(`${JSON.stringify({ reviewId: bundle.review.id, digest: bundle.patch.digest, out: outPath }, null, 2)}\n`);
      } else {
        process.stdout.write(`exported review ${bundle.review.id} to ${outPath}\n`);
      }
      return;
    }
    if (flags.json) {
      process.stdout.write(`${JSON.stringify({ reviewId: bundle.review.id, digest: bundle.patch.digest }, null, 2)}\n`);
    } else {
      process.stdout.write(json);
    }
    return;
  }
  if (command === 'import') {
    // `import <file> [--project DIR] [--json]`: the file is verified whole
    // before the target project is touched at all.
    if (host === undefined) {
      throw new Error('usage: gentle-mcp import <file> [--project DIR] [--json]');
    }
    const file = resolve(host);
    let json: string;
    try {
      json = readFileSync(file, 'utf8');
    } catch (error) {
      throw new Error(
        `cannot read bundle ${file}: ${error instanceof Error ? error.message : String(error)}; run gentle-mcp export <review-id> in the source project`,
      );
    }
    const result = importReviewBundle(projectPath, json);
    if (flags.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      process.stdout.write(`imported review ${result.reviewId} (patch ${result.digest})\n`);
    }
    return;
  }
  if (command === 'gate') {
    // One implementation, no duplicated matching: the gate is the same
    // coverage check the review_coverage MCP tool answers with.
    const gateName: GateName = flags.gate ?? 'pre-commit';
    // pre-push, pre-pr and release compare against a long-lived ref: a bare
    // gate after committing would capture an empty diff and block approved
    // work, so the base is required there. post-apply and pre-commit judge
    // the working tree against its own tip and keep --base optional.
    if (GATES_REQUIRING_BASE.includes(gateName) && flags.base === undefined) {
      console.error(`gentle-mcp: gate ${gateName} requires --base <ref>`);
      process.exitCode = 2;
      return;
    }
    let coverage: ReviewCoverage;
    try {
      coverage = await createReviewService(new JsonStateStore()).coverage(projectPath, { baseRef: flags.base });
    } catch (error) {
      console.error(`gentle-mcp: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 2;
      return;
    }
    if (coverage.disabled) {
      // The user switched review mode off (ADR 0016): the gate is unmanaged
      // and exits 0 before the covered check, so a standing opt-out never
      // blocks delivery as if approval were merely missing.
      if (flags.json) {
        process.stdout.write(`${JSON.stringify({ ...coverage, gate: gateName }, null, 2)}\n`);
      } else {
        process.stdout.write(`gate ${gateName}: disabled/unmanaged: receipt-driven development is off\n`);
      }
      process.exitCode = 0;
      return;
    }
    if (flags.json) {
      process.stdout.write(`${JSON.stringify({ ...coverage, gate: gateName }, null, 2)}\n`);
    } else if (coverage.covered) {
      const receipt = coverage.receiptId !== undefined ? `receipt ${coverage.receiptId}, ` : '';
      process.stdout.write(`gate ${gateName}: covered by ${coverage.reviewId} (${receipt}lineage ${coverage.lineageId})\n`);
    } else {
      process.stdout.write(`gate ${gateName}: not covered: this diff has no approved receipt\n`);
      process.stdout.write('run a review, or check out the approved change\n');
    }
    process.exitCode = coverage.covered ? 0 : 1;
    return;
  }
  if (command === 'backup') {
    // `backup <list|restore|delete|pin|unpin> --host <${HOST_IDS}> [--id ID]`.
    // The host is a flag here, never the second positional (that slot names the
    // subcommand), and it is required: backups are per-host roots.
    const action = host;
    if (action !== 'list' && action !== 'restore' && action !== 'delete' && action !== 'pin' && action !== 'unpin') {
      throw new Error(`expected backup action list|restore|delete|pin|unpin, got ${action ?? '(none)'}`);
    }
    if (flags.hostFlag === undefined) {
      throw new Error(`backup requires --host <${HOST_IDS}>`);
    }
    const kind = requireHost(flags.hostFlag);
    const backupOpts: BackupServiceOptions = {
      projectPath,
      ...(flags.config !== undefined ? { configPath: flags.config } : {}),
      ...(flags.pluginsDir !== undefined ? { pluginsDir: flags.pluginsDir } : {}),
      ...(flags.backupsDir !== undefined ? { backupsDir: flags.backupsDir } : {}),
    };
    if (action === 'list') {
      const backups = await listBackups(kind, backupOpts);
      if (flags.json) {
        process.stdout.write(`${JSON.stringify(backups, null, 2)}\n`);
      } else if (backups.length === 0) {
        process.stdout.write(`no managed backups for host ${kind}\n`);
      } else {
        for (const backup of backups) {
          process.stdout.write(
            `${backup.id}  ${backup.createdAt}  ${backup.pinned ? 'pinned' : 'unpinned'}  ${backup.fileCount} file(s)\n`,
          );
        }
      }
      return;
    }
    if (flags.backupId === undefined && action !== 'restore') {
      throw new Error(`backup ${action} requires --id <backupId>`);
    }
    if (action === 'restore') {
      const result = await restoreBackup(kind, {
        ...backupOpts,
        ...(flags.backupId !== undefined ? { backupId: flags.backupId } : {}),
        dryRun: flags.dryRun,
      });
      if (flags.json) {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        process.stdout.write(
          `${result.dryRun ? 'would restore' : 'restored'} backup ${result.backupId} for host ${kind}: ` +
            `${result.restored.length} restored, ${result.removed.length} removed, ` +
            `${result.keptModified.length} kept-modified, ${result.alreadyAbsent.length} already-absent\n`,
        );
        if (result.ledgerProtection === 'unavailable') {
          process.stdout.write(
            `warning: ledger protection unavailable for host ${kind} (no setup record loaded from ${projectPath}); ` +
              'user-modified files cannot be preserved by this restore\n',
          );
        }
        for (const kept of result.keptModified) {
          process.stdout.write(`kept-modified (user bytes preserved): ${kept.path}\n`);
        }
      }
      return;
    }
    if (action === 'delete') {
      const result = await deleteBackup(kind, { ...backupOpts, backupId: flags.backupId! });
      if (flags.json) {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        process.stdout.write(`deleted backup ${result.backupId} for host ${kind}\n`);
      }
      return;
    }
    const pinned = action === 'pin';
    const result = await setBackupPinned(kind, { ...backupOpts, backupId: flags.backupId!, pinned });
    if (flags.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      process.stdout.write(`${pinned ? 'pinned' : 'unpinned'} backup ${result.id} for host ${kind}\n`);
    }
    return;
  }
  throw new Error(`unknown command ${command} (expected setup|uninstall|status|context|tui|gate|review-mode|backup|update|skills|sync)`);
}

main().catch((error: unknown) => {
  console.error(`gentle-mcp: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});

