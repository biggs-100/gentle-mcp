import type { JsonStateStore } from '../adapters/json-state-store.js';

/**
 * The project state summary the `status` command prints, shared by the CLI
 * and the TUI so they never disagree about its shape. Read-only: loading an
 * uninitialized project creates nothing.
 */
export interface StatusSummary {
  initialized: boolean;
  projectPath: string;
  name?: string;
  createdAt?: string;
  setups?: unknown;
}

export function summarizeStatus(store: JsonStateStore, projectPath: string): StatusSummary {
  const state = store.load(projectPath);
  if (state === null) return { initialized: false, projectPath };
  return {
    initialized: true,
    projectPath: state.project.rootPath,
    name: state.project.name,
    createdAt: state.createdAt,
    setups: state.setups,
  };
}
