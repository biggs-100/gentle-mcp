// Claude Code SessionStart hook (Node only, no shell tools).
// Emits hook JSON whose additionalContext is the static notice naming the
// gentle-mcp MCP server and its health tool, plus — when the built CLI is
// reachable — the project's `context` text (open tasks, skills). The hook
// must never fail the session: on ANY failure it injects the static notice
// only and exits 0.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const staticNotice =
  'gentle-mcp is available in this session: its MCP server is registered and always on. ' +
  'Call the `health` tool (no arguments) whenever you need to confirm gentle-mcp is reachable; ' +
  'it returns {"status":"ok","service":"gentle-mcp"}.';

function readCwdFromStdin() {
  try {
    const raw = readFileSync(0, 'utf8').trim();
    if (raw.length === 0) return process.cwd();
    const parsed = JSON.parse(raw);
    return typeof parsed?.cwd === 'string' && parsed.cwd.length > 0 ? parsed.cwd : process.cwd();
  } catch {
    return process.cwd();
  }
}

function contextFromCli(cwd) {
  try {
    // This file: <repo>/plugins/claude-code/hooks/session-start.mjs.
    // Plugin root is one level up; the built CLI is two levels above that.
    const pluginRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
    const cliPath = resolve(pluginRoot, '..', '..', 'dist', 'cli.js');
    const out = execFileSync(process.execPath, [cliPath, 'context', '--project', cwd], {
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const text = String(out).trim();
    return text.length > 0 ? text : null;
  } catch {
    return null;
  }
}

let additionalContext = staticNotice;
try {
  const contextText = contextFromCli(readCwdFromStdin());
  if (contextText !== null) additionalContext = `${staticNotice}\n\n${contextText}`;
} catch {
  additionalContext = staticNotice;
}

process.stdout.write(
  `${JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'SessionStart',
      additionalContext,
    },
  })}\n`,
);
