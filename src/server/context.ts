import { JsonStateStore } from '../adapters/json-state-store.js';
import { buildContext, defaultCatalogLoader, type ProjectContext } from './skills.js';

export interface ContextCommandOptions {
  projectRoot: string;
  /** Raw `--max-tasks` value as the CLI received it; validated here. */
  maxTasks?: string;
}

export interface ContextCommandResult {
  context: ProjectContext;
  text: string;
}

/**
 * What the CLI `context` command computes, shared with the TUI's Context
 * screen so both print the same text: validates `--max-tasks` and renders the
 * project context for `projectRoot`. Read-only; it writes nothing.
 */
export function buildContextText(opts: ContextCommandOptions): ContextCommandResult {
  let maxTasks: number | undefined;
  if (opts.maxTasks !== undefined) {
    maxTasks = Number(opts.maxTasks);
    if (!Number.isInteger(maxTasks) || maxTasks < 0) {
      throw new Error(`--max-tasks must be a non-negative integer, got ${JSON.stringify(opts.maxTasks)}`);
    }
  }
  return buildContext(new JsonStateStore(), defaultCatalogLoader, {
    projectRoot: opts.projectRoot,
    maxTasks,
  });
}
