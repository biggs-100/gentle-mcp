import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const LOCK_TIMEOUT_MS = 5_000;
const LOCK_STALE_MS = 30_000;

/** Locks held by this process, keyed by lock path (reentrancy + cross-instance). */
const heldLocks = new Map<string, { token: string; depth: number }>();

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * The lock deadline expired before the lock could be acquired. The message is
 * built at runtime from the path; each caller owns the operator-facing wording
 * (the state store keeps its frozen sentence, review mode names its own).
 */
export class LockTimeoutError extends Error {
  constructor(lockPath: string) {
    super('file lock timeout: ' + lockPath);
  }
}

/**
 * Exclusive cross-process lock around a synchronous critical section. The
 * lock file is created with `wx` (atomic create-or-fail), carries pid+token,
 * is stolen only when stale (>30s) or its pid is dead, and is removed on
 * release only if our token still owns it. Nested calls in this process (any
 * caller of the same path) reenter instead of deadlocking.
 */
export function withFileLock<T>(lockPath: string, fn: () => T): T {
  const held = heldLocks.get(lockPath);
  if (held) {
    held.depth += 1;
    try {
      return fn();
    } finally {
      held.depth -= 1;
    }
  }
  mkdirSync(dirname(lockPath), { recursive: true });
  const token = randomUUID();
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  let acquired = false;
  while (!acquired) {
    if (Date.now() >= deadline) {
      throw new LockTimeoutError(lockPath);
    }
    try {
      writeFileSync(lockPath, `${process.pid}:${token}:${Date.now()}\n`, { flag: 'wx' });
      acquired = true;
    } catch (error) {
      // EPERM/EBUSY here are the normal win32 release/acquire overlap: a
      // waiter racing the holder's unlink gets a delete-pending window
      // instead of EEXIST (~11% of attempts under contention, measured).
      // Treat them as contention and let the deadline bound the retry.
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST' && code !== 'EPERM' && code !== 'EBUSY') throw error;
      let stealable = false;
      let judgedToken = '';
      try {
        const stat = statSync(lockPath);
        const parts = readFileSync(lockPath, 'utf8').split(':');
        judgedToken = parts[1] ?? '';
        const ownerPid = Number.parseInt(parts[0], 10);
        if (Number.isFinite(ownerPid) && ownerPid !== process.pid) {
          try {
            process.kill(ownerPid, 0);
          } catch (error) {
            // Only ESRCH proves the owner is gone. EPERM means the process
            // exists but we may not signal it — treat that as held.
            if ((error as NodeJS.ErrnoException).code === 'ESRCH') stealable = true;
          }
        }
        if (!stealable && ownerPid === process.pid && !heldLocks.has(lockPath)) {
          // Our own pid but no in-memory holder: a previous release leak.
          // The module map is authoritative for this process, so the file
          // is abandoned and stealable right away.
          stealable = true;
        }
        if (!stealable && Date.now() - stat.mtimeMs > LOCK_STALE_MS) stealable = true;
      } catch {
        // Lock vanished or became unreadable mid-check: not stealable on
        // a guess. The next loop's wx create succeeds if it is truly gone,
        // and the deadline bounds the spin if it is not.
        stealable = false;
      }
      if (stealable) {
        // Steal by rename, never by blind unlink: rename is atomic, so
        // exactly one waiter moves the judged lock aside. If the file we
        // moved is not the judged one, we grabbed a fresh lock — put it
        // back and keep waiting instead of entering the section.
        const trash = `${lockPath}.stale-${token}`;
        try {
          renameSync(lockPath, trash);
        } catch {
          continue; // another contender moved it first; retry the create
        }
        let movedToken = '';
        try {
          movedToken = readFileSync(trash, 'utf8').split(':')[1] ?? '';
        } catch {
          // Unreadable moved lock: put it back before retrying the create.
          try {
            renameSync(trash, lockPath);
          } catch {
            // A new lock already occupies the path.
          }
          continue;
        }
        // A tokenless judged lock (empty/truncated write) matches only a
        // moved file that is itself tokenless; a moved file WITH a token
        // is a fresh lock we grabbed by mistake and goes back below.
        if (judgedToken ? movedToken === judgedToken : movedToken === '') {
          try {
            unlinkSync(trash);
          } catch {
            // Real contender creates next; wx decides.
          }
        } else {
          try {
            renameSync(trash, lockPath);
          } catch {
            try {
              unlinkSync(trash);
            } catch {
              // A new lock already occupies the path.
            }
          }
          sleepSync(25);
        }
        continue;
      }
      if (Date.now() >= deadline) {
        throw new LockTimeoutError(lockPath);
      }
      sleepSync(25);
    }
  }
  heldLocks.set(lockPath, { token, depth: 1 });
  try {
    return fn();
  } finally {
    const entry = heldLocks.get(lockPath);
    if (entry && entry.depth <= 1) heldLocks.delete(lockPath);
    try {
      if (readFileSync(lockPath, 'utf8').includes(token)) unlinkSync(lockPath);
    } catch {
      // Already gone (stolen after stale expiry), or the unlink failed
      // (EPERM/EBUSY): a leaked lock file surfaces as a lock timeout on the
      // next acquire; delete the lock file manually then.
    }
  }
}
