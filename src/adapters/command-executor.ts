import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { basename } from 'node:path';

import { LensExecutionRefusedError } from '../domain/review-execution.js';
import type { FindingSeverity, ReviewLens } from '../domain/review.js';
import type { ExecuteLens, ExecutedFinding, LensExecutionRequest, LensExecutionResult } from '../ports/review-executor.js';

/**
 * The composed prompt budget: the lens instruction, the frozen manifest and
 * the patch must fit in 4 MiB of UTF-8 bytes. An over-budget prompt is
 * refused before the command is spawned - the evidence is never truncated,
 * so a lens that cannot see the whole candidate must fail loudly instead of
 * reviewing half of it.
 */
export const MAX_PROMPT_BYTES = 4 * 1024 * 1024;

/** Bound on the result an executor may print, so a runaway tool cannot fill memory. */
export const MAX_RESULT_BYTES = 8 * 1024 * 1024;

/** Default wall clock for one lens execution. */
export const DEFAULT_EXECUTOR_TIMEOUT_MS = 120_000;

/**
 * One paragraph per lens, taken verbatim from `skills/review/references/lenses.md`
 * (the bullets of each lens joined into a paragraph). The executor receives
 * the paragraph of the lens it was asked for, so the checklist lives in the
 * skill file and only this copy travels with the prompt.
 */
const LENS_INSTRUCTIONS: Record<ReviewLens, string> = {
  risk:
    'What can break if this ships as-is: data loss, security exposure, irreversible side effects, surprising cost. ' +
    'Boundaries touched for the first time, new external inputs, new persisted state. ' +
    'Anything that would be hard or impossible to undo after merge.',
  readability:
    'Can the next reader tell what changed and why without archaeology? ' +
    "Names, structure and comments match the surrounding code's conventions. " +
    'Dead code, commented-out blocks, or mystery flags left behind.',
  reliability:
    'Error paths: what happens on failure, timeout, partial write, empty input? ' +
    'Concurrent or repeated runs: idempotent where it must be, loud where it must not silently succeed. ' +
    'Tests actually cover the new behavior, including the failure edge.',
  resilience:
    'Degradation: when a dependency or input is unavailable, does the change fail safe, retry boundedly, or cascade? ' +
    'Limits and caps on unbounded work (loops, retries, file sizes, memory). ' +
    'Observability: would we notice, from logs or state, that this broke?',
};

/** The attested identity bound in review.ts: a finding's attestedBy is at most 200 characters. */
const ATTESTED_BY_MAX_CHARS = 200;

/** The environment variable that names the command line one lens execution spawns. */
export const LENS_EXECUTOR_ENV = 'GENTLE_MCP_LENS_EXECUTOR';

export interface CommandExecutorOptions {
  /** The executable to run. Never a shell string: it is spawned as argv[0]. */
  command: string;
  /** Arguments passed as an array, never shell-interpolated. Defaults to none. */
  args?: readonly string[];
  /** Wall clock before the execution is refused as `executor_timeout`. */
  timeoutMs?: number;
}

function describeError(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? `${code}: ${error.message}` : error.message;
  }
  return String(error);
}

function manifestText(request: LensExecutionRequest): string {
  if (request.frozenFiles.length === 0) return '(no frozen files)';
  return request.frozenFiles
    .map(
      (file) =>
        `- ${file.path} sha256=${file.sha256} size=${file.size} lines=${file.lineCount}` +
        `${file.deleted === true ? ' (deleted)' : ''}${file.binary === true ? ' (binary)' : ''}`,
    )
    .join('\n');
}

/**
 * Compose the one prompt one lens receives: the lens instruction, the frozen
 * candidate (review id, base, diff hash, manifest) and the patch, followed by
 * the exact output contract. Deterministic for a given request, so the same
 * frozen candidate always composes the same bytes.
 */
export function composeLensPrompt(request: LensExecutionRequest): string {
  const instruction = LENS_INSTRUCTIONS[request.lens];
  if (instruction === undefined) {
    throw new Error(`unknown review lens: ${String(request.lens)}`);
  }
  return [
    `You are executing one review lens: ${request.lens}.`,
    instruction,
    `Review this frozen candidate: review ${request.reviewId}, base ${request.baseRef.length > 0 ? request.baseRef : '(unborn HEAD)'}, diff ${request.diffSha256}.`,
    `Frozen manifest:\n${manifestText(request)}`,
    `Patch:\n${request.patch}`,
    'Respond with one JSON object on stdout and nothing else:',
    `{"findings":[{"lens":"${request.lens}","severity":"blocker|warning|suggestion","path":"relative/path","line":1,"message":"..."}]}`,
    'Omit path and line when the finding is not tied to one file.',
    'A lens that found nothing is never silence: report exactly one suggestion finding whose message begins with "clean:" and states that this lens found nothing, because the review seals on one finding per planned lens.',
  ].join('\n\n');
}

function parseLensResult(stdout: string, command: string): LensExecutionResult {
  const text = stdout.trim();
  if (text.length === 0) {
    throw new LensExecutionRefusedError('malformed_result', `${command} printed nothing on stdout`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new LensExecutionRefusedError('malformed_result', `${command} stdout is not JSON`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new LensExecutionRefusedError('malformed_result', `${command} stdout must be a JSON object`);
  }
  const rawFindings = (parsed as Record<string, unknown>).findings;
  if (!Array.isArray(rawFindings)) {
    throw new LensExecutionRefusedError('malformed_result', `${command} result findings must be an array`);
  }
  const findings: ExecutedFinding[] = rawFindings.map((entry, index) => {
    const at = `findings[${index}]`;
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new LensExecutionRefusedError('malformed_result', `${command} ${at} must be an object`);
    }
    const finding = entry as Record<string, unknown>;
    if (typeof finding.lens !== 'string' || typeof finding.severity !== 'string' || typeof finding.message !== 'string') {
      throw new LensExecutionRefusedError('malformed_result', `${command} ${at} needs a string lens, severity and message`);
    }
    if (finding.path !== undefined && typeof finding.path !== 'string') {
      throw new LensExecutionRefusedError('malformed_result', `${command} ${at}.path must be a string when present`);
    }
    if (finding.line !== undefined && (typeof finding.line !== 'number' || !Number.isInteger(finding.line))) {
      throw new LensExecutionRefusedError('malformed_result', `${command} ${at}.line must be an integer when present`);
    }
    return {
      lens: finding.lens as ReviewLens,
      severity: finding.severity as FindingSeverity,
      ...(finding.path !== undefined ? { path: finding.path as string } : {}),
      ...(finding.line !== undefined ? { line: finding.line as number } : {}),
      message: finding.message,
    };
  });
  // The identity is bound to every admitted finding; the 200-character bound
  // is the finding rule's, so a pathological executable name is clipped here
  // instead of failing admission later.
  return { attestedBy: `command:${basename(command)}`.slice(0, ATTESTED_BY_MAX_CHARS), findings };
}

function runCommand(
  command: string,
  args: readonly string[],
  prompt: string,
  timeoutMs: number,
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    let child;
    try {
      child = spawn(command, [...args], { stdio: ['pipe', 'pipe', 'pipe'], shell: false, windowsHide: true });
    } catch (error) {
      reject(
        new LensExecutionRefusedError('executor_unavailable', `${command} could not be spawned: ${describeError(error)}`),
      );
      return;
    }
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    let stdout = '';
    let stderr = '';
    const settle = (error: LensExecutionRefusedError | null, value?: string): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      if (error !== null) {
        child.kill();
        reject(error);
        return;
      }
      resolve(value as string);
    };
    timer = setTimeout(() => {
      settle(new LensExecutionRefusedError('executor_timeout', `${command} produced no result within ${timeoutMs} ms`));
    }, timeoutMs);
    timer.unref?.();
    child.on('error', (error) => {
      settle(
        new LensExecutionRefusedError('executor_unavailable', `${command} could not be spawned: ${describeError(error)}`),
      );
    });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
      if (Buffer.byteLength(stdout, 'utf8') > MAX_RESULT_BYTES) {
        settle(
          new LensExecutionRefusedError(
            'malformed_result',
            `${command} printed more than ${MAX_RESULT_BYTES} bytes on stdout`,
          ),
        );
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      if (stderr.length < 4096) stderr += chunk;
    });
    child.on('close', (code) => {
      if (code !== 0) {
        const detail = stderr.trim().length > 0 ? `: ${stderr.trim().slice(0, 500)}` : '';
        settle(
          new LensExecutionRefusedError('executor_unavailable', `${command} exited with code ${code}${detail}`),
        );
        return;
      }
      settle(null, stdout);
    });
    // A command that exits before reading its stdin makes the write fail with
    // EPIPE; the close/error path above already reports the real outcome.
    child.stdin.on('error', () => undefined);
    child.stdin.end(prompt);
  });
}

/**
 * The command adapter for the lens-execution port: spawn `command` with
 * `args` (an argv array, never a shell string), write the composed prompt to
 * its stdin and read one JSON result from its stdout. Every failure is a
 * typed refusal from `EXECUTION_REFUSALS`: a prompt over 4 MiB is refused
 * before the spawn (`context_budget_exceeded`), a spawn error or non-zero
 * exit is `executor_unavailable`, an over-time run is `executor_timeout`, and
 * anything that is not `{ findings: [...] }` is `malformed_result`. The
 * adapter only checks shape and field types; the domain validator owns the
 * lens, severity, message, path and line rules.
 */
export function createCommandExecutor(options: CommandExecutorOptions): ExecuteLens {
  const { command, args = [], timeoutMs = DEFAULT_EXECUTOR_TIMEOUT_MS } = options;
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
    const stdout = await runCommand(command, args, prompt, timeoutMs);
    return parseLensResult(stdout, command);
  };
}

/**
 * Split a configured command line into tokens: whitespace separates tokens
 * outside double quotes, double quotes group a token and are stripped, and
 * `\"` is a literal quote. Backslashes are otherwise literal, so Windows
 * paths pass through untouched. An unterminated quote groups to the end of
 * the value rather than refusing — the spawn then reports the bad path.
 */
function splitCommandLine(value: string): string[] {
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

/**
 * Resolve the configured lens executor from the environment. The value is
 * a command line: the first token is the command, the rest are its
 * arguments, and the prompt reaches it on stdin. For back-compat, a value
 * that exists wholesale as a path on disk is treated as the command with
 * no arguments — checked before splitting, with one pair of surrounding
 * quotes stripped for that check — so a bare executable path containing
 * spaces (for example under `C:\Program Files`) keeps working unquoted.
 * The remaining spaces limitation: an unquoted path containing spaces
 * splits at the spaces unless it exists wholesale, so quote such a path;
 * the quoted wholesale check resolves a quoted existing path as one
 * command. Unset, blank, or a value yielding no command (quotes-only)
 * means no executor is configured: `review_execute` then reports
 * `executor_unavailable` instead of guessing a host binary and spawning
 * something nobody asked for.
 */
export function commandExecutorFromEnv(env: NodeJS.ProcessEnv = process.env): ExecuteLens | undefined {
  const raw = env[LENS_EXECUTOR_ENV]?.trim();
  if (raw === undefined || raw.length === 0) return undefined;
  if (existsSync(raw)) return createCommandExecutor({ command: raw });
  if (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')) {
    const unquoted = raw.slice(1, -1);
    if (existsSync(unquoted)) return createCommandExecutor({ command: unquoted });
  }
  const [command, ...args] = splitCommandLine(raw);
  if (command === undefined || command.trim().length === 0) return undefined;
  return createCommandExecutor({ command, args });
}
