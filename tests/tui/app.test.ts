import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { render } from 'ink-testing-library';
import { createElement } from 'react';

import { TuiApp, type SetupDraft, type TuiAppProps } from '../../dist/tui/app.js';
import { runTui } from '../../dist/tui/run.js';

/**
 * Render the app and wait for its first frame. Returns the ink-testing-library
 * instance plus a `waitFor` bound to its latest committed frame.
 */
async function renderApp(props: Partial<Omit<TuiAppProps, 'version'>> = {}) {
  const instance = render(createElement(TuiApp, { version: '1.1.0', onExit: () => {}, ...props }));
  const lastFrame = () => instance.lastFrame() ?? '';
  // Ink parses input on its own stream events and commits frames asynchronously,
  // so poll the predicate instead of sleeping a fixed amount: fast when the frame
  // is already there, steady when the machine is slow.
  const waitFor = async (
    predicate: (frame: string) => boolean,
    { timeout = 1000 }: { timeout?: number } = {},
  ): Promise<string> => {
    const startedAt = Date.now();
    let frame = lastFrame();
    while (!predicate(frame)) {
      if (Date.now() - startedAt > timeout) {
        throw new Error(`timed out after ${timeout}ms waiting for the frame; last frame:\n${frame}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
      frame = lastFrame();
    }
    return frame;
  };
  await waitFor((frame) => frame.length > 0);
  return { ...instance, lastFrame, waitFor };
}

const pointerLine = (frame: string, label: string) =>
  frame.split('\n').find((line) => line.includes(label) && line.includes('❯'));

/** The shape setupHost returns on success; the done screen reads these fields. */
const FAKE_RESULT = {
  host: 'opencode',
  configPath: '/home/u/.config/opencode/opencode.json',
  entrypoint: '/work/dist/index.js',
  changed: true,
  dryRun: false,
  backupPath: '/home/u/.config/opencode/opencode.json.bak-2026',
  pluginPath: '/home/u/.config/opencode/plugins/gentle-mcp.ts',
  engramCommand: ['/usr/bin/engram', 'mcp'],
};

/** Enter the Setup flow from the menu and stop on the host picker. */
async function openHostPicker(stdin: { write: (data: string) => void }, waitFor: (predicate: (frame: string) => boolean) => Promise<string>) {
  stdin.write('\r');
  await waitFor((frame) => frame.includes('Claude Code') && frame.includes('OpenCode'));
}

/** From the host picker: pick the host and stop on the components screen. */
async function pickHost(
  stdin: { write: (data: string) => void },
  waitFor: (predicate: (frame: string) => boolean) => Promise<string>,
  host: 'Claude Code' | 'OpenCode',
) {
  if (host === 'OpenCode') {
    stdin.write('j');
    await waitFor((frame) => pointerLine(frame, 'OpenCode') !== undefined);
  }
  stdin.write('\r');
  await waitFor((frame) => frame.includes('Register Engram'));
}

describe('TUI app shell', () => {
  test('renders the header, the 5 menu items and the footer keys', async () => {
    const { lastFrame } = await renderApp();
    const frame = lastFrame();
    for (const label of ['Setup', 'Status', 'Context', 'Uninstall', 'Exit']) {
      assert.ok(frame.includes(label), `menu must render ${label}; frame:\n${frame}`);
    }
    assert.ok(frame.includes('gentle-mcp'), 'header must name the tool');
    assert.ok(frame.includes('1.1.0'), 'header must show the installed version');
    for (const key of ['enter', 'q', 'esc']) {
      assert.ok(frame.toLowerCase().includes(key), `footer must list the ${key} key; frame:\n${frame}`);
    }
  });

  test('down arrow moves the pointer from Setup to Status', async () => {
    const { stdin, waitFor } = await renderApp();
    stdin.write('\u001B[B');
    const frame = await waitFor((current) => pointerLine(current, 'Status') !== undefined);
    assert.equal(pointerLine(frame, 'Setup'), undefined, `pointer must leave Setup after down; frame:\n${frame}`);
  });

  test('up from Setup wraps around to Exit', async () => {
    const { stdin, waitFor } = await renderApp();
    stdin.write('\u001B[A');
    const frame = await waitFor((current) => pointerLine(current, 'Exit') !== undefined);
    assert.equal(pointerLine(frame, 'Setup'), undefined, `pointer must not be on Setup; frame:\n${frame}`);
  });

  test('k and j move the selection like the arrows', async () => {
    const { stdin, waitFor } = await renderApp();
    stdin.write('j');
    await waitFor((frame) => pointerLine(frame, 'Status') !== undefined);
    stdin.write('k');
    await waitFor((frame) => pointerLine(frame, 'Setup') !== undefined);
  });

  test('Enter on Exit calls onExit', async () => {
    let exits = 0;
    const { stdin, waitFor } = await renderApp({
      onExit: () => {
        exits += 1;
      },
    });
    // Wrap up from Setup to Exit, then Enter.
    stdin.write('\u001B[A');
    await waitFor((frame) => pointerLine(frame, 'Exit') !== undefined);
    stdin.write('\r');
    await waitFor(() => exits === 1);
    assert.equal(exits, 1);
  });

  test('q exits from the menu', async () => {
    let exits = 0;
    const { stdin, waitFor } = await renderApp({
      onExit: () => {
        exits += 1;
      },
    });
    stdin.write('q');
    await waitFor(() => exits === 1);
  });
});

describe('Setup flow', () => {
  test('menu -> host -> components -> review -> running -> done -> menu, calling runSetup once with the draft', async () => {
    const calls: SetupDraft[] = [];
    const { stdin, waitFor, lastFrame } = await renderApp({
      projectPath: '/work/project',
      entrypoint: '/work/dist/index.js',
      runSetup: async (draft) => {
        calls.push(draft);
        return FAKE_RESULT;
      },
    });

    await openHostPicker(stdin, waitFor);
    await pickHost(stdin, waitFor, 'OpenCode');

    // Space toggles the highlighted checkbox (Engram is the first row).
    stdin.write(' ');
    await waitFor((frame) => frame.includes('[x] Register Engram'));

    // Enter moves to the review screen, which shows the COMPLETE request.
    stdin.write('\r');
    const review = await waitFor((frame) => frame.includes('Host: OpenCode'));
    assert.ok(review.includes('Register Engram: yes'), `review must show the Engram toggle; frame:\n${review}`);
    assert.ok(review.includes('Register CodeGraph: no'), `review must show the CodeGraph toggle; frame:\n${review}`);
    assert.ok(review.includes('Project path: /work/project'), `review must show the project path; frame:\n${review}`);
    assert.ok(review.includes('Server entrypoint: /work/dist/index.js'), `review must show the entrypoint; frame:\n${review}`);
    assert.ok(review.includes('Dry run: no'), `review must show the dry-run toggle; frame:\n${review}`);
    assert.deepEqual(calls, [], 'nothing runs before the explicit confirm');

    // Enter on "Run setup" is the confirm.
    stdin.write('\r');
    const done = await waitFor((frame) => frame.includes('Setup complete'));
    assert.deepEqual(calls, [{ host: 'opencode', engram: true, codegraph: false, context7: false, dryRun: false }]);
    for (const line of [
      FAKE_RESULT.configPath,
      FAKE_RESULT.pluginPath,
      '/usr/bin/engram mcp',
      FAKE_RESULT.backupPath,
    ]) {
      assert.ok(done.includes(line), `done must list ${line}; frame:\n${done}`);
    }

    // Enter leaves the result and returns to the menu.
    stdin.write('\r');
    await waitFor((frame) => frame.includes('Uninstall'));
    assert.ok(lastFrame().includes('Setup'), 'the menu must be back');
  });

  test('a rejected runSetup shows the error and what to do next', async () => {
    const { stdin, waitFor } = await renderApp({
      runSetup: async () => {
        throw new Error('boom: config locked');
      },
    });
    await openHostPicker(stdin, waitFor);
    await pickHost(stdin, waitFor, 'Claude Code');
    stdin.write('\r');
    await waitFor((frame) => frame.includes('Run setup'));
    stdin.write('\r');

    const done = await waitFor((frame) => frame.includes('Setup failed'));
    assert.ok(done.includes('boom: config locked'), `done must show the error; frame:\n${done}`);
    assert.ok(done.includes('Fix the error above'), `done must show the hint; frame:\n${done}`);
  });

  test('a runSetup that throws synchronously still lands on the error screen', async () => {
    const { stdin, waitFor } = await renderApp({
      // A non-async throw, like defaultEngramCommand on a missing binary.
      runSetup: (() => {
        throw new Error('sync boom: engram not found');
      }) as unknown as () => Promise<unknown>,
    });
    await openHostPicker(stdin, waitFor);
    await pickHost(stdin, waitFor, 'Claude Code');
    stdin.write('\r');
    await waitFor((frame) => frame.includes('Run setup'));
    stdin.write('\r');

    const done = await waitFor((frame) => frame.includes('Setup failed'));
    assert.ok(done.includes('sync boom: engram not found'), `done must show the error; frame:\n${done}`);
  });

  test('keys are ignored while setup runs, and Enter on the result returns to the menu', async () => {
    let resolveSetup: (value: unknown) => void = () => {};
    const pending = new Promise<unknown>((resolve) => {
      resolveSetup = resolve;
    });
    let calls = 0;
    let exits = 0;
    const { stdin, waitFor, lastFrame } = await renderApp({
      onExit: () => {
        exits += 1;
      },
      runSetup: () => {
        calls += 1;
        return pending;
      },
    });
    await openHostPicker(stdin, waitFor);
    await pickHost(stdin, waitFor, 'Claude Code');
    stdin.write('\r');
    await waitFor((frame) => frame.includes('Run setup'));
    stdin.write('\r');
    await waitFor((frame) => frame.includes('Running setup for Claude Code'));

    // q and Esc would exit/go back anywhere else; while running they do nothing.
    stdin.write('q');
    stdin.write('\u001B');
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.ok(lastFrame().includes('Running setup'), `still running; frame:\n${lastFrame()}`);
    assert.equal(exits, 0, 'q must not exit while running');
    assert.equal(calls, 1, 'runSetup must run exactly once');

    resolveSetup({ host: 'claude', configPath: '/x/claude.json', dryRun: false });
    await waitFor((frame) => frame.includes('Setup complete'));
    stdin.write('\r');
    await waitFor((frame) => frame.includes('Uninstall'));
  });

  test('Esc goes back one screen: review -> components -> host', async () => {
    const { stdin, waitFor } = await renderApp();
    await openHostPicker(stdin, waitFor);
    await pickHost(stdin, waitFor, 'Claude Code');
    stdin.write('\r');
    await waitFor((frame) => frame.includes('Host: Claude Code'));

    stdin.write('\u001B');
    await waitFor((frame) => frame.includes('[ ] Register Engram'));
    stdin.write('\u001B');
    await waitFor((frame) => pointerLine(frame, 'Claude Code') !== undefined);
  });

  test('leaving the done screen clears the draft for the next setup', async () => {
    const { stdin, waitFor } = await renderApp({
      runSetup: async () => FAKE_RESULT,
    });
    await openHostPicker(stdin, waitFor);
    await pickHost(stdin, waitFor, 'OpenCode');
    stdin.write(' ');
    await waitFor((frame) => frame.includes('[x] Register Engram'));
    stdin.write('\r');
    await waitFor((frame) => frame.includes('Host: OpenCode'));
    stdin.write('\r');
    await waitFor((frame) => frame.includes('Setup complete'));
    stdin.write('\r');
    await waitFor((frame) => frame.includes('Uninstall'));

    // A fresh Setup starts from the defaults, not from the finished run.
    stdin.write('\r');
    await waitFor((frame) => pointerLine(frame, 'Claude Code') !== undefined);
    stdin.write('\r');
    await waitFor((frame) => frame.includes('[ ] Register Engram'));
  });
});

describe('Status screen', () => {
  const INITIALIZED_SUMMARY = {
    initialized: true,
    projectPath: '/work/project',
    name: 'project',
    createdAt: '2026-01-02T03:04:05.000Z',
    setups: {
      claude: { configPath: '/home/u/.claude.json', entrypoint: '/work/dist/index.js', registeredAt: '2026-01-02T03:04:05.000Z', engram: { command: ['/usr/bin/engram', 'mcp'], registeredAt: '2026-01-02T03:04:05.000Z' } },
      opencode: { configPath: '/home/u/.config/opencode/opencode.json', entrypoint: '/work/dist/index.js', registeredAt: '2026-01-02T03:04:05.000Z' },
    },
  };

  /** Move the menu pointer to Status and open it. */
  async function openStatus(stdin: { write: (data: string) => void }, waitFor: (predicate: (frame: string) => boolean) => Promise<string>) {
    stdin.write('j');
    await waitFor((frame) => pointerLine(frame, 'Status') !== undefined);
    stdin.write('\r');
  }

  test('an initialized project lists the path, the name and one line per setup, and r refreshes', async () => {
    let calls = 0;
    const { stdin, waitFor } = await renderApp({
      runStatus: () => {
        calls += 1;
        return INITIALIZED_SUMMARY;
      },
    });
    await openStatus(stdin, waitFor);
    const frame = await waitFor((current) => current.includes('Initialized: yes'));
    assert.ok(frame.includes('Project path: /work/project'), `status must show the project path; frame:\n${frame}`);
    assert.ok(frame.includes('Name: project'), `status must show the project name; frame:\n${frame}`);
    assert.ok(frame.includes('Created: 2026-01-02T03:04:05.000Z'), `status must show the creation date; frame:\n${frame}`);
    assert.ok(frame.includes('claude · gentle-mcp, engram'), `status must summarize the claude setup; frame:\n${frame}`);
    assert.ok(frame.includes('opencode · gentle-mcp'), `status must summarize the opencode setup; frame:\n${frame}`);
    assert.equal(calls, 1, 'opening the screen loads it once');

    stdin.write('r');
    await waitFor(() => calls === 2);
    assert.equal(calls, 2, 'r must re-run runStatus');
  });

  test('an uninitialized project shows the empty state', async () => {
    const { stdin, waitFor } = await renderApp({
      runStatus: () => ({ initialized: false, projectPath: '/work/empty' }),
    });
    await openStatus(stdin, waitFor);
    const frame = await waitFor((current) => current.includes('No project state in /work/empty'));
    assert.ok(frame.includes('Initialized: no'), `status must say the project is not initialized; frame:\n${frame}`);
  });

  test('a throwing runStatus shows the error with the retry hint, and r retries', async () => {
    let calls = 0;
    const { stdin, waitFor } = await renderApp({
      runStatus: () => {
        calls += 1;
        if (calls === 1) throw new Error('invalid state file');
        return INITIALIZED_SUMMARY;
      },
    });
    await openStatus(stdin, waitFor);
    const frame = await waitFor((current) => current.includes('invalid state file'));
    assert.ok(frame.includes('press r to retry'), `the error must hint that r retries; frame:\n${frame}`);
    stdin.write('r');
    await waitFor((current) => current.includes('Initialized: yes'));
    assert.equal(calls, 2, 'r must retry after an error');
  });

  test('Esc returns to the menu', async () => {
    const { stdin, waitFor } = await renderApp({ runStatus: () => INITIALIZED_SUMMARY });
    await openStatus(stdin, waitFor);
    await waitFor((current) => current.includes('Initialized: yes'));
    stdin.write('\u001B');
    await waitFor((current) => pointerLine(current, 'Status') !== undefined);
  });
});

describe('Context screen', () => {
  /** 25 logical lines, each unique, so a scroll offset is visible in the text. */
  const LONG_TEXT = Array.from({ length: 25 }, (_, index) => `line-${String(index + 1).padStart(2, '0')}`).join('\n');

  /** Move the menu pointer to Context and open it. */
  async function openContext(stdin: { write: (data: string) => void }, waitFor: (predicate: (frame: string) => boolean) => Promise<string>) {
    stdin.write('j');
    await waitFor((frame) => pointerLine(frame, 'Status') !== undefined);
    stdin.write('j');
    await waitFor((frame) => pointerLine(frame, 'Context') !== undefined);
    stdin.write('\r');
  }

  /** The content lines of the Context panel, with its border and padding stripped. */
  const contextLines = (frame: string) =>
    frame
      .split('\n')
      .filter((line) => line.startsWith('│'))
      .map((line) => line.replaceAll('│', '').trim());

  test('the menu lists Context between Status and Uninstall, and Enter opens it', async () => {
    let calls = 0;
    const { stdin, waitFor, lastFrame } = await renderApp({
      runContext: () => {
        calls += 1;
        return { text: 'a short context' };
      },
    });
    const menu = lastFrame().split('\n').map((line) => line.trim());
    const order = ['Setup', 'Status', 'Context', 'Uninstall', 'Exit'].map((label) =>
      menu.findIndex((line) => line.includes(label)),
    );
    assert.deepEqual(
      [...order].sort((a, b) => a - b),
      order,
      `menu order must be Setup, Status, Context, Uninstall, Exit; frame:\n${lastFrame()}`,
    );
    await openContext(stdin, waitFor);
    const frame = await waitFor((current) => current.includes('a short context'));
    assert.ok(frame.includes('Context'), `the Context panel must be titled; frame:\n${frame}`);
    assert.equal(calls, 1, 'opening the screen loads it once');
  });

  test('long text shows the first 20 lines, j scrolls one line, k scrolls back, and the header carries the range', async () => {
    const { stdin, waitFor } = await renderApp({ runContext: () => ({ text: LONG_TEXT }) });
    await openContext(stdin, waitFor);
    let frame = await waitFor((current) => current.includes('lines 1-20 of 25'));
    let lines = contextLines(frame);
    assert.ok(lines.includes('line-01'), `the first line must show; frame:\n${frame}`);
    assert.ok(lines.includes('line-20'), `the twentieth line must show; frame:\n${frame}`);
    assert.ok(!lines.includes('line-21'), `the twenty-first line must be hidden; frame:\n${frame}`);

    stdin.write('j');
    frame = await waitFor((current) => current.includes('lines 2-21 of 25'));
    lines = contextLines(frame);
    assert.ok(lines.includes('line-21'), `j must reveal the next line; frame:\n${frame}`);
    assert.ok(!lines.includes('line-01'), `j must drop the first line; frame:\n${frame}`);

    stdin.write('k');
    frame = await waitFor((current) => current.includes('lines 1-20 of 25'));
    lines = contextLines(frame);
    assert.ok(lines.includes('line-01'), `k must bring the first line back; frame:\n${frame}`);
    assert.ok(!lines.includes('line-21'), `k must hide the last line again; frame:\n${frame}`);
  });

  test('down at the end of the text stops on the last window instead of running past it', async () => {
    const { stdin, waitFor } = await renderApp({ runContext: () => ({ text: LONG_TEXT }) });
    await openContext(stdin, waitFor);
    await waitFor((current) => current.includes('lines 1-20 of 25'));
    for (let move = 0; move < 8; move++) stdin.write('j');
    const frame = await waitFor((current) => current.includes('lines 6-25 of 25'));
    assert.ok(contextLines(frame).includes('line-25'), `the last line must show; frame:\n${frame}`);
  });

  test('short text shows no range header', async () => {
    const { stdin, waitFor } = await renderApp({ runContext: () => ({ text: 'first\nsecond\nthird' }) });
    await openContext(stdin, waitFor);
    const frame = await waitFor((current) => current.includes('third'));
    assert.ok(frame.includes('second'), `every short line must show; frame:\n${frame}`);
    assert.ok(!/lines \d+-\d+ of \d+/.test(frame), `short text must carry no range header; frame:\n${frame}`);
  });

  test('empty text shows (no context)', async () => {
    const { stdin, waitFor } = await renderApp({ runContext: () => ({ text: '' }) });
    await openContext(stdin, waitFor);
    await waitFor((current) => current.includes('(no context)'));
  });

  test('a throwing runContext shows the error with the retry hint, and r retries', async () => {
    let calls = 0;
    const { stdin, waitFor } = await renderApp({
      runContext: () => {
        calls += 1;
        if (calls === 1) throw new Error('catalog unreadable');
        return { text: 'recovered context' };
      },
    });
    await openContext(stdin, waitFor);
    const errorFrame = await waitFor((current) => current.includes('catalog unreadable'));
    assert.ok(errorFrame.includes('Could not read the project context'), `the error needs a heading; frame:\n${errorFrame}`);
    assert.ok(errorFrame.includes('press r to retry'), `the error must hint that r retries; frame:\n${errorFrame}`);
    assert.ok(!errorFrame.includes('recovered context'), 'the failed load must not render stale text');
    stdin.write('r');
    await waitFor((current) => current.includes('recovered context'));
    assert.equal(calls, 2, 'r must retry after an error');
  });

  test('r refreshes the text', async () => {
    let calls = 0;
    const { stdin, waitFor } = await renderApp({
      runContext: () => {
        calls += 1;
        return { text: `load ${calls}` };
      },
    });
    await openContext(stdin, waitFor);
    await waitFor((current) => current.includes('load 1'));
    stdin.write('r');
    await waitFor((current) => current.includes('load 2'));
  });

  test('Esc returns to the menu', async () => {
    const { stdin, waitFor } = await renderApp({ runContext: () => ({ text: 'a short context' }) });
    await openContext(stdin, waitFor);
    await waitFor((current) => current.includes('a short context'));
    stdin.write('\u001B');
    await waitFor((current) => pointerLine(current, 'Context') !== undefined);
  });
});

describe('Uninstall flow', () => {
  const FAKE_UNINSTALL = {
    host: 'opencode',
    configPath: '/home/u/.config/opencode/opencode.json',
    entrypoint: '/work/dist/index.js',
    changed: true,
    dryRun: false,
    backupPath: '/home/u/.config/opencode/opencode.json.bak-2026',
    pluginPath: '/home/u/.config/opencode/plugins/gentle-mcp.ts',
    pluginRemoved: true,
    engramRemoved: true,
    codegraphRemoved: false,
    context7Removed: false,
    skillsRemoved: ['workflow'],
  };

  /** From the menu, open Uninstall and stop on the host picker. */
  async function openUninstallHostPicker(stdin: { write: (data: string) => void }, waitFor: (predicate: (frame: string) => boolean) => Promise<string>) {
    stdin.write('j');
    await waitFor((frame) => pointerLine(frame, 'Status') !== undefined);
    stdin.write('j');
    await waitFor((frame) => pointerLine(frame, 'Context') !== undefined);
    stdin.write('j');
    await waitFor((frame) => pointerLine(frame, 'Uninstall') !== undefined);
    stdin.write('\r');
    await waitFor((frame) => frame.includes('Claude Code') && frame.includes('OpenCode'));
  }

  test('menu -> host -> confirm -> running -> done -> menu, calling runUninstall once', async () => {
    const calls: string[] = [];
    let resolveUninstall: (value: unknown) => void = () => {};
    const pending = new Promise<unknown>((resolve) => {
      resolveUninstall = resolve;
    });
    const { stdin, waitFor } = await renderApp({
      runUninstall: (host) => {
        calls.push(host);
        return pending;
      },
    });
    await openUninstallHostPicker(stdin, waitFor);

    // Pick OpenCode (second row), then Enter opens the confirm screen.
    stdin.write('j');
    await waitFor((frame) => pointerLine(frame, 'OpenCode') !== undefined);
    stdin.write('\r');
    const confirm = await waitFor((frame) => frame.includes('This removes gentle-mcp from OpenCode'));
    assert.ok(confirm.includes('backup'), `confirm must say the backup is restored; frame:\n${confirm}`);
    assert.deepEqual(calls, [], 'nothing runs before the confirm');

    stdin.write('\r');
    await waitFor((frame) => frame.includes('Running uninstall for OpenCode'));
    assert.deepEqual(calls, ['opencode'], 'the chosen host reaches runUninstall');

    // While running, keys do nothing.
    stdin.write('q');
    stdin.write('\u001B');
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(calls.length, 1, 'runUninstall must run exactly once');

    resolveUninstall(FAKE_UNINSTALL);
    const done = await waitFor((frame) => frame.includes('Uninstall complete'));
    for (const line of [FAKE_UNINSTALL.configPath, FAKE_UNINSTALL.backupPath, FAKE_UNINSTALL.pluginPath, 'Registered Engram: removed']) {
      assert.ok(done.includes(line), `done must list ${line}; frame:\n${done}`);
    }

    stdin.write('\r');
    await waitFor((frame) => pointerLine(frame, 'Uninstall') !== undefined);
  });

  test('the plugin suffix says removed, kept or nothing per the result', async () => {
    const cases = [
      { result: { ...FAKE_UNINSTALL, pluginRemoved: true, pluginKept: false }, suffix: '(removed)' },
      { result: { ...FAKE_UNINSTALL, pluginRemoved: false, pluginKept: true }, suffix: '(kept: not ours)' },
      { result: { ...FAKE_UNINSTALL, pluginRemoved: false, pluginKept: false }, suffix: '' },
    ];
    for (const { result, suffix } of cases) {
      const { stdin, waitFor } = await renderApp({ runUninstall: async () => result });
      await openUninstallHostPicker(stdin, waitFor);
      stdin.write('\r');
      await waitFor((frame) => frame.includes('This removes gentle-mcp from Claude Code'));
      stdin.write('\r');
      const done = await waitFor((frame) => frame.includes('Uninstall complete'));
      const pluginLine = done.split('\n').find((line) => line.includes(`Plugin: ${FAKE_UNINSTALL.pluginPath}`));
      assert.ok(pluginLine !== undefined, `done must list the plugin path; frame:\n${done}`);
      // The panel border and padding follow the text on the same line.
      const text = pluginLine.replaceAll('│', '').trimEnd();
      if (suffix) {
        assert.ok(text.endsWith(suffix), `plugin line must end with ${JSON.stringify(suffix)}; got ${JSON.stringify(text)}`);
      } else {
        assert.ok(!text.includes('('), `plugin line must carry no suffix; got ${JSON.stringify(text)}`);
      }
      // Leave the result screen so the next case starts from the menu.
      stdin.write('\r');
      await waitFor((frame) => pointerLine(frame, 'Uninstall') !== undefined);
    }
  });

  test('a rejected runUninstall shows the error and the hint', async () => {
    const { stdin, waitFor } = await renderApp({
      runUninstall: async () => {
        throw new Error('boom: config locked');
      },
    });
    await openUninstallHostPicker(stdin, waitFor);
    stdin.write('\r');
    await waitFor((frame) => frame.includes('This removes gentle-mcp from Claude Code'));
    stdin.write('\r');
    const done = await waitFor((frame) => frame.includes('Uninstall failed'));
    assert.ok(done.includes('boom: config locked'), `done must show the error; frame:\n${done}`);
    assert.ok(done.includes('Fix the error above'), `done must show the hint; frame:\n${done}`);
  });

  test('Esc from the confirm screen returns to the host picker', async () => {
    const { stdin, waitFor } = await renderApp({ runUninstall: async () => FAKE_UNINSTALL });
    await openUninstallHostPicker(stdin, waitFor);
    stdin.write('\r');
    await waitFor((frame) => frame.includes('This removes gentle-mcp from Claude Code'));
    stdin.write('\u001B');
    await waitFor((frame) => pointerLine(frame, 'Claude Code') !== undefined);
  });
});

describe('runTui', () => {
  test('renders the shell on an interactive terminal, forwards its deps and resolves 0 once it exits', async () => {
    let captured: any;
    let unmounted = 0;
    const fakeRender = (node: any) => {
      captured = node;
      return {
        waitUntilExit: async () => {},
        unmount: () => {
          unmounted += 1;
        },
      };
    };
    const fakeRunSetup = async () => ({});
    const fakeRunStatus = () => ({ initialized: false, projectPath: '/work/project' });
    const fakeRunContext = () => ({ text: 'fake context' });
    const fakeRunUninstall = async () => ({});
    const code = await runTui({
      stdin: { isTTY: true } as any,
      stdout: { isTTY: true } as any,
      render: fakeRender as any,
      projectPath: '/work/project',
      entrypoint: '/work/dist/index.js',
      runSetup: fakeRunSetup,
      runStatus: fakeRunStatus,
      runContext: fakeRunContext,
      runUninstall: fakeRunUninstall,
    });
    assert.equal(code, 0);
    assert.equal(captured.type, TuiApp);
    assert.equal(captured.props.version, '1.1.0');
    assert.equal(typeof captured.props.onExit, 'function');
    assert.equal(captured.props.projectPath, '/work/project');
    assert.equal(captured.props.entrypoint, '/work/dist/index.js');
    assert.equal(captured.props.runSetup, fakeRunSetup, 'the injected runSetup must reach the app');
    assert.equal(captured.props.runStatus, fakeRunStatus, 'the injected runStatus must reach the app');
    assert.equal(captured.props.runContext, fakeRunContext, 'the injected runContext must reach the app');
    assert.equal(captured.props.runUninstall, fakeRunUninstall, 'the injected runUninstall must reach the app');
    captured.props.onExit();
    assert.equal(unmounted, 1, 'the Exit path must actually tear the app down');
  });
});
