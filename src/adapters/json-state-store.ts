import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';

import { parseProjectState, type ProjectState } from '../domain/project-state.js';
import type { StateStore } from '../ports/state-store.js';
import { LockTimeoutError, withFileLock } from './file-lock.js';

const STATE_DIR = '.gentle-mcp';
const STATE_FILE = 'state.json';
const LOCK_FILE = 'state.lock';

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
   * sequence, shared with every other user of the file-lock adapter. The
   * timeout wording stays here: `state lock timeout: <path>` is the frozen
   * operator sentence for this store.
   */
  withLock<T>(projectRoot: string, fn: () => T): T {
    const lockPath = join(dirname(this.statePath(projectRoot)), LOCK_FILE);
    try {
      return withFileLock(lockPath, fn);
    } catch (error) {
      if (error instanceof LockTimeoutError) throw new Error(`state lock timeout: ${lockPath}`);
      throw error;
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
