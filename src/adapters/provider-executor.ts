import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { LensExecutionRefusedError, MAX_PROMPT_BYTES, composeLensPrompt, extractFindingsJson } from '../domain/review-execution.js';
import type { FindingSeverity, ReviewLens } from '../domain/review.js';
import type { ExecuteLens, ExecutedFinding, LensExecutionRequest, LensExecutionResult } from '../ports/review-executor.js';
import { MAX_RESULT_BYTES } from './command-executor.js';

/** Default wall clock for one provider lens execution. */
export const PROVIDER_DEFAULT_TIMEOUT_MS = 300_000;

/** The environment variable that names the provider runtime (`claude`, `codex`, `pi` or `opencode`). */
export const LENS_PROVIDER_ENV = 'GENTLE_MCP_LENS_PROVIDER';

/** The environment variable that optionally names the provider model. */
export const LENS_PROVIDER_MODEL_ENV = 'GENTLE_MCP_LENS_PROVIDER_MODEL';

/**
 * The environment variable that optionally names the provider binary as a
 * command line (whitespace tokens, double quotes group one token). This is
 * the shipped-edge remedy for hosts where the bare binary name cannot be
 * spawned shell-less — e.g. Windows npm `.cmd`/`.ps1` shims — because the
 * process edge binds `providerExecutorFromEnv()` with no overrides.
 */
export const LENS_PROVIDER_BIN_ENV = 'GENTLE_MCP_LENS_PROVIDER_BIN';

/** Grace between SIGTERM and the SIGKILL escalation after a triggered refusal. */
const KILL_ESCALATION_MS = 2000;

/** The attested identity bound in review.ts: a finding's attestedBy is at most 200 characters. */
const ATTESTED_BY_MAX_CHARS = 200;

/**
 * The provider runtimes this adapter spawns directly. `claude` is captured
 * tool-less by flag (`--tools ""` disables all tools, verified in ADR 0039);
 * `codex` is captured in its read-only sandbox from an empty temp cwd (ADR
 * 0042); `pi` is captured tool-less by flag (`--no-tools`, ADR 0046);
 * `opencode` is captured through an inline agent locked down by config
 * (deny-all, then read/glob/grep only), verified live in ADR 0049.
 */
export type ProviderRuntime = 'claude' | 'codex' | 'pi' | 'opencode';

export interface ProviderExecutorOptions {
  /** Which host CLI is the reviewer executor. */
  readonly runtime: ProviderRuntime;
  /**
   * The binary to spawn, overriding the runtime default name. A command line
   * (whitespace tokens, double quotes group one token) is accepted like the
   * command executor's env form, so a real executable path on Windows (the
   * `.cmd` npm shims cannot be spawned shell-less) or a `node script` fake
   * in tests can be named. Defaults to the runtime's binary name.
   */
  readonly bin?: string;
  /** Model passed with the runtime's model flag and suffixing attestedBy. */
  readonly model?: string;
  /** Wall clock before the execution is refused as `executor_timeout`. */
  readonly timeoutMs?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function extractClaudeText(stdout: string): string {
  try {
    const parsed: unknown = JSON.parse(stdout.trim());
    if (isRecord(parsed) && typeof parsed.result === 'string') return parsed.result;
  } catch {
    // Not the `-p --output-format json` envelope: the raw stdout is the text.
  }
  return stdout;
}

// The claude runtime, finalized against claude 2.1.87's real `--help` on the
// host this feature was built on (ADR 0039): `-p`, `--output-format json`,
// `--model`, and `--tools ""` (the help states `""` disables all tools),
// prompt on stdin. Claude is captured tool-less by flag, so a
// prompt-injected reviewer has no tools to act outside the frozen evidence
// before admission.
const CLAUDE_DEFAULT_BIN = 'claude';

function buildClaudeArgs(model: string | undefined): string[] {
  return [
    '-p',
    '--output-format',
    'json',
    ...(model !== undefined ? ['--model', model] : []),
    '--tools',
    '',
  ];
}

// The codex runtime, finalized against codex-cli 0.144.0's real
// `codex exec --help` on the host this feature was built on (ADR 0042):
// `exec` subcommand, prompt read from stdin when no PROMPT argument is given,
// `-s/--sandbox read-only`, `--ephemeral`, `--skip-git-repo-check`, `-m/--model`,
// and `-o/--output-last-message <FILE>` for the agent's last message. No
// prompt positional (stdin delivery), no `--dangerously-*` flags ever.
const CODEX_DEFAULT_BIN = 'codex';

function buildCodexArgs(model: string | undefined, lastMessagePath: string): string[] {
  return [
    'exec',
    '--sandbox',
    'read-only',
    '--ephemeral',
    '--skip-git-repo-check',
    '-o',
    lastMessagePath,
    ...(model !== undefined ? ['--model', model] : []),
  ];
}

// The pi runtime, finalized against pi 1.10.0's real `--help` on the host
// this feature was built on (ADR 0046): `-p/--print` non-interactive mode,
// `--mode text` (default output mode), `--model`, `@files...` inclusion in
// the initial message, and the tool-restriction flags `--no-tools` (disable
// all tools), `--no-mcp`, `--no-extensions`, `--no-context-files`, plus
// `--no-session` (ephemeral). The help never claims stdin prompt delivery,
// and a positional prompt argument would break at the 4 MiB prompt budget
// (Windows command-line limits), so the composed prompt travels as a
// `@prompt.txt` file inside the per-execution temp cwd (see the pi branch
// in `createProviderExecutor`). Pi offers no last-message file flag in its
// help, so the admitted text is stdout in `--mode text`.
const PI_DEFAULT_BIN = 'pi';

const PI_PROMPT_FILE = 'prompt.txt';

function buildPiArgs(model: string | undefined): string[] {
  return [
    '-p',
    '--mode',
    'text',
    '--no-tools',
    '--no-mcp',
    '--no-session',
    '--no-context-files',
    '--no-extensions',
    ...(model !== undefined ? ['--model', model] : []),
    `@${PI_PROMPT_FILE}`,
  ];
}

// The opencode runtime, finalized against opencode 2.5.1 on the host this
// feature was built on (ADR 0049): `run` takes the message as argv
// (`[<message...>]`), `--agent <name>` selects an agent, `--model/-m` names
// the model, and `--file/-f <path>` attaches a file. `run --help` offers no
// tool-restriction flag, so restriction comes from the inline agent's config
// (OPENCODE_CONFIG below), whose permissions were verified live: with
// deny-all then read/glob/grep allow, shell and write attempts were refused
// and no file was created. A composed prompt (up to 4 MiB) cannot travel on
// Windows argv, so the fixed OPENCODE_MESSAGE points the model at
// OPENCODE_PROMPT_FILE, attached with `-f` (read is allowed to the agent).
const OPENCODE_DEFAULT_BIN = 'opencode';

const OPENCODE_PROMPT_FILE = 'prompt.txt';

const OPENCODE_CONFIG_FILE = 'opencode.json';

const OPENCODE_AGENT_NAME = 'gentle-reviewer';

const OPENCODE_MESSAGE = 'Read the attached prompt file and answer exactly as it asks: one JSON object, nothing else.';

// The inline agent's lockdown, written to OPENCODE_CONFIG_FILE in the spawn
// cwd. Verified live on opencode 2.5.1 (ADR 0049): with these permissions a
// shell attempt and a write attempt were refused and no file was created.
// Deny-all first, then exactly the three read-only tools the reviewer needs:
// read (for the attached prompt file), glob and grep. No MCP tools are
// exposed because the reviewer needs none.
const OPENCODE_CONFIG = {
  $schema: 'https://opencode.ai/config.json',
  agents: {
    [OPENCODE_AGENT_NAME]: {
      description: 'Read-only reviewer',
      mode: 'primary',
      permissions: [
        { action: '*', resource: '*', effect: 'deny' },
        { action: 'read', resource: '*', effect: 'allow' },
        { action: 'glob', resource: '*', effect: 'allow' },
        { action: 'grep', resource: '*', effect: 'allow' },
      ],
    },
  },
} as const;

function buildOpencodeArgs(model: string | undefined): string[] {
  return [
    // `run` is the headless subcommand that owns --agent/--model/-f; without
    // it the CLI rejects every flag (caught by the first live capture, 0074).
    'run',
    '--agent',
    OPENCODE_AGENT_NAME,
    ...(model !== undefined ? ['--model', model] : []),
    '-f',
    OPENCODE_PROMPT_FILE,
    OPENCODE_MESSAGE,
  ];
}

/**
 * Split a bin command line into tokens: whitespace separates tokens outside
 * double quotes, double quotes group a token and are stripped, and `\"` is a
 * literal quote. Same rules as the command executor's env value, so a
 * `node script` fake or a spaced executable path resolves the same way.
 */
function splitBinCommandLine(value: string): string[] {
  const tokens: string[] = [];
  let token = '';
  let hasToken = false;
  let inQuotes = false;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    if (ch === '\\' && value[i + 1] === '"') {
      token += '"';
      hasToken = true;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      hasToken = true;
      continue;
    }
    if (!inQuotes && /\s/.test(ch)) {
      if (hasToken) {
        tokens.push(token);
        token = '';
        hasToken = false;
      }
      continue;
    }
    token += ch;
    hasToken = true;
  }
  if (hasToken) tokens.push(token);
  return tokens;
}

function describeError(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? `${code}: ${error.message}` : error.message;
  }
  return String(error);
}

function runProvider(
  command: string,
  args: readonly string[],
  stdinText: string | null,
  timeoutMs: number,
  label: string,
  cwd?: string,
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    let child;
    try {
      child = spawn(command, [...args], {
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true,
        ...(cwd !== undefined ? { cwd } : {}),
      });
    } catch (error) {
      reject(new LensExecutionRefusedError('executor_unavailable', `${label} could not be spawned: ${describeError(error)}`));
      return;
    }
    let settled = false;
    // A refusal already decided at trigger time (timeout or stdout cap).
    // Once set, stdout/stderr chunks are dropped so memory stays bounded
    // while the child is being stopped, and the refusal is delivered on the
    // child's `close` event — never at kill initiation — so no refusal is
    // observed while the provider process is still alive.
    let triggered: LensExecutionRefusedError | null = null;
    let timer: NodeJS.Timeout | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    let stdout = '';
    let stdoutBytes = 0;
    let stderr = '';
    const settle = (error: LensExecutionRefusedError | null, value?: string): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      if (killTimer !== undefined) clearTimeout(killTimer);
      if (error !== null) {
        reject(error);
        return;
      }
      resolve(value as string);
    };
    const trigger = (error: LensExecutionRefusedError): void => {
      if (settled || triggered !== null) return;
      triggered = error;
      try {
        child.kill('SIGTERM');
      } catch {
        // The child is already gone; its `close` event still delivers.
      }
      killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // Already gone; `close` delivers the triggered refusal.
        }
      }, KILL_ESCALATION_MS);
      killTimer.unref?.();
    };
    timer = setTimeout(() => {
      trigger(new LensExecutionRefusedError('executor_timeout', `${label} produced no result within ${timeoutMs} ms`));
    }, timeoutMs);
    timer.unref?.();
    child.on('error', (error) => {
      // A spawn error has no child to wait for: settle immediately. After a
      // trigger, `close` owns delivery of the already-decided refusal.
      if (triggered !== null) return;
      settle(new LensExecutionRefusedError('executor_unavailable', `${label} could not be spawned: ${describeError(error)}`));
    });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (settled || triggered !== null) return;
      stdout += chunk;
      stdoutBytes += Buffer.byteLength(chunk, 'utf8');
      if (stdoutBytes > MAX_RESULT_BYTES) {
        trigger(
          new LensExecutionRefusedError('malformed_result', `${label} printed more than ${MAX_RESULT_BYTES} bytes on stdout`),
        );
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      if (settled || triggered !== null) return;
      if (stderr.length < 4096) stderr += chunk;
    });
    child.on('close', (code) => {
      // A triggered refusal stands whatever the close code is: a kill never
      // converts a timeout/oversize outcome into a success or a new code.
      if (triggered !== null) {
        settle(triggered);
        return;
      }
      if (code !== 0) {
        const detail = stderr.trim().length > 0 ? `: ${stderr.trim().slice(0, 500)}` : '';
        settle(new LensExecutionRefusedError('executor_unavailable', `${label} exited with code ${code}${detail}`));
        return;
      }
      settle(null, stdout);
    });
    // A provider that exits before reading its stdin makes the write fail
    // with EPIPE; the close/error path above already reports the real outcome.
    child.stdin.on('error', () => undefined);
    if (stdinText === null) child.stdin.end();
    else child.stdin.end(stdinText);
  });
}

function parseProviderResult(extracted: unknown, runtime: ProviderRuntime, attestedBy: string): LensExecutionResult {
  const label = `${runtime} provider`;
  if (extracted === null) {
    throw new LensExecutionRefusedError('malformed_result', `${label} result carries no findings JSON`);
  }
  if (!isRecord(extracted)) {
    throw new LensExecutionRefusedError('malformed_result', `${label} result must be a JSON object`);
  }
  const rawFindings = extracted.findings;
  if (!Array.isArray(rawFindings)) {
    throw new LensExecutionRefusedError('malformed_result', `${label} result findings must be an array`);
  }
  const findings: ExecutedFinding[] = rawFindings.map((entry, index) => {
    const at = `findings[${index}]`;
    if (!isRecord(entry)) {
      throw new LensExecutionRefusedError('malformed_result', `${label} ${at} must be an object`);
    }
    if (typeof entry.lens !== 'string' || typeof entry.severity !== 'string' || typeof entry.message !== 'string') {
      throw new LensExecutionRefusedError('malformed_result', `${label} ${at} needs a string lens, severity and message`);
    }
    if (entry.path !== undefined && typeof entry.path !== 'string') {
      throw new LensExecutionRefusedError('malformed_result', `${label} ${at}.path must be a string when present`);
    }
    if (entry.line !== undefined && (typeof entry.line !== 'number' || !Number.isInteger(entry.line))) {
      throw new LensExecutionRefusedError('malformed_result', `${label} ${at}.line must be an integer when present`);
    }
    return {
      lens: entry.lens as ReviewLens,
      severity: entry.severity as FindingSeverity,
      ...(entry.path !== undefined ? { path: entry.path as string } : {}),
      ...(entry.line !== undefined ? { line: entry.line as number } : {}),
      message: entry.message,
    };
  });
  return { attestedBy, findings };
}

/**
 * The provider adapter for the lens-execution port: spawn the host CLI named
 * by `runtime` (shell-less argv, never a shell string; `claude` captured
 * tool-less via `--tools ""`, `codex` captured in its read-only sandbox from
 * a fresh empty temp cwd — see ADR 0042; `pi` captured tool-less via
 * `--no-tools` with the prompt delivered as `@prompt.txt` in its temp cwd —
 * see ADR 0046; `opencode` captured through an inline agent locked down by
 * config with the prompt delivered as `-f prompt.txt` in its temp cwd — see
 * ADR 0049), feed it the composed lens prompt (stdin for claude/codex, a file
 * for pi/opencode), and admit what it prints (claude, pi, opencode) or writes
 * to its `-o` last-message file (codex) through the same extraction and shape
 * checks as the command
 * adapter. Every failure maps onto the closed refusal set and nothing else:
 * an over-budget prompt is refused before any spawn
 * (`context_budget_exceeded`), a spawn error or non-zero exit is
 * `executor_unavailable`, an over-time run is `executor_timeout`, and a
 * result with no findings JSON (or over the 8 MiB stdout cap) is
 * `malformed_result`. The adapter only checks shape and field types; the
 * domain validator owns the lens, severity, message, path and line rules,
 * exactly as on the command and relay transports.
 */
export function createProviderExecutor(options: ProviderExecutorOptions): ExecuteLens {
  if (
    options.runtime !== 'claude' &&
    options.runtime !== 'codex' &&
    options.runtime !== 'pi' &&
    options.runtime !== 'opencode'
  ) {
    throw new Error(
      `unknown lens provider runtime: ${String(options.runtime)} (supported providers: claude, codex, pi, opencode)`,
    );
  }
  const model = options.model?.trim();
  const effectiveModel = model !== undefined && model.length > 0 ? model : undefined;
  const timeoutMs = options.timeoutMs ?? PROVIDER_DEFAULT_TIMEOUT_MS;
  const defaultBin =
    options.runtime === 'codex'
      ? CODEX_DEFAULT_BIN
      : options.runtime === 'pi'
        ? PI_DEFAULT_BIN
        : options.runtime === 'opencode'
          ? OPENCODE_DEFAULT_BIN
          : CLAUDE_DEFAULT_BIN;
  const [command, ...binArgs] = splitBinCommandLine(options.bin?.trim() ?? defaultBin);
  if (command === undefined || command.length === 0) {
    throw new Error(`lens provider \"${options.runtime}\" names no binary: ${JSON.stringify(options.bin)}`);
  }
  // The identity is bound to every admitted finding; the 200-character bound
  // is the finding rule's, so a pathological model name is clipped here
  // instead of failing admission later (the command adapter does the same).
  const attestedBy = `provider:${options.runtime}${effectiveModel !== undefined ? `:${effectiveModel}` : ''}`.slice(
    0,
    ATTESTED_BY_MAX_CHARS,
  );
  const label = `${options.runtime} provider`;

  return async (request: LensExecutionRequest): Promise<LensExecutionResult> => {
    const prompt = composeLensPrompt(request);
    const promptBytes = Buffer.byteLength(prompt, 'utf8');
    if (promptBytes > MAX_PROMPT_BYTES) {
      throw new LensExecutionRefusedError(
        'context_budget_exceeded',
        `composed lens prompt is ${promptBytes} bytes (limit ${MAX_PROMPT_BYTES}); ` +
          'the evidence is never truncated, so this candidate cannot be reviewed by one execution',
      );
    }
    if (options.runtime === 'codex') {
      // A fresh empty temp dir per execution is the spawn cwd and holds the
      // `-o` last-message file. The composed prompt already embeds patch +
      // manifest, so the reviewer needs no live worktree; running in an empty
      // dir blinds repo reads by USAGE (the sandbox still permits reads —
      // ADR 0042 names that residual plainly). The dir is removed in
      // `finally` on every outcome, after the child has settled on close.
      let tempDir: string;
      try {
        tempDir = await mkdtemp(join(tmpdir(), 'gentle-mcp-codex-'));
      } catch (error) {
        throw new LensExecutionRefusedError(
          'executor_unavailable',
          `${label} could not create its temp working directory: ${describeError(error)}`,
        );
      }
      const lastMessagePath = join(tempDir, 'last-message.txt');
      try {
        const args = [...binArgs, ...buildCodexArgs(effectiveModel, lastMessagePath)];
        // Stdout is kept only for error tails inside the runner (non-zero
        // exit, timeout, stdout cap); the admitted result comes from `-o`.
        await runProvider(command, args, prompt, timeoutMs, label, tempDir);
        // Bound the `-o` read by stat before reading, mirroring the stdout
        // cap: an oversized last-message file is refused by size, not by
        // being read whole into memory first.
        let resultSize: number;
        try {
          resultSize = (await stat(lastMessagePath)).size;
        } catch {
          throw new LensExecutionRefusedError(
            'malformed_result',
            `${label} result file is missing or unreadable after a successful exit`,
          );
        }
        if (resultSize > MAX_RESULT_BYTES) {
          throw new LensExecutionRefusedError(
            'malformed_result',
            `${label} result file is ${resultSize} bytes (limit ${MAX_RESULT_BYTES})`,
          );
        }
        let text: string;
        try {
          text = await readFile(lastMessagePath, 'utf8');
        } catch {
          throw new LensExecutionRefusedError(
            'malformed_result',
            `${label} result file is missing or unreadable after a successful exit`,
          );
        }
        return parseProviderResult(extractFindingsJson(text), options.runtime, attestedBy);
      } finally {
        await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
    if (options.runtime === 'pi') {
      // A fresh temp dir per execution is the spawn cwd and holds the
      // `@prompt.txt` prompt file — the only entry at spawn. Pi's help
      // verifies `@files...` inclusion in the initial message but never
      // claims stdin delivery, and a positional prompt would break at the
      // 4 MiB budget on Windows command-line limits, so `@file` is the
      // delivery surface (ADR 0046). `--no-tools`/`--no-mcp`/
      // `--no-extensions` leave the reviewer tool-less; `--no-session`
      // keeps it ephemeral and `--no-context-files` stops AGENTS.md /
      // CLAUDE.md discovery from the temp cwd. The dir is removed in
      // `finally` on every outcome, after the child has settled on close.
      let tempDir: string;
      try {
        tempDir = await mkdtemp(join(tmpdir(), 'gentle-mcp-pi-'));
      } catch (error) {
        throw new LensExecutionRefusedError(
          'executor_unavailable',
          `${label} could not create its temp working directory: ${describeError(error)}`,
        );
      }
      try {
        try {
          await writeFile(join(tempDir, PI_PROMPT_FILE), prompt, 'utf8');
        } catch (error) {
          throw new LensExecutionRefusedError(
            'executor_unavailable',
            `${label} could not write its prompt file: ${describeError(error)}`,
          );
        }
        const args = [...binArgs, ...buildPiArgs(effectiveModel)];
        const stdout = await runProvider(command, args, null, timeoutMs, label, tempDir);
        return parseProviderResult(extractFindingsJson(stdout), options.runtime, attestedBy);
      } finally {
        await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
    if (options.runtime === 'opencode') {
      // A fresh temp dir per execution is the spawn cwd: it holds the
      // composed prompt (OPENCODE_PROMPT_FILE, attached with `-f` because
      // `run` takes its message as argv and Windows argv cannot carry
      // multi-MiB prompts) and the inline-agent config (OPENCODE_CONFIG_FILE)
      // whose lockdown is verified in ADR 0049. The fixed argv message tells
      // the model to read the file. The shared runner keeps every guarantee
      // unchanged: budget check before spawn, shell-less spawn, timeout,
      // stdout cap, settle-on-close, refusal mapping. The dir is removed in
      // `finally` on every outcome, after the child has settled on close.
      let tempDir: string;
      try {
        tempDir = await mkdtemp(join(tmpdir(), 'gentle-mcp-opencode-'));
      } catch (error) {
        throw new LensExecutionRefusedError(
          'executor_unavailable',
          `${label} could not create its temp working directory: ${describeError(error)}`,
        );
      }
      try {
        try {
          await writeFile(join(tempDir, OPENCODE_PROMPT_FILE), prompt, 'utf8');
          await writeFile(join(tempDir, OPENCODE_CONFIG_FILE), JSON.stringify(OPENCODE_CONFIG, null, 2), 'utf8');
        } catch (error) {
          throw new LensExecutionRefusedError(
            'executor_unavailable',
            `${label} could not write its prompt or agent config file: ${describeError(error)}`,
          );
        }
        const args = [...binArgs, ...buildOpencodeArgs(effectiveModel)];
        const stdout = await runProvider(command, args, null, timeoutMs, label, tempDir);
        return parseProviderResult(extractFindingsJson(stdout), options.runtime, attestedBy);
      } finally {
        await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
    const args = [...binArgs, ...buildClaudeArgs(effectiveModel)];
    const stdout = await runProvider(command, args, prompt, timeoutMs, label);
    const text = extractClaudeText(stdout);
    return parseProviderResult(extractFindingsJson(text), options.runtime, attestedBy);
  };
}

/**
 * Resolve the provider lens executor from the environment. Three variables:
 * `GENTLE_MCP_LENS_PROVIDER` names the runtime (`claude`, `codex`, `pi` or
 * `opencode`; trimmed and case-insensitive); `GENTLE_MCP_LENS_PROVIDER_MODEL`
 * optionally
 * names the model (trimmed); `GENTLE_MCP_LENS_PROVIDER_BIN` optionally names
 * the binary command line (trimmed, tokenized exactly like the `bin` option:
 * whitespace tokens, double quotes group one token) — the remedy, reachable
 * from the shipped edge, for hosts where the bare default name cannot be
 * spawned shell-less (Windows npm `.cmd`/`.ps1` shims). Bin precedence:
 * the explicit `bin` override argument wins over
 * `GENTLE_MCP_LENS_PROVIDER_BIN`, which wins over the default binary name.
 * Unset or blank provider means no provider executor is configured. An
 * unknown non-blank provider throws a plain Error
 * naming it and listing the supported providers: failing loud at startup
 * beats silently misbinding the reviewer identity.
 */
export function providerExecutorFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  overrides: { readonly bin?: string; readonly timeoutMs?: number } = {},
): ExecuteLens | undefined {
  const raw = env[LENS_PROVIDER_ENV]?.trim();
  if (raw === undefined || raw.length === 0) return undefined;
  const runtime = raw.toLowerCase();
  if (runtime !== 'claude' && runtime !== 'codex' && runtime !== 'pi' && runtime !== 'opencode') {
    throw new Error(
      `unknown ${LENS_PROVIDER_ENV} "${raw}": supported providers are "claude", "codex", "pi", "opencode"; refusing to misbind the lens reviewer`,
    );
  }
  const model = env[LENS_PROVIDER_MODEL_ENV]?.trim();
  const envBin = env[LENS_PROVIDER_BIN_ENV]?.trim();
  const bin = overrides.bin ?? (envBin !== undefined && envBin.length > 0 ? envBin : undefined);
  return createProviderExecutor({
    runtime,
    ...(bin !== undefined ? { bin } : {}),
    ...(model !== undefined && model.length > 0 ? { model } : {}),
    ...(overrides.timeoutMs !== undefined ? { timeoutMs: overrides.timeoutMs } : {}),
  });
}
