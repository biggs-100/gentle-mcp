import { render } from 'ink';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';

import { JsonStateStore } from '../adapters/json-state-store.js';
import { loadComponentCatalog } from '../adapters/component-catalog.js';
import { buildContextText } from '../server/context.js';
import { createReviewService } from '../server/review.js';
import { summarizeStatus } from '../server/status.js';
import { createTaskService } from '../server/tasks.js';
import {
  defaultCodegraphCommand,
  defaultEngramCommand,
  deleteBackup,
  listBackups,
  repoRootDir,
  restoreBackup,
  setBackupPinned,
  setupHost,
  uninstallHost,
  type SetupOptions,
} from '../server/setup.js';
import { VERSION } from '../version.js';
import { TuiApp, type SetupDraft, type SetupHostChoice } from './app.js';

/**
 * Build the SetupOptions for one TUI request: exactly what the CLI builds
 * from its flags (same defaults, same preflight order), so the TUI and
 * `gentle-mcp setup <host>` register the same thing.
 *
 * Exported for the TUI test: the mapping from the draft to the setup options
 * (including `componentSelection`) is the seam the CLI parity is judged on.
 */
export function optionsForDraft(draft: SetupDraft, projectPath: string, entrypoint: string): SetupOptions {
  const opts: SetupOptions = {
    projectPath,
    entrypoint,
    dryRun: draft.dryRun,
  };
  // Each default resolves the binary on PATH and throws before any write when
  // it is missing, so the done screen shows the same clean error the CLI prints.
  if (draft.engram) {
    opts.registerEngram = true;
    opts.engramCommand = defaultEngramCommand();
  }
  if (draft.codegraph) {
    opts.registerCodegraph = true;
    opts.codegraphCommand = defaultCodegraphCommand();
  }
  if (draft.context7) opts.registerContext7 = true;
  // The picker's selection narrows the shipped catalog; an empty selection is
  // the default (every shipped skill), exactly what an omitted option means.
  if (draft.components.length > 0) opts.componentSelection = draft.components;
  return opts;
}

/** The pieces `runTui` touches from the outside world; tests swap them. */
export interface RunTuiDeps {
  stdin?: NodeJS.ReadStream;
  stdout?: NodeJS.WriteStream;
  render?: typeof render;
  /** Project the actions target; defaults to the current directory. */
  projectPath?: string;
  /** Server entrypoint the setup registers; defaults to this build's dist/index.js. */
  entrypoint?: string;
  /** Runs one setup request; defaults to `setupHost` with the CLI's options. */
  runSetup?: (draft: SetupDraft) => Promise<unknown>;
  /** Loads the status summary; defaults to the `status` command's own summary. */
  runStatus?: () => unknown;
  /** Loads the context text; defaults to the `context` command's own text. */
  runContext?: () => unknown;
  /** Loads the tasks view data; defaults to the task service's list+get payloads on this project. */
  runTasks?: () => unknown;
  /** Loads the reviews view data; defaults to the review service's list+get payloads on this project. */
  runReviews?: () => unknown;
  /** Loads the shipped component catalog; defaults to the adapter loader over `<repo>/skills`. */
  runComponents?: () => unknown;
  /** Runs one uninstall request; defaults to `uninstallHost` with the CLI's options. */
  runUninstall?: (host: SetupHostChoice) => Promise<unknown>;
  /** Loads one host's managed backups; defaults to `listBackups` on this project. */
  runListBackups?: (host: SetupHostChoice) => unknown;
  /** Restores one managed backup; defaults to `restoreBackup` (never a dry run) on this project. */
  runRestoreBackup?: (host: SetupHostChoice, backupId: string) => Promise<unknown>;
  /** Deletes one managed backup; defaults to `deleteBackup` on this project. */
  runDeleteBackup?: (host: SetupHostChoice, backupId: string) => Promise<unknown>;
  /** Pins or unpins one managed backup; defaults to `setBackupPinned` on this project. */
  runSetBackupPinned?: (host: SetupHostChoice, backupId: string, pinned: boolean) => Promise<unknown>;
}

/**
 * Run the interactive shell. Returns the process exit code: the TUI needs a
 * real terminal on both ends, so piped stdin/stdout gets a one-line refusal.
 * `createElement` instead of JSX keeps this file a plain `.ts`; the injected
 * deps keep the terminal branch testable without a real terminal.
 */
export async function runTui({
  stdin = process.stdin,
  stdout = process.stdout,
  render: renderApp = render,
  projectPath = process.cwd(),
  entrypoint = join(dirname(fileURLToPath(import.meta.url)), '..', 'index.js'),
  // async on purpose: a synchronous throw from the option builders becomes a
  // rejection the TUI renders, never an uncaught crash.
  runSetup = async (draft) => setupHost(draft.host ?? 'claude', optionsForDraft(draft, projectPath, entrypoint)),
  runStatus = () => summarizeStatus(new JsonStateStore(), projectPath),
  // The same helper the CLI branch calls, so the screen shows exactly the
  // text `gentle-mcp context` prints (no flags: the TUI has no --max-tasks).
  runContext = () => buildContextText({ projectRoot: projectPath }),
  // Read-only work visibility (ADR 0045): map the EXISTING task/review
  // services' list+get results to plain view data at this seam. List gives
  // the rows (and revision/evidence counts); get gives the detail the list
  // summary does not carry (evidence entries, findings). No new service
  // method, no mutation: a get that throws fails the whole load and the
  // screen shows its error panel.
  runTasks = () => {
    const service = createTaskService(new JsonStateStore());
    return service.list(projectPath).map((summary) => {
      const task = service.get(projectPath, summary.id);
      return {
        id: task.id,
        title: task.title,
        ...(task.requirement !== undefined ? { requirement: task.requirement } : {}),
        status: task.status,
        evidence: task.evidence.map((entry) => ({
          kind: entry.kind,
          ref: entry.ref,
          ...(entry.summary !== undefined ? { summary: entry.summary } : {}),
          sha256: entry.sha256,
          recordedAt: entry.recordedAt,
        })),
        evidenceCount: task.evidence.length,
        createdAt: task.createdAt,
        updatedAt: task.updatedAt,
        ...(task.lastReason !== undefined ? { lastReason: task.lastReason } : {}),
      };
    });
  },
  runReviews = () => {
    const service = createReviewService(new JsonStateStore());
    return service.list(projectPath).map((summary) => {
      const review = service.get(projectPath, summary.id);
      return {
        id: review.id,
        status: review.status,
        ...(review.verdict !== undefined ? { verdict: review.verdict } : {}),
        ...(review.risk !== undefined ? { riskTier: review.risk.tier } : {}),
        revision: summary.revision,
        evidenceCount: review.evidence.length,
        findingsCount: review.findings.length,
        findings: review.findings.map((finding) => ({
          severity: finding.severity,
          lens: finding.lens,
          ...(finding.path !== undefined ? { path: finding.path } : {}),
          ...(finding.line !== undefined ? { line: finding.line } : {}),
          message: finding.message,
          ...(finding.refutedBy !== undefined ? { refuted: true, refutedBy: finding.refutedBy } : {}),
          ...(finding.addressedBy !== undefined ? { addressedBy: finding.addressedBy } : {}),
        })),
      };
    });
  },
  // The same shipped catalog the CLI reads for --component: the repository
  // root two levels up from this built file, with skills/ under it.
  runComponents = () => {
    const repoRoot = repoRootDir();
    return loadComponentCatalog({
      skillsRoot: join(repoRoot, 'skills'),
      personasRoot: join(repoRoot, 'personas'),
      subagentsRoot: join(repoRoot, 'subagents'),
      commandsRoot: join(repoRoot, 'commands'),
      rootDir: repoRoot,
    });
  },
  // Uninstall takes the same options the CLI builds for its branch: the
  // project and entrypoint, with config and plugins dir left to their defaults.
  runUninstall = async (host) => uninstallHost(host, { projectPath, entrypoint, dryRun: false }),
  // Backups take the same options the CLI `backup` branch builds when no
  // config/plugins/backups-dir flags are given: just the project path, with
  // every root left to its per-host default. Restore is never a dry run here.
  runListBackups = (host) => listBackups(host, { projectPath }),
  runRestoreBackup = async (host, backupId) => restoreBackup(host, { projectPath, backupId, dryRun: false }),
  runDeleteBackup = async (host, backupId) => deleteBackup(host, { projectPath, backupId }),
  runSetBackupPinned = async (host, backupId, pinned) => setBackupPinned(host, { projectPath, backupId, pinned }),
}: RunTuiDeps = {}): Promise<number> {
  if (!stdin.isTTY || !stdout.isTTY) {
    process.stderr.write('gentle-mcp: the TUI needs an interactive terminal; use the setup flags instead\n');
    return 1;
  }
  // Ink 8's render instance exposes `unmount`, not `exit` (that lives in
  // `useApp()` inside the component, which already handles q/Esc): unmounting
  // from `onExit` makes the Exit menu item settle `waitUntilExit` the same way.
  const app = renderApp(
    createElement(TuiApp, {
      version: VERSION,
      onExit: () => app.unmount(),
      projectPath,
      entrypoint,
      runSetup,
      runStatus,
      runContext,
      runTasks,
      runReviews,
      runComponents,
      runUninstall,
      runListBackups,
      runRestoreBackup,
      runDeleteBackup,
      runSetBackupPinned,
    }),
    { stdin, stdout },
  );
  await app.waitUntilExit();
  return 0;
}
