import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

import {
  isValidVersion,
  type UpdateChannel,
  type UpdateCheckCacheRecord,
} from '../domain/update-policy.js';
import type { UpdateCheckStore } from '../ports/update-checker.js';

const UPDATE_CHECK_FILE = 'update-check.json';

/**
 * JSON-file update-check cache: `<home>/.gentle-mcp/update-check.json`,
 * where the home root is `GENTLE_MCP_HOME` when set and the OS home
 * otherwise — the same resolution as `JsonReviewModeStore`. The
 * constructor accepts the directory holding the file (tests point it at
 * a temp dir). A missing, unreadable, corrupt, or malformed file loads
 * as `null` (recheck / no advisory) and never throws on read: a cache
 * nobody can trust is simply absent. Saves are atomic (temp + rename)
 * and may throw; the service persists best-effort.
 */
export class JsonUpdateCheckStore implements UpdateCheckStore {
  private readonly dir: string;

  constructor(dir?: string) {
    this.dir = dir !== undefined ? resolve(dir) : join(process.env.GENTLE_MCP_HOME ?? homedir(), '.gentle-mcp');
  }

  load(): UpdateCheckCacheRecord | null {
    const path = join(this.dir, UPDATE_CHECK_FILE);
    if (!existsSync(path)) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(path, 'utf8'));
    } catch {
      return null;
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    if (record.schemaVersion !== 1) return null;
    const { checkedAt, channel, latestVersion } = record;
    if (typeof checkedAt !== 'string' || !Number.isFinite(Date.parse(checkedAt))) return null;
    if (channel !== 'latest' && channel !== 'beta') return null;
    if (typeof latestVersion !== 'string' || !isValidVersion(latestVersion)) return null;
    return { checkedAt, channel: channel as UpdateChannel, latestVersion };
  }

  save(record: UpdateCheckCacheRecord): void {
    const path = join(this.dir, UPDATE_CHECK_FILE);
    mkdirSync(this.dir, { recursive: true });
    const temp = join(this.dir, `.${UPDATE_CHECK_FILE}.tmp-${process.pid}`);
    try {
      writeFileSync(temp, `${JSON.stringify({ schemaVersion: 1, ...record }, null, 2)}\n`);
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
