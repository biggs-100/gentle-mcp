import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { render } from 'ink-testing-library';
import { createElement } from 'react';

import { TuiApp, type SetupDraft, type TuiAppProps } from '../../dist/tui/app.js';
import { runTui } from '../../dist/tui/run.js';
import { VERSION } from '../../dist/version.js';

/**
 * Render the app and wait for its first frame. Returns the ink-testing-library
 * instance plus a `waitFor` bound to its latest committed frame.
 */
async function renderApp(props: Partial<Omit<TuiAppProps, 'version'>> = {}) {
  // The catalog picker sits between components and review; most tests do not
  // care about it, so the default fake catalog is empty and a test that does
  // injects its own loader.
  const instance = render(
    createElement(TuiApp, { version: '1.2.0', onExit: () => {}, runComponents: () => [], ...props }),
  );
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
  await waitFor((frame) => frame.includes('Claude Code') && frame.includes('OpenCode') && frame.includes('Pi'));
}

/** From the host picker: pick the host and stop on the components screen. */
async function pickHost(
  stdin: { write: (data: string) => void },
  waitFor: (predicate: (frame: string) => boolean) => Promise<string>,
  host: 'Claude Code' | 'OpenCode' | 'Pi',
) {
  if (host === 'OpenCode') {
    stdin.write('j');
    await waitFor((frame) => pointerLine(frame, 'OpenCode') !== undefined);
  } else if (host === 'Pi') {
    stdin.write('j');
    await waitFor((frame) => pointerLine(frame, 'OpenCode') !== undefined);
    stdin.write('j');
    await waitFor((frame) => pointerLine(frame, 'Pi') !== undefined);
  }
  stdin.write('\r');
  await waitFor((frame) => frame.includes('Register Engram'));
}

/** From the components screen: Enter opens the catalog picker, Enter continues to review (empty catalog). */
async function continueToReview(
  stdin: { write: (data: string) => void },
  waitFor: (predicate: (frame: string) => boolean) => Promise<string>,
) {
  stdin.write('\r');
  await waitFor((frame) => frame.includes('Setup · skills'));
  stdin.write('\r');
}

describe('TUI app shell', () => {
  test('renders the header, the 8 menu items and the footer keys', async () => {
    const { lastFrame } = await renderApp();
    const frame = lastFrame();
    for (const label of ['Setup', 'Status', 'Context', 'Tasks', 'Reviews', 'Backups', 'Uninstall', 'Exit']) {
      assert.ok(frame.includes(label), `menu must render ${label}; frame:\n${frame}`);
    }
    assert.ok(frame.includes('gentle-mcp'), 'header must name the tool');
    assert.ok(frame.includes('1.2.0'), 'header must show the installed version');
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

    // Enter moves to the review screen (through the catalog picker), which
    // shows the COMPLETE request.
    await continueToReview(stdin, waitFor);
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
    assert.deepEqual(calls, [{ host: 'opencode', engram: true, codegraph: false, context7: false, dryRun: false, components: [] }]);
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

  test('picking Pi as the third host reaches runSetup with host pi, and up from Claude wraps to Pi', async () => {
    const calls: SetupDraft[] = [];
    const { stdin, waitFor } = await renderApp({
      runSetup: async (draft) => {
        calls.push(draft);
        return { ...FAKE_RESULT, host: 'pi' };
      },
    });
    await openHostPicker(stdin, waitFor);
    // Wrap-around now spans three rows: up from the first row lands on Pi.
    stdin.write('\u001B[A');
    await waitFor((frame) => pointerLine(frame, 'Pi') !== undefined);
    stdin.write('\r');
    await waitFor((frame) => frame.includes('Register Engram'));
    await continueToReview(stdin, waitFor);
    const review = await waitFor((frame) => frame.includes('Host: Pi'));
    assert.ok(review.includes('Host: Pi'), `review must show the Pi host; frame:\n${review}`);
    stdin.write('\r');
    await waitFor((frame) => frame.includes('Setup complete'));
    assert.deepEqual(calls, [{ host: 'pi', engram: false, codegraph: false, context7: false, dryRun: false, components: [] }], 'picking Pi must reach runSetup as host pi');
  });

  test('a rejected runSetup shows the error and what to do next', async () => {
    const { stdin, waitFor } = await renderApp({
      runSetup: async () => {
        throw new Error('boom: config locked');
      },
    });
    await openHostPicker(stdin, waitFor);
    await pickHost(stdin, waitFor, 'Claude Code');
    await continueToReview(stdin, waitFor);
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
    await continueToReview(stdin, waitFor);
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
    await continueToReview(stdin, waitFor);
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

  test('Esc goes back one screen: review -> skills -> components -> host', async () => {
    const { stdin, waitFor } = await renderApp();
    await openHostPicker(stdin, waitFor);
    await pickHost(stdin, waitFor, 'Claude Code');
    stdin.write('\r');
    await waitFor((frame) => frame.includes('Setup · skills'));
    stdin.write('\r');
    await waitFor((frame) => frame.includes('Host: Claude Code'));

    stdin.write('\u001B');
    await waitFor((frame) => frame.includes('Setup · skills'));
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
    await continueToReview(stdin, waitFor);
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

describe('Setup · catalog picker', () => {
  const FAKE_CATALOG = [
    { id: 'skill/alpha', kind: 'skill', name: 'Alpha skill', description: 'Does the alpha thing', assets: ['skills/alpha'] },
    { id: 'skill/beta', kind: 'skill', name: 'Beta skill', description: 'Does the beta thing', assets: ['skills/beta'] },
  ];

  /** Open Setup, pick Claude Code and land on the catalog picker. */
  async function openCatalogPicker(runComponents: () => unknown = () => FAKE_CATALOG) {
    const view = await renderApp({ runComponents });
    await openHostPicker(view.stdin, view.waitFor);
    await pickHost(view.stdin, view.waitFor, 'Claude Code');
    view.stdin.write('\r');
    await view.waitFor((frame) => frame.includes('Setup · skills'));
    return view;
  }

  test('the picker lists the catalog entries from the injected loader with their name, description and the selection count', async () => {
    const { waitFor } = await openCatalogPicker();
    const frame = await waitFor((current) => current.includes('Alpha skill'));
    assert.ok(frame.includes('Does the alpha thing'), `the picker must show the description; frame:\n${frame}`);
    assert.ok(frame.includes('Beta skill'), `every entry must list; frame:\n${frame}`);
    assert.ok(frame.includes('Does the beta thing'), `every description must list; frame:\n${frame}`);
    assert.ok(frame.includes('Selected: 0'), `the header must count the selection; frame:\n${frame}`);
    assert.ok(frame.includes('default (all shipped skills)'), `the header must say none means the default; frame:\n${frame}`);
  });

  test('space selects an entry and Enter deselects it, the header counting each change', async () => {
    const view = await openCatalogPicker();
    await view.waitFor((current) => current.includes('[ ] Alpha skill'));
    view.stdin.write(' ');
    let frame = await view.waitFor((current) => current.includes('[x] Alpha skill'));
    assert.ok(frame.includes('Selected: 1'), `a selected entry must count; frame:\n${frame}`);
    view.stdin.write('\r');
    frame = await view.waitFor((current) => current.includes('[ ] Alpha skill'));
    assert.ok(frame.includes('Selected: 0'), `a deselected entry must stop counting; frame:\n${frame}`);
  });

  test('the review screen lists the selected component ids', async () => {
    const view = await openCatalogPicker();
    await view.waitFor((current) => current.includes('Alpha skill'));
    view.stdin.write(' ');
    await view.waitFor((current) => current.includes('[x] Alpha skill'));
    view.stdin.write('j');
    await view.waitFor((current) => pointerLine(current, 'Beta skill') !== undefined);
    view.stdin.write(' ');
    await view.waitFor((current) => current.includes('[x] Beta skill'));
    view.stdin.write('j');
    await view.waitFor((current) => pointerLine(current, 'Continue to review') !== undefined);
    view.stdin.write('\r');
    const review = await view.waitFor((current) => current.includes('Setup · review'));
    assert.ok(review.includes('Components: skill/alpha, skill/beta'), `review must list the selected ids; frame:\n${review}`);
  });

  test('the review screen says the default when no component is selected', async () => {
    const view = await openCatalogPicker();
    await view.waitFor((current) => current.includes('Continue to review'));
    view.stdin.write('j');
    view.stdin.write('j');
    await view.waitFor((current) => pointerLine(current, 'Continue to review') !== undefined);
    view.stdin.write('\r');
    const review = await view.waitFor((current) => current.includes('Setup · review'));
    assert.ok(review.includes('Components: default: all shipped skills'), `review must name the default; frame:\n${review}`);
  });

  test('an empty catalog says so plainly and still continues to review', async () => {
    const view = await openCatalogPicker(() => []);
    const frame = await view.waitFor((current) => current.includes('no components in the catalog'));
    assert.ok(frame.includes('Continue to review'), `an empty catalog must still offer the way forward; frame:\n${frame}`);
    view.stdin.write('\r');
    await view.waitFor((current) => current.includes('Setup · review'));
  });

  test('a throwing loader shows the error panel, and r retries', async () => {
    let calls = 0;
    const view = await openCatalogPicker(() => {
      calls += 1;
      if (calls === 1) throw new Error('skills tree unreadable');
      return FAKE_CATALOG;
    });
    const errorFrame = await view.waitFor((current) => current.includes('skills tree unreadable'));
    assert.ok(errorFrame.includes('Could not read the component catalog'), `the error needs a heading; frame:\n${errorFrame}`);
    assert.ok(errorFrame.includes('press r to retry'), `the error must hint that r retries; frame:\n${errorFrame}`);
    view.stdin.write('r');
    await view.waitFor((current) => current.includes('Alpha skill'));
    assert.equal(calls, 2, 'r must retry after a load error');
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
    const order = ['Setup', 'Status', 'Context', 'Tasks', 'Reviews', 'Backups', 'Uninstall', 'Exit'].map((label) =>
      menu.findIndex((line) => line.includes(label)),
    );
    assert.deepEqual(
      [...order].sort((a, b) => a - b),
      order,
      `menu order must be Setup, Status, Context, Tasks, Reviews, Backups, Uninstall, Exit; frame:\n${lastFrame()}`,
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
    await waitFor((frame) => pointerLine(frame, 'Tasks') !== undefined);
    stdin.write('j');
    await waitFor((frame) => pointerLine(frame, 'Reviews') !== undefined);
    stdin.write('j');
    await waitFor((frame) => pointerLine(frame, 'Backups') !== undefined);
    stdin.write('j');
    await waitFor((frame) => pointerLine(frame, 'Uninstall') !== undefined);
    stdin.write('\r');
    await waitFor((frame) => frame.includes('Claude Code') && frame.includes('OpenCode') && frame.includes('Pi'));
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

  test('picking Pi (third row) reaches runUninstall with host pi', async () => {
    const calls: string[] = [];
    const { stdin, waitFor } = await renderApp({
      runUninstall: async (host) => {
        calls.push(host);
        return { ...FAKE_UNINSTALL, host: 'pi' };
      },
    });
    await openUninstallHostPicker(stdin, waitFor);
    stdin.write('j');
    await waitFor((frame) => pointerLine(frame, 'OpenCode') !== undefined);
    stdin.write('j');
    await waitFor((frame) => pointerLine(frame, 'Pi') !== undefined);
    stdin.write('\r');
    await waitFor((frame) => frame.includes('This removes gentle-mcp from Pi'));
    stdin.write('\r');
    await waitFor((frame) => frame.includes('Uninstall complete'));
    assert.deepEqual(calls, ['pi'], 'picking Pi must reach runUninstall as host pi');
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

describe('Tasks screen', () => {
  const FAKE_TASKS = [
    {
      id: 'task-1',
      title: 'Ship the thing',
      status: 'in_progress',
      requirement: 'R1',
      evidence: [
        { kind: 'file', ref: 'src/a.ts', summary: 'changed a', sha256: 'a'.repeat(64), recordedAt: '2026-01-02T03:04:05.000Z' },
        { kind: 'command', ref: 'npm test', summary: 'suite green', recordedAt: '2026-01-02T04:04:05.000Z' },
      ],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-02T04:04:05.000Z',
    },
    { id: 'task-2', title: 'Second task', status: 'pending', evidence: [], updatedAt: '2026-01-03T00:00:00.000Z' },
  ];

  /** The panel content lines, with border and padding stripped (mirrors the Context helper). */
  const panelLines = (frame: string) =>
    frame
      .split('\n')
      .filter((line) => line.startsWith('│'))
      .map((line) => line.replaceAll('│', '').trim());

  /** Move the menu pointer to Tasks and open it. */
  async function openTasks(stdin: { write: (data: string) => void }, waitFor: (predicate: (frame: string) => boolean) => Promise<string>) {
    stdin.write('j');
    await waitFor((frame) => pointerLine(frame, 'Status') !== undefined);
    stdin.write('j');
    await waitFor((frame) => pointerLine(frame, 'Context') !== undefined);
    stdin.write('j');
    await waitFor((frame) => pointerLine(frame, 'Tasks') !== undefined);
    stdin.write('\r');
  }

  test('the list renders title, status and evidence count per task; Enter opens the detail with its evidence', async () => {
    let calls = 0;
    const { stdin, waitFor } = await renderApp({
      runTasks: () => {
        calls += 1;
        return FAKE_TASKS;
      },
    });
    await openTasks(stdin, waitFor);
    const list = await waitFor((frame) => frame.includes('Ship the thing'));
    assert.ok(list.includes('Tasks'), `the panel must be titled; frame:\n${list}`);
    assert.ok(list.includes('in_progress'), `the list must show the status; frame:\n${list}`);
    assert.ok(list.includes('2 evidence'), `the list must show the evidence count; frame:\n${list}`);
    assert.ok(list.includes('Second task'), `every task must list; frame:\n${list}`);
    assert.ok(list.includes('0 evidence'), `a task without evidence shows 0; frame:\n${list}`);
    assert.equal(calls, 1, 'opening the screen loads it once');

    stdin.write('\r');
    const detail = await waitFor((frame) => frame.includes('Status: in_progress'));
    assert.ok(detail.includes('Title: Ship the thing'), `detail must name the task; frame:\n${detail}`);
    assert.ok(detail.includes('Requirement: R1'), `detail must show the requirement; frame:\n${detail}`);
    assert.ok(detail.includes('src/a.ts'), `detail must list each evidence ref; frame:\n${detail}`);
    assert.ok(detail.includes('changed a'), `detail must show the evidence summary; frame:\n${detail}`);
    assert.ok(detail.includes('npm test'), `detail must list command evidence; frame:\n${detail}`);
    assert.ok(detail.includes('suite green'), `detail must show the command summary; frame:\n${detail}`);
  });

  test('Esc goes detail -> list -> menu', async () => {
    const { stdin, waitFor } = await renderApp({ runTasks: () => FAKE_TASKS });
    await openTasks(stdin, waitFor);
    await waitFor((frame) => frame.includes('Ship the thing'));
    stdin.write('\r');
    await waitFor((frame) => frame.includes('Status: in_progress'));
    stdin.write('\u001B');
    await waitFor((frame) => pointerLine(frame, 'Ship the thing') !== undefined);
    stdin.write('\u001B');
    await waitFor((frame) => pointerLine(frame, 'Tasks') !== undefined);
  });

  test('j moves the selection to the next task, and Enter there opens that task', async () => {
    const { stdin, waitFor } = await renderApp({ runTasks: () => FAKE_TASKS });
    await openTasks(stdin, waitFor);
    await waitFor((frame) => frame.includes('Ship the thing'));
    stdin.write('j');
    await waitFor((frame) => pointerLine(frame, 'Second task') !== undefined);
    stdin.write('\r');
    const detail = await waitFor((frame) => frame.includes('Status: pending'));
    assert.ok(detail.includes('Title: Second task'), `detail must follow the selection; frame:\n${detail}`);
    assert.ok(detail.includes('(no evidence)'), `a task without evidence says so; frame:\n${detail}`);
  });

  test('long evidence scrolls with j/k and carries the range header', async () => {
    const longTask = {
      id: 'task-long',
      title: 'Long task',
      status: 'in_progress',
      evidence: Array.from({ length: 25 }, (_, index) => ({
        kind: 'note',
        ref: `evidence-${String(index + 1).padStart(2, '0')}`,
        recordedAt: '2026-01-02T03:04:05.000Z',
      })),
    };
    const { stdin, waitFor } = await renderApp({ runTasks: () => [longTask] });
    await openTasks(stdin, waitFor);
    await waitFor((frame) => frame.includes('Long task'));
    stdin.write('\r');
    let frame = await waitFor((current) => current.includes('lines 1-20 of'));
    assert.ok(panelLines(frame).some((line) => line.includes('evidence-01')), `the first evidence must show; frame:\n${frame}`);
    assert.ok(!panelLines(frame).some((line) => line.includes('evidence-25')), `the last evidence must be hidden at the top; frame:\n${frame}`);

    stdin.write('j');
    frame = await waitFor((current) => current.includes('lines 2-21 of'));
    stdin.write('k');
    frame = await waitFor((current) => current.includes('lines 1-20 of'));
    assert.ok(panelLines(frame).some((line) => line.includes('evidence-01')), `k must bring the first evidence back; frame:\n${frame}`);
  });

  test('no tasks shows the explicit empty state', async () => {
    const { stdin, waitFor } = await renderApp({ runTasks: () => [] });
    await openTasks(stdin, waitFor);
    await waitFor((frame) => frame.includes('(no tasks)'));
  });

  test('a throwing runTasks shows the error with the retry hint, and r retries', async () => {
    let calls = 0;
    const { stdin, waitFor } = await renderApp({
      runTasks: () => {
        calls += 1;
        if (calls === 1) throw new Error('state file unreadable');
        return FAKE_TASKS;
      },
    });
    await openTasks(stdin, waitFor);
    const errorFrame = await waitFor((current) => current.includes('state file unreadable'));
    assert.ok(errorFrame.includes('Could not read the project tasks'), `the error needs a heading; frame:\n${errorFrame}`);
    assert.ok(errorFrame.includes('press r to retry'), `the error must hint that r retries; frame:\n${errorFrame}`);
    stdin.write('r');
    await waitFor((current) => current.includes('Ship the thing'));
    assert.equal(calls, 2, 'r must retry after an error');
  });

  test('a failing refresh from the task detail shows the error instead of Loading, and r recovers to the detail', async () => {
    let calls = 0;
    const { stdin, waitFor } = await renderApp({
      runTasks: () => {
        calls += 1;
        if (calls === 2) throw new Error('tasks unreadable on refresh');
        return FAKE_TASKS;
      },
    });
    await openTasks(stdin, waitFor);
    await waitFor((frame) => frame.includes('Ship the thing'));
    stdin.write('\r');
    await waitFor((frame) => frame.includes('Status: in_progress'));

    stdin.write('r');
    const errorFrame = await waitFor((current) => current.includes('tasks unreadable on refresh'));
    assert.ok(errorFrame.includes('Could not read the project tasks'), `the detail error needs a heading; frame:\n${errorFrame}`);
    assert.ok(errorFrame.includes('press r to retry'), `the detail error must hint that r retries; frame:\n${errorFrame}`);
    assert.ok(!errorFrame.includes('Loading...'), `a failed detail refresh must not strand on Loading; frame:\n${errorFrame}`);

    stdin.write('r');
    const recovered = await waitFor((current) => current.includes('Status: in_progress'));
    assert.ok(recovered.includes('Title: Ship the thing'), `r after a detail refresh error must recover to the detail; frame:\n${recovered}`);
    assert.equal(calls, 3, 'r in the detail error state must retry the loader');
  });

  test('a task refresh that shrinks past the selected index shows no-longer-available instead of Loading', async () => {
    let calls = 0;
    const { stdin, waitFor } = await renderApp({
      runTasks: () => {
        calls += 1;
        return calls === 1 ? FAKE_TASKS : [FAKE_TASKS[0]];
      },
    });
    await openTasks(stdin, waitFor);
    await waitFor((frame) => frame.includes('Ship the thing'));
    stdin.write('j');
    await waitFor((frame) => pointerLine(frame, 'Second task') !== undefined);
    stdin.write('\r');
    await waitFor((frame) => frame.includes('Title: Second task'));

    stdin.write('r');
    const goneFrame = await waitFor((current) => current.includes('no longer available'));
    assert.ok(goneFrame.includes('This task is no longer available'), `a vanished selected task must say so; frame:\n${goneFrame}`);
    assert.ok(!goneFrame.includes('Loading...'), `an out-of-range selection must not render Loading; frame:\n${goneFrame}`);
    assert.ok(goneFrame.includes('esc back'), `the no-longer-available state must offer Esc back; frame:\n${goneFrame}`);

    stdin.write('\u001B');
    const list = await waitFor((current) => current.includes('Ship the thing'));
    assert.ok(!list.includes('Second task'), `Esc from no-longer-available returns to the refreshed list; frame:\n${list}`);
  });
});

describe('Reviews screen', () => {
  const FAKE_REVIEWS = [
    {
      id: '11111111-2222-3333-4444-555555555555',
      status: 'acknowledged',
      verdict: 'approved',
      riskTier: 'high',
      revision: 7,
      evidenceCount: 5,
      findings: [
        { severity: 'blocker', lens: 'risk', path: 'src/a.ts', line: 10, message: 'must fix this', refutedBy: 'reviewer-b' },
        { severity: 'warning', lens: 'readability', message: 'tidy this up' },
      ],
    },
    {
      id: '22222222-3333-4444-5555-666666666666',
      status: 'capturing',
      revision: 1,
      evidenceCount: 1,
      findings: [{ severity: 'suggestion', lens: 'resilience', message: 'consider a retry' }],
    },
  ];

  /** Move the menu pointer to Reviews and open it. */
  async function openReviews(stdin: { write: (data: string) => void }, waitFor: (predicate: (frame: string) => boolean) => Promise<string>) {
    stdin.write('j');
    await waitFor((frame) => pointerLine(frame, 'Status') !== undefined);
    stdin.write('j');
    await waitFor((frame) => pointerLine(frame, 'Context') !== undefined);
    stdin.write('j');
    await waitFor((frame) => pointerLine(frame, 'Tasks') !== undefined);
    stdin.write('j');
    await waitFor((frame) => pointerLine(frame, 'Reviews') !== undefined);
    stdin.write('\r');
  }

  test('the list renders short id, status, verdict and findings/blocker counts', async () => {
    let calls = 0;
    const { stdin, waitFor } = await renderApp({
      runReviews: () => {
        calls += 1;
        return FAKE_REVIEWS;
      },
    });
    await openReviews(stdin, waitFor);
    const list = await waitFor((frame) => frame.includes('11111111'));
    assert.ok(list.includes('Reviews'), `the panel must be titled; frame:\n${list}`);
    assert.ok(list.includes('acknowledged'), `the list must show the status; frame:\n${list}`);
    assert.ok(list.includes('approved'), `the list must show the sealed verdict; frame:\n${list}`);
    assert.ok(list.includes('2 findings'), `the list must show the findings count; frame:\n${list}`);
    assert.ok(list.includes('0 blockers'), `a refuted blocker no longer counts: the blocker count excludes refuted findings; frame:\n${list}`);
    assert.ok(list.includes('22222222'), `every review must list by short id; frame:\n${list}`);
    assert.ok(list.includes('capturing'), `an unsealed review shows its status; frame:\n${list}`);
    assert.equal(calls, 1, 'opening the screen loads it once');
  });

  test('the detail shows verdict, risk tier, findings with severities and refuted markers, evidence and revision; Esc goes detail -> list -> menu', async () => {
    const { stdin, waitFor } = await renderApp({ runReviews: () => FAKE_REVIEWS });
    await openReviews(stdin, waitFor);
    await waitFor((frame) => frame.includes('11111111'));
    stdin.write('\r');
    const detail = await waitFor((frame) => frame.includes('Verdict: approved'));
    assert.ok(detail.includes('Status: acknowledged'), `detail must show the status; frame:\n${detail}`);
    assert.ok(detail.includes('Risk tier: high'), `detail must show the risk tier when present; frame:\n${detail}`);
    assert.ok(detail.includes('blocker'), `detail must name the finding severity; frame:\n${detail}`);
    assert.ok(detail.includes('must fix this'), `detail must show the finding message; frame:\n${detail}`);
    assert.ok(detail.includes('refuted'), `a refuted finding must carry the refuted marker; frame:\n${detail}`);
    assert.ok(detail.includes('warning'), `detail must name every severity; frame:\n${detail}`);
    assert.ok(detail.includes('tidy this up'), `detail must show the second finding; frame:\n${detail}`);
    assert.ok(detail.includes('Evidence: 5'), `detail must show the evidence count; frame:\n${detail}`);
    assert.ok(detail.includes('Revision: 7'), `detail must show the revision; frame:\n${detail}`);

    stdin.write('\u001B');
    await waitFor((frame) => pointerLine(frame, '11111111') !== undefined);
    stdin.write('\u001B');
    await waitFor((frame) => pointerLine(frame, 'Reviews') !== undefined);
  });

  test('an unsealed review detail names its status without a verdict line', async () => {
    const { stdin, waitFor } = await renderApp({ runReviews: () => FAKE_REVIEWS });
    await openReviews(stdin, waitFor);
    await waitFor((frame) => frame.includes('22222222'));
    stdin.write('j');
    await waitFor((frame) => pointerLine(frame, '22222222') !== undefined);
    stdin.write('\r');
    const detail = await waitFor((frame) => frame.includes('Status: capturing'));
    assert.ok(detail.includes('suggestion'), `detail must show the finding severity; frame:\n${detail}`);
    assert.ok(detail.includes('consider a retry'), `detail must show the finding message; frame:\n${detail}`);
    assert.ok(!detail.includes('Verdict:'), `an unsealed review carries no verdict line; frame:\n${detail}`);
  });

  test('no reviews shows the explicit empty state', async () => {
    const { stdin, waitFor } = await renderApp({ runReviews: () => [] });
    await openReviews(stdin, waitFor);
    await waitFor((frame) => frame.includes('(no reviews)'));
  });

  test('a throwing runReviews shows the error with the retry hint, and r retries', async () => {
    let calls = 0;
    const { stdin, waitFor } = await renderApp({
      runReviews: () => {
        calls += 1;
        if (calls === 1) throw new Error('reviews unreadable');
        return FAKE_REVIEWS;
      },
    });
    await openReviews(stdin, waitFor);
    const errorFrame = await waitFor((current) => current.includes('reviews unreadable'));
    assert.ok(errorFrame.includes('Could not read the project reviews'), `the error needs a heading; frame:\n${errorFrame}`);
    assert.ok(errorFrame.includes('press r to retry'), `the error must hint that r retries; frame:\n${errorFrame}`);
    stdin.write('r');
    await waitFor((current) => current.includes('11111111'));
    assert.equal(calls, 2, 'r must retry after an error');
  });

  test('a failing refresh from the review detail shows the error instead of Loading, and r recovers to the detail', async () => {
    let calls = 0;
    const { stdin, waitFor } = await renderApp({
      runReviews: () => {
        calls += 1;
        if (calls === 2) throw new Error('reviews unreadable on refresh');
        return FAKE_REVIEWS;
      },
    });
    await openReviews(stdin, waitFor);
    await waitFor((frame) => frame.includes('11111111'));
    stdin.write('\r');
    await waitFor((frame) => frame.includes('Verdict: approved'));

    stdin.write('r');
    const errorFrame = await waitFor((current) => current.includes('reviews unreadable on refresh'));
    assert.ok(errorFrame.includes('Could not read the project reviews'), `the detail error needs a heading; frame:\n${errorFrame}`);
    assert.ok(errorFrame.includes('press r to retry'), `the detail error must hint that r retries; frame:\n${errorFrame}`);
    assert.ok(!errorFrame.includes('Loading...'), `a failed detail refresh must not strand on Loading; frame:\n${errorFrame}`);

    stdin.write('r');
    const recovered = await waitFor((current) => current.includes('Verdict: approved'));
    assert.ok(recovered.includes('must fix this'), `r after a detail refresh error must recover to the detail; frame:\n${recovered}`);
    assert.equal(calls, 3, 'r in the detail error state must retry the loader');
  });

  test('a review refresh that shrinks past the selected index shows no-longer-available instead of Loading', async () => {
    let calls = 0;
    const { stdin, waitFor } = await renderApp({
      runReviews: () => {
        calls += 1;
        return calls === 1 ? FAKE_REVIEWS : [FAKE_REVIEWS[0]];
      },
    });
    await openReviews(stdin, waitFor);
    await waitFor((frame) => frame.includes('22222222'));
    stdin.write('j');
    await waitFor((frame) => pointerLine(frame, '22222222') !== undefined);
    stdin.write('\r');
    await waitFor((frame) => frame.includes('Status: capturing'));

    stdin.write('r');
    const goneFrame = await waitFor((current) => current.includes('no longer available'));
    assert.ok(goneFrame.includes('This review is no longer available'), `a vanished selected review must say so; frame:\n${goneFrame}`);
    assert.ok(!goneFrame.includes('Loading...'), `an out-of-range selection must not render Loading; frame:\n${goneFrame}`);
    assert.ok(goneFrame.includes('esc back'), `the no-longer-available state must offer Esc back; frame:\n${goneFrame}`);

    stdin.write('\u001B');
    const list = await waitFor((current) => current.includes('11111111'));
    assert.ok(!list.includes('22222222'), `Esc from no-longer-available returns to the refreshed list; frame:\n${list}`);
  });

  test('a corrected approved review does not count an addressed blocker as standing, and marks it addressed by its corrector', async () => {
    const correctedReviews = [
      {
        id: '33333333-4444-5555-6666-777777777777',
        status: 'acknowledged',
        verdict: 'approved',
        findings: [
          {
            severity: 'blocker',
            lens: 'reliability',
            path: 'src/b.ts',
            line: 4,
            message: 'fixed by the correction',
            addressedBy: 'corrector-1',
            addressedAt: '2026-01-03T00:00:00.000Z',
          },
        ],
      },
      {
        id: '44444444-5555-6666-7777-888888888888',
        status: 'capturing',
        findings: [
          { severity: 'blocker', lens: 'risk', message: 'still stands' },
          { severity: 'blocker', lens: 'readability', message: 'refuted one', refutedBy: 'reviewer-b' },
        ],
      },
    ];
    const { stdin, waitFor } = await renderApp({ runReviews: () => correctedReviews });
    await openReviews(stdin, waitFor);
    const list = await waitFor((frame) => frame.includes('33333333'));
    assert.ok(list.includes('0 blockers'), `an addressed blocker must not count as standing against an approved verdict; frame:\n${list}`);
    assert.ok(list.includes('1 blockers'), `an unrefuted, unaddressed blocker still counts while a refuted one does not; frame:\n${list}`);

    stdin.write('\r');
    const detail = await waitFor((frame) => frame.includes('fixed by the correction'));
    assert.ok(detail.includes('Findings (1, 0 blockers)'), `the detail header must count only standing blockers; frame:\n${detail}`);
    assert.ok(detail.includes('(addressed by corrector-1)'), `an addressed blocker must carry the addressed marker; frame:\n${detail}`);
  });
});

describe('Backups screen', () => {
  const FAKE_BACKUPS = [
    { id: '2026-01-02-000001', host: 'claude', createdAt: '2026-01-02T03:04:05.000Z', pinned: false, fileCount: 3 },
    { id: '2026-01-01-000000', host: 'claude', createdAt: '2026-01-01T03:04:05.000Z', pinned: true, fileCount: 1 },
  ];

  /** The panel content lines, with border and padding stripped (mirrors the Tasks helper). */
  const panelLines = (frame: string) =>
    frame
      .split('\n')
      .filter((line) => line.startsWith('│'))
      .map((line) => line.replaceAll('│', '').trim());

  /** From the menu, open Backups and stop on its host picker. */
  async function openBackupsHostPicker(stdin: { write: (data: string) => void }, waitFor: (predicate: (frame: string) => boolean) => Promise<string>) {
    stdin.write('j');
    await waitFor((frame) => pointerLine(frame, 'Status') !== undefined);
    stdin.write('j');
    await waitFor((frame) => pointerLine(frame, 'Context') !== undefined);
    stdin.write('j');
    await waitFor((frame) => pointerLine(frame, 'Tasks') !== undefined);
    stdin.write('j');
    await waitFor((frame) => pointerLine(frame, 'Reviews') !== undefined);
    stdin.write('j');
    await waitFor((frame) => pointerLine(frame, 'Backups') !== undefined);
    stdin.write('\r');
    await waitFor((frame) => frame.includes('Backups · host') && frame.includes('Claude Code') && frame.includes('OpenCode') && frame.includes('Pi'));
  }

  /** Open Backups, pick Claude Code (first row) and wait for `marker` on the list screen. */
  async function openBackupList(
    stdin: { write: (data: string) => void },
    waitFor: (predicate: (frame: string) => boolean) => Promise<string>,
    marker: string,
  ) {
    await openBackupsHostPicker(stdin, waitFor);
    stdin.write('\r');
    return waitFor((frame) => frame.includes(marker));
  }

  test('host picker then list renders id, createdAt, pinned marker and file count per backup', async () => {
    const listCalls: string[] = [];
    const { stdin, waitFor } = await renderApp({
      runListBackups: (host: string) => {
        listCalls.push(host);
        return FAKE_BACKUPS;
      },
    });
    await openBackupsHostPicker(stdin, waitFor);
    stdin.write('\r');
    const list = await waitFor((frame) => frame.includes('2026-01-02-000001'));
    assert.ok(list.includes('Backups'), `the panel must be titled; frame:\n${list}`);
    assert.ok(list.includes('2026-01-02T03:04:05.000Z'), `the list must show createdAt; frame:\n${list}`);
    assert.ok(list.includes('3 file(s)'), `the list must show the file count; frame:\n${list}`);
    assert.ok(list.includes('2026-01-01-000000'), `every backup must list; frame:\n${list}`);
    const pinnedLine = panelLines(list).find((line) => line.includes('2026-01-01-000000'));
    assert.ok(pinnedLine?.includes('· pinned ·'), `a pinned backup must carry the pinned marker; frame:\n${list}`);
    assert.deepEqual(listCalls, ['claude'], 'picking Claude Code loads its backups once');
    assert.ok(list.includes('esc back'), `the list footer must list its keys; frame:\n${list}`);
  });

  test('picking Pi (third row) loads Pi backups with host pi', async () => {
    const listCalls: string[] = [];
    const { stdin, waitFor } = await renderApp({
      runListBackups: (host: string) => {
        listCalls.push(host);
        return FAKE_BACKUPS;
      },
    });
    await openBackupsHostPicker(stdin, waitFor);
    stdin.write('j');
    await waitFor((frame) => pointerLine(frame, 'OpenCode') !== undefined);
    stdin.write('j');
    await waitFor((frame) => pointerLine(frame, 'Pi') !== undefined);
    stdin.write('\r');
    await waitFor((frame) => frame.includes('2026-01-02-000001'));
    assert.deepEqual(listCalls, ['pi'], 'picking Pi must load its backups once');
  });

  test('no managed backups shows the explicit empty state', async () => {
    const { stdin, waitFor } = await renderApp({ runListBackups: () => [] });
    const list = await openBackupList(stdin, waitFor, 'no managed backups');
    assert.ok(list.includes('(no managed backups)'), `the empty state must say so plainly; frame:\n${list}`);
  });

  test('a throwing runListBackups shows the error with the retry hint, and r retries', async () => {
    let calls = 0;
    const { stdin, waitFor } = await renderApp({
      runListBackups: () => {
        calls += 1;
        if (calls === 1) throw new Error('manifest unreadable');
        return FAKE_BACKUPS;
      },
    });
    const errorFrame = await openBackupList(stdin, waitFor, 'manifest unreadable');
    assert.ok(errorFrame.includes('Could not read the managed backups'), `the error needs a heading; frame:\n${errorFrame}`);
    assert.ok(errorFrame.includes('press r to retry'), `the error must hint that r retries; frame:\n${errorFrame}`);
    stdin.write('r');
    await waitFor((frame) => frame.includes('2026-01-02-000001'));
    assert.equal(calls, 2, 'r must retry after a load error');
  });

  test('p calls the pin runner with the flipped value and the refreshed list shows the new pin state', async () => {
    let pinned = false;
    const pinCalls: Array<{ host: string; backupId: string; pinned: boolean }> = [];
    const { stdin, waitFor } = await renderApp({
      runListBackups: () => [{ ...FAKE_BACKUPS[0], pinned }],
      runSetBackupPinned: async (host: string, backupId: string, next: boolean) => {
        pinCalls.push({ host, backupId, pinned: next });
        pinned = next;
        return { ...FAKE_BACKUPS[0], pinned: next };
      },
    });
    await openBackupList(stdin, waitFor, '2026-01-02-000001');
    stdin.write('p');
    const result = await waitFor((frame) => frame.includes('Backup pinned'));
    assert.deepEqual(pinCalls, [{ host: 'claude', backupId: '2026-01-02-000001', pinned: true }], 'p must pin the selected backup once');
    assert.ok(panelLines(result).some((line) => line.includes('2026-01-02-000001')), `the confirmation must name the backup; frame:\n${result}`);

    stdin.write('\r');
    // The result screen names the id too, so wait for the list row shape.
    const list = await waitFor((frame) => frame.includes('2026-01-02-000001') && frame.includes('file(s)'));
    const row = panelLines(list).find((line) => line.includes('2026-01-02-000001') && line.includes('file(s)'));
    assert.ok(row?.includes('· pinned ·') && !row.includes('unpinned'), `the refreshed list must show the backup pinned; frame:\n${list}`);
  });

  test('d opens a delete confirm that does not call delete until Enter, and Enter returns to the refreshed list', async () => {
    let deleted = false;
    const deleteCalls: Array<{ host: string; backupId: string }> = [];
    const { stdin, waitFor } = await renderApp({
      runListBackups: () => (deleted ? [FAKE_BACKUPS[1]] : FAKE_BACKUPS),
      runDeleteBackup: async (host: string, backupId: string) => {
        deleteCalls.push({ host, backupId });
        deleted = true;
        return { host, backupId, deleted: true };
      },
    });
    await openBackupList(stdin, waitFor, '2026-01-02-000001');
    stdin.write('d');
    const confirm = await waitFor((frame) => frame.includes('enter confirm'));
    assert.ok(confirm.includes('2026-01-02-000001'), `the confirm must name the backup; frame:\n${confirm}`);
    assert.deepEqual(deleteCalls, [], 'nothing is deleted before the explicit confirm');

    stdin.write('\r');
    const result = await waitFor((frame) => frame.includes('Backup deleted'));
    assert.deepEqual(deleteCalls, [{ host: 'claude', backupId: '2026-01-02-000001' }], 'Enter must delete the selected backup once');

    stdin.write('\r');
    const list = await waitFor((frame) => frame.includes('2026-01-01-000000'));
    assert.ok(!list.includes('2026-01-02-000001'), `the refreshed list must no longer list the deleted backup; frame:\n${list}`);
    assert.ok(result.includes('enter return'), `the result must offer Enter back; frame:\n${result}`);
  });

  test('r opens a restore confirm warning about overwrites, and Enter restores and shows the counts', async () => {
    const restoreCalls: Array<{ host: string; backupId: string }> = [];
    const { stdin, waitFor } = await renderApp({
      runListBackups: () => FAKE_BACKUPS,
      runRestoreBackup: async (host: string, backupId: string) => {
        restoreCalls.push({ host, backupId });
        return {
          host,
          backupId,
          dryRun: false,
          restored: ['/a/config.json', '/b/plugin.ts'],
          removed: ['/c/skill.md'],
          keptModified: [{ path: '/d/kept.ts', expectedSha256: 'x', actualSha256: 'y' }],
          alreadyAbsent: [],
          ledgerProtection: 'active',
        };
      },
    });
    await openBackupList(stdin, waitFor, '2026-01-02-000001');
    stdin.write('r');
    const confirm = await waitFor((frame) => frame.includes('enter confirm'));
    assert.ok(confirm.includes('2026-01-02-000001'), `the confirm must name the backup; frame:\n${confirm}`);
    assert.ok(confirm.includes('Claude Code'), `the confirm must name the host; frame:\n${confirm}`);
    assert.ok(confirm.includes('3'), `the confirm must show the file count; frame:\n${confirm}`);
    assert.ok(confirm.includes('overwritten'), `the confirm must warn that destinations are overwritten; frame:\n${confirm}`);
    assert.ok(confirm.includes('modified'), `the confirm must say user-modified files are kept; frame:\n${confirm}`);
    assert.deepEqual(restoreCalls, [], 'nothing is restored before the explicit confirm');

    stdin.write('\r');
    const result = await waitFor((frame) => frame.includes('Restore complete'));
    assert.deepEqual(restoreCalls, [{ host: 'claude', backupId: '2026-01-02-000001' }], 'Enter must restore the selected backup once');
    for (const line of ['Restored: 2', 'Removed: 1', 'Kept modified: 1', 'Already absent: 0']) {
      assert.ok(result.includes(line), `the result must show ${line}; frame:\n${result}`);
    }

    stdin.write('\r');
    await waitFor((frame) => frame.includes('2026-01-02-000001') && frame.includes('file(s)'));
  });

  test('deleting a pinned backup surfaces the service refusal on a result panel instead of crashing', async () => {
    const { stdin, waitFor } = await renderApp({
      runListBackups: () => FAKE_BACKUPS,
      runDeleteBackup: async () => {
        throw new Error('backup 2026-01-01-000000 is pinned; unpin it before deleting');
      },
    });
    await openBackupList(stdin, waitFor, '2026-01-01-000000');
    stdin.write('j');
    await waitFor((frame) => pointerLine(frame, '2026-01-01-000000') !== undefined);
    stdin.write('d');
    await waitFor((frame) => frame.includes('enter confirm'));
    stdin.write('\r');
    const result = await waitFor((frame) => frame.includes('Backup action failed'));
    assert.ok(result.includes('is pinned; unpin it before deleting'), `the refusal must surface verbatim; frame:\n${result}`);

    // Returning from the failure lands back on the still-listed backups.
    stdin.write('\r');
    await waitFor((frame) => frame.includes('2026-01-01-000000') && frame.includes('file(s)'));
  });

  test('a throwing restore runner renders its error on a result panel', async () => {
    const { stdin, waitFor } = await renderApp({
      runListBackups: () => FAKE_BACKUPS,
      runRestoreBackup: async () => {
        throw new Error('boom: hash mismatch');
      },
    });
    await openBackupList(stdin, waitFor, '2026-01-02-000001');
    stdin.write('r');
    await waitFor((frame) => frame.includes('enter confirm'));
    stdin.write('\r');
    const result = await waitFor((frame) => frame.includes('boom: hash mismatch'));
    assert.ok(result.includes('failed'), `the failure needs a heading; frame:\n${result}`);
  });

  test('Esc goes confirm -> list -> host picker', async () => {
    const { stdin, waitFor } = await renderApp({ runListBackups: () => FAKE_BACKUPS });
    await openBackupList(stdin, waitFor, '2026-01-02-000001');
    stdin.write('d');
    await waitFor((frame) => frame.includes('enter confirm'));
    stdin.write('\u001B');
    await waitFor((frame) => pointerLine(frame, '2026-01-02-000001') !== undefined);
    stdin.write('\u001B');
    await waitFor((frame) => frame.includes('Backups · host') && pointerLine(frame, 'Claude Code') !== undefined);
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
    const fakeRunTasks = () => [];
    const fakeRunReviews = () => [];
    const fakeRunComponents = () => [];
    const fakeRunUninstall = async () => ({});
    const fakeRunListBackups = () => [];
    const fakeRunRestoreBackup = async () => ({});
    const fakeRunDeleteBackup = async () => ({});
    const fakeRunSetBackupPinned = async () => ({});
    const code = await runTui({
      stdin: { isTTY: true } as any,
      stdout: { isTTY: true } as any,
      render: fakeRender as any,
      projectPath: '/work/project',
      entrypoint: '/work/dist/index.js',
      runSetup: fakeRunSetup,
      runStatus: fakeRunStatus,
      runContext: fakeRunContext,
      runTasks: fakeRunTasks,
      runReviews: fakeRunReviews,
      runComponents: fakeRunComponents,
      runUninstall: fakeRunUninstall,
      runListBackups: fakeRunListBackups,
      runRestoreBackup: fakeRunRestoreBackup,
      runDeleteBackup: fakeRunDeleteBackup,
      runSetBackupPinned: fakeRunSetBackupPinned,
    });
    assert.equal(code, 0);
    assert.equal(captured.type, TuiApp);
    assert.equal(captured.props.version, VERSION);
    assert.equal(typeof captured.props.onExit, 'function');
    assert.equal(captured.props.projectPath, '/work/project');
    assert.equal(captured.props.entrypoint, '/work/dist/index.js');
    assert.equal(captured.props.runSetup, fakeRunSetup, 'the injected runSetup must reach the app');
    assert.equal(captured.props.runStatus, fakeRunStatus, 'the injected runStatus must reach the app');
    assert.equal(captured.props.runContext, fakeRunContext, 'the injected runContext must reach the app');
    assert.equal(captured.props.runTasks, fakeRunTasks, 'the injected runTasks must reach the app');
    assert.equal(captured.props.runReviews, fakeRunReviews, 'the injected runReviews must reach the app');
    assert.equal(captured.props.runComponents, fakeRunComponents, 'the injected runComponents must reach the app');
    assert.equal(captured.props.runUninstall, fakeRunUninstall, 'the injected runUninstall must reach the app');
    assert.equal(captured.props.runListBackups, fakeRunListBackups, 'the injected runListBackups must reach the app');
    assert.equal(captured.props.runRestoreBackup, fakeRunRestoreBackup, 'the injected runRestoreBackup must reach the app');
    assert.equal(captured.props.runDeleteBackup, fakeRunDeleteBackup, 'the injected runDeleteBackup must reach the app');
    assert.equal(captured.props.runSetBackupPinned, fakeRunSetBackupPinned, 'the injected runSetBackupPinned must reach the app');
    captured.props.onExit();
    assert.equal(unmounted, 1, 'the Exit path must actually tear the app down');
  });

  test('optionsForDraft forwards the selected components and leaves an empty selection undefined', async () => {
    const { optionsForDraft } = await import('../../dist/tui/run.js');
    assert.equal(typeof optionsForDraft, 'function', 'run.ts must expose the draft-to-options mapping');
    const draft: SetupDraft = { host: 'claude', engram: false, codegraph: false, context7: false, dryRun: true, components: [] };
    const plain = optionsForDraft(draft, '/work/project', '/work/dist/index.js');
    assert.equal(plain.componentSelection, undefined, 'none selected means the default, not an empty selection');
    assert.equal(plain.projectPath, '/work/project');
    assert.equal(plain.entrypoint, '/work/dist/index.js');
    assert.equal(plain.dryRun, true);

    const selected = optionsForDraft(
      { ...draft, components: ['skill/alpha', 'skill/beta'] },
      '/work/project',
      '/work/dist/index.js',
    );
    assert.deepEqual(selected.componentSelection, ['skill/alpha', 'skill/beta']);
  });
});
