import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { render } from 'ink-testing-library';
import { createElement } from 'react';

import { TuiApp } from '../../dist/tui/app.js';
import { runTui } from '../../dist/tui/run.js';

/**
 * Render the app and wait for its first frame. Returns the ink-testing-library
 * instance plus a `waitFor` bound to its latest committed frame.
 */
async function renderApp(onExit: () => void = () => {}) {
  const instance = render(createElement(TuiApp, { version: '1.1.0', onExit }));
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

describe('TUI app shell', () => {
  test('renders the header, the 4 menu items and the footer keys', async () => {
    const { lastFrame } = await renderApp();
    const frame = lastFrame();
    for (const label of ['Setup', 'Status', 'Uninstall', 'Exit']) {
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
    const { stdin, waitFor } = await renderApp(() => {
      exits += 1;
    });
    // Wrap up from Setup to Exit, then Enter.
    stdin.write('\u001B[A');
    await waitFor((frame) => pointerLine(frame, 'Exit') !== undefined);
    stdin.write('\r');
    await waitFor(() => exits === 1);
    assert.equal(exits, 1);
  });

  test('Enter on Setup shows the placeholder and Esc returns to the menu', async () => {
    const { stdin, waitFor } = await renderApp();
    stdin.write('\r');
    let frame = await waitFor((current) => /coming in the next slice/i.test(current));
    assert.ok(frame.includes('Setup'), `placeholder must keep the title; frame:\n${frame}`);
    assert.ok(!frame.includes('Uninstall'), `placeholder must replace the menu; frame:\n${frame}`);

    stdin.write('\u001B');
    frame = await waitFor((current) => current.includes('Uninstall'));
    assert.ok(!/coming in the next slice/i.test(frame), `placeholder must be gone; frame:\n${frame}`);
  });

  test('q exits from the menu', async () => {
    let exits = 0;
    const { stdin, waitFor } = await renderApp(() => {
      exits += 1;
    });
    stdin.write('q');
    await waitFor(() => exits === 1);
  });
});

describe('runTui', () => {
  test('renders the shell on an interactive terminal and resolves 0 once it exits', async () => {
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
    const code = await runTui({
      stdin: { isTTY: true } as any,
      stdout: { isTTY: true } as any,
      render: fakeRender as any,
    });
    assert.equal(code, 0);
    assert.equal(captured.type, TuiApp);
    assert.equal(captured.props.version, '1.1.0');
    assert.equal(typeof captured.props.onExit, 'function');
    captured.props.onExit();
    assert.equal(unmounted, 1, 'the Exit path must actually tear the app down');
  });
});
