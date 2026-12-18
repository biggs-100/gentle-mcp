import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

import { coerceReviewModePreference, type ReviewModePreference } from '../domain/review-mode.js';
import type { ReviewModeStore } from '../ports/review-mode-store.js';
import { LockTimeoutError, withFileLock } from './file-lock.js';

const REVIEW_MODE_FILE = 'review-mode.json';
const REVIEW_MODE_LOCK = 'review-mode.lock';

/**
 * JSON-file global ReviewModeStore: `<home>/.gentle-mcp/review-mode.json`,
 * where the home root is `GENTLE_MCP_HOME` when set and the OS home
 * otherwise. The constructor accepts the directory holding the file
 * (tests point it at a temp dir); the default follows
 * `join(process.env.GENTLE_MCP_HOME ?? homedir(), '.gentle-mcp')`.
 * A missing file is unset; an existing but unreadable, corrupt, or
 * invalid file fails closed to `off`.
 */
export class JsonReviewModeStore implements ReviewModeStore {
  private readonly dir: string;

  constructor(dir?: string) {
    this.dir = dir !== undefined ? resolve(dir) : join(process.env.GENTLE_MCP_HOME ?? homedir(), '.gentle-mcp');
  }

  load(): ReviewModePreference | undefined {
    const path = join(this.dir, REVIEW_MODE_FILE);
    if (!existsSync(path)) return undefined;
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(path, 'utf8'));
    } catch {
      return 'off';
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return 'off';
    const record = parsed as Record<string, unknown>;
    if (record.schemaVersion !== 1) return 'off';
    // The file exists, so a missing/invalid mode is invalid state, not unset.
    return coerceReviewModePreference(record.mode) ?? 'off';
  }

  /**
   * Serialize a read-modify-write of the global preference across processes
   * with the shared file lock. The timeout names this store's file: the lock
   * is held by another process, a fact of the world no command here changes.
   */
  withLock<T>(fn: () => T): T {
    const lockPath = join(this.dir, REVIEW_MODE_LOCK);
    try {
      return withFileLock(lockPath, fn);
    } catch (error) {
      if (error instanceof LockTimeoutError) {
        // refusal:by-design world-action: another process holds the lock
        throw new Error(`review-mode lock timeout: ${lockPath}`);
      }
      throw error;
    }
  }

  save(preference: ReviewModePreference): void {
    const path = join(this.dir, REVIEW_MODE_FILE);
    mkdirSync(this.dir, { recursive: true });
    const temp = join(this.dir, `.${REVIEW_MODE_FILE}.tmp-${process.pid}`);
    try {
      writeFileSync(temp, `${JSON.stringify({ schemaVersion: 1, mode: preference }, null, 2)}\n`);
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
}
