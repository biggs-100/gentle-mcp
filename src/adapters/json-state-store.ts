import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';

import { parseProjectState, type ProjectState } from '../domain/project-state.js';
import type { StateStore } from '../ports/state-store.js';

const STATE_DIR = '.gentle-mcp';
const STATE_FILE = 'state.json';
const LOCK_FILE = 'state.lock';
const LOCK_TIMEOUT_MS = 5_000;
const LOCK_STALE_MS = 30_000;

/** Locks held by this process, keyed by lock path (reentrancy + cross-instance). */
const heldLocks = new Map<string, { token: string; depth: number }>();

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** JSON-file StateStore: `<project>/.gentle-mcp/state.json`, written via temp + rename. */
export class JsonStateStore implements StateStore {
  load(projectRoot: string): ProjectState | null {
    const path = this.statePath(projectRoot);
    if (!existsSync(path)) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(path, 'utf8'));
    } catch (error) {
      // Invalid JSON is an error, never a silent reset to a fresh state.
      throw new Error(`invalid gentle-mcp state file ${path}: ${error instanceof Error ? error.message : String(error)}`);
    }
    return parseProjectState(parsed);
  }

  save(projectRoot: string, state: ProjectState): void {
    const path = this.statePath(projectRoot);
    parseProjectState(state); // validate before touching disk
    const dir = join(resolve(projectRoot), STATE_DIR);
    mkdirSync(dir, { recursive: true });
    const temp = join(dir, `.${STATE_FILE}.tmp-${process.pid}`);
    try {
      writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`);
      renameSync(temp, path);
    } catch (error) {
      try {
        unlinkSync(temp);
      } catch {
        // Temp already gone; surface the original error.
      }
      throw error;
    }
  }

  /**
   * Exclusive cross-process lock around a synchronous load→modify→save
   * sequence. The lock file is created with `wx` (atomic create-or-fail),
   * carries pid+token, is stolen only when stale (>30s) or its pid is dead,
   * and is removed on release only if our token still owns it. Nested calls
   * in this process (any instance) reenter instead of deadlocking.
   */
  withLock<T>(projectRoot: string, fn: () => T): T {
    const statePath = this.statePath(projectRoot);
    const dir = dirname(statePath);
    const lockPath = join(dir, LOCK_FILE);
    const held = heldLocks.get(lockPath);
    if (held) {
      held.depth += 1;
      try {
        return fn();
      } finally {
        held.depth -= 1;
      }
    }
    mkdirSync(dir, { recursive: true });
    const token = randomUUID();
    const deadline = Date.now() + LOCK_TIMEOUT_MS;
    let acquired = false;
    while (!acquired) {
      if (Date.now() >= deadline) {
        throw new Error(`state lock timeout: ${lockPath}`);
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
          throw new Error(`state lock timeout: ${lockPath}`);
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
        // (EPERM/EBUSY): a leaked lock file surfaces as a state lock
        // timeout on the next acquire; delete state.lock manually then.
      }
    }
  }

  /** Raw state file text, or null when the project has no state yet. Read-only. */
  readRaw(projectRoot: string): string | null {
    const path = this.statePath(projectRoot);
    return existsSync(path) ? readFileSync(path, 'utf8') : null;
  }

  /**
   * Copy the state file to `.gentle-mcp/backups/state-<UTC stamp>.json` and
   * return that path, or null when there is no state file to back up. The
   * stamp is filesystem-safe (`:` removed), and the copy stays under the
   * project root because it is derived from the same confined state path.
   */
  backup(projectRoot: string, now: Date): string | null {
    const path = this.statePath(projectRoot);
    if (!existsSync(path)) return null;
    const dir = join(resolve(projectRoot), STATE_DIR, 'backups');
    mkdirSync(dir, { recursive: true });
    const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
    const backupPath = join(dir, `state-${stamp}.json`);
    copyFileSync(path, backupPath);
    return backupPath;
  }

  /** The confined state file path for a project (throws when the root is not a directory). */
  statePath(projectRoot: string): string {
    const root = resolve(projectRoot);
    if (!existsSync(root) || !statSync(root).isDirectory()) {
      throw new Error(`project root does not exist or is not a directory: ${root}`);
    }
    const dir = resolve(root, STATE_DIR);
    const path = resolve(dir, STATE_FILE);
    if (path !== join(dir, STATE_FILE) || !path.startsWith(dir + sep)) {
      throw new Error(`state path escapes project root: ${path}`);
    }
    return path;
  }
}
