import { render } from 'ink';
import { createElement } from 'react';

import { VERSION } from '../version.js';
import { TuiApp } from './app.js';

/** The pieces `runTui` touches from the outside world; tests swap them. */
export interface RunTuiDeps {
  stdin?: NodeJS.ReadStream;
  stdout?: NodeJS.WriteStream;
  render?: typeof render;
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
}: RunTuiDeps = {}): Promise<number> {
  if (!stdin.isTTY || !stdout.isTTY) {
    process.stderr.write('gentle-mcp: the TUI needs an interactive terminal; use the setup flags instead\n');
    return 1;
  }
  // Ink 8's render instance exposes `unmount`, not `exit` (that lives in
  // `useApp()` inside the component, which already handles q/Esc): unmounting
  // from `onExit` makes the Exit menu item settle `waitUntilExit` the same way.
  const app = renderApp(createElement(TuiApp, { version: VERSION, onExit: () => app.unmount() }), { stdin, stdout });
  await app.waitUntilExit();
  return 0;
}
