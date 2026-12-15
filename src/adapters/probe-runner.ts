import { spawn } from 'node:child_process';

import { ProbeTreeRefusedError, REPLAY_MAX_STDOUT_BYTES, REPLAY_TIMEOUT_MS } from '../domain/probe-tree.js';
import type { ProbeCommandResult, RunProbeCommand } from '../ports/probe-tree.js';

/** Bounded stderr tail kept for refusal messages only. */
const STDERR_TAIL_CHARS = 4096;

function describeError(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? `${code}: ${error.message}` : error.message;
  }
  return String(error);
}

/**
 * The probe-command adapter (ADR 0035): spawn the claimed argv without a
 * shell inside the forced cwd (the fresh verified probe tree), stdin
 * closed, and capture `{ exitCode, stdout, stderr }`.
 *
 * Discipline mirrors `command-executor.ts`: settled-once, timer `unref`,
 * EPIPE swallow on stdin. Every failure is a typed `ProbeTreeRefusedError`
 * and never a silent truncation: a timeout kills and refuses
 * `replay_timeout`, a spawn error refuses `replay_unavailable`, and stdout
 * over `maxStdoutBytes` (default `REPLAY_MAX_STDOUT_BYTES`) refuses
 * `replay_output_too_large`. The exit code comes from the close event; a
 * signal death yields `exitCode: null`. A kill refusal is delivered on the
 * close event (with a hard-kill grace fallback), never before the process
 * is dead: the caller disposes the probe tree as soon as this promise
 * settles, and on Windows a still-dying child would keep that tree locked.
 */
export function createProbeCommandRunner(): RunProbeCommand {
  return async (request): Promise<ProbeCommandResult> => {
    const argv = request.argv;
    if (argv.length === 0 || typeof argv[0] !== 'string' || argv[0].length === 0) {
      throw new ProbeTreeRefusedError('replay_malformed', 'replay argv must carry a command as argv[0]');
    }
    const command = argv[0];
    const timeoutMs = request.timeoutMs ?? REPLAY_TIMEOUT_MS;
    const maxStdoutBytes = request.maxStdoutBytes ?? REPLAY_MAX_STDOUT_BYTES;
    return new Promise<ProbeCommandResult>((resolve, reject) => {
      let child;
      try {
        child = spawn(command, argv.slice(1), {
          cwd: request.cwd,
          shell: false,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        });
      } catch (error) {
        reject(
          new ProbeTreeRefusedError('replay_unavailable', `${command} could not be spawned: ${describeError(error)}`),
        );
        return;
      }
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      let killTimer: NodeJS.Timeout | undefined;
      let pendingRefusal: ProbeTreeRefusedError | null = null;
      const stdoutChunks: Buffer[] = [];
      let stdoutBytes = 0;
      let stderr = '';
      const settle = (error: ProbeTreeRefusedError | null, value?: ProbeCommandResult): void => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        if (killTimer !== undefined) clearTimeout(killTimer);
        if (error !== null) {
          reject(error);
          return;
        }
        resolve(value as ProbeCommandResult);
      };
      // Kill now, refuse on close: a refusal delivered while the child is
      // still dying would let the caller dispose a probe tree the child
      // has locked (Windows). The grace timer hard-kills and then refuses
      // anyway, so a child ignoring SIGTERM cannot hang the replay.
      const refuseAfterKill = (error: ProbeTreeRefusedError): void => {
        if (settled || pendingRefusal !== null) return;
        pendingRefusal = error;
        try {
          child.kill();
        } catch {
          // Already gone: the close event (or the grace timer) refuses.
        }
        killTimer = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            // Already gone.
          }
          settle(error);
        }, 1000);
        killTimer.unref?.();
      };
      timer = setTimeout(() => {
        refuseAfterKill(
          new ProbeTreeRefusedError('replay_timeout', `${command} did not finish within ${timeoutMs} ms`),
        );
      }, timeoutMs);
      timer.unref?.();
      child.on('error', (error) => {
        settle(
          new ProbeTreeRefusedError('replay_unavailable', `${command} could not be spawned: ${describeError(error)}`),
        );
      });
      child.stdout.on('data', (chunk: Buffer) => {
        stdoutBytes += chunk.length;
        if (stdoutBytes > maxStdoutBytes) {
          refuseAfterKill(
            new ProbeTreeRefusedError(
              'replay_output_too_large',
              `${command} printed more than ${maxStdoutBytes} bytes on stdout`,
            ),
          );
          return;
        }
        stdoutChunks.push(chunk);
      });
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk: string) => {
        stderr += chunk;
        if (stderr.length > STDERR_TAIL_CHARS) stderr = stderr.slice(stderr.length - STDERR_TAIL_CHARS);
      });
      child.on('close', (code: number | null) => {
        if (pendingRefusal !== null) {
          settle(pendingRefusal);
          return;
        }
        settle(null, {
          exitCode: code,
          stdout: Buffer.concat(stdoutChunks).toString('utf8'),
          stderr,
        });
      });
      // Stdin is ignored: close it immediately. A command that exits before
      // reading makes the write fail with EPIPE; there is no write here, but
      // swallow the event the same way `command-executor.ts` does.
      child.stdin.on('error', () => undefined);
      child.stdin.end();
    });
  };
}
