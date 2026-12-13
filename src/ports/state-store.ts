import type { ProjectState } from '../domain/project-state.js';

/** Persistence port for per-project gentle-mcp state. Adapters own the bytes. */
export interface StateStore {
  /** Returns the stored state, or null when the project was never initialized. */
  load(projectRoot: string): ProjectState | null;
  /** Persists the state atomically; throws rather than writing partial state. */
  save(projectRoot: string, state: ProjectState): void;
  /**
   * Run `fn` while holding the project state lock, so a load→modify→save
   * sequence cannot interleave with another process doing the same.
   * Optional: stores without it fall back to unlocked sequences.
   */
  withLock?<T>(projectRoot: string, fn: () => T): T;
}
