import { render } from 'ink';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';

import { JsonStateStore } from '../adapters/json-state-store.js';
import { buildContextText } from '../server/context.js';
import { summarizeStatus } from '../server/status.js';
import {
  defaultCodegraphCommand,
  defaultEngramCommand,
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
 */
function optionsForDraft(draft: SetupDraft, projectPath: string, entrypoint: string): SetupOptions {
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
  /** Runs one uninstall request; defaults to `uninstallHost` with the CLI's options. */
  runUninstall?: (host: SetupHostChoice) => Promise<unknown>;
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
  // Uninstall takes the same options the CLI builds for its branch: the
  // project and entrypoint, with config and plugins dir left to their defaults.
  runUninstall = async (host) => uninstallHost(host, { projectPath, entrypoint, dryRun: false }),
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
      runUninstall,
    }),
    { stdin, stdout },
  );
  await app.waitUntilExit();
  return 0;
}
