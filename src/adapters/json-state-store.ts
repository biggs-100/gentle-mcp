import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';

import { parseProjectState, type ProjectState } from '../domain/project-state.js';
import type { StateStore } from '../ports/state-store.js';

const STATE_DIR = '.gentle-mcp';
const STATE_FILE = 'state.json';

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

  private statePath(projectRoot: string): string {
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
