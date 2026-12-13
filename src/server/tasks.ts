import { randomUUID } from 'node:crypto';

import { hashFile as hashFileAdapter } from '../adapters/evidence.js';
import {
  attachEvidence as attachEvidenceToTask,
  createTask as createTaskInDomain,
  hashText,
  transitionTask as transitionTaskInDomain,
  type Evidence,
  type Task,
  type TaskStatus,
} from '../domain/task.js';
import { initialState, withTasks, type ProjectState } from '../domain/project-state.js';
import type { StateStore } from '../ports/state-store.js';

export const OUTPUT_MAX_CHARS = 1_000_000;

export interface TaskServiceDeps {
  newId?: () => string;
  now?: () => string;
  hashFile?: (projectRoot: string, ref: string) => string;
}

export interface TaskSummary {
  id: string;
  title: string;
  status: TaskStatus;
  evidenceCount: number;
  updatedAt: string;
}

export function summarizeTask(task: Task): TaskSummary {
  return {
    id: task.id,
    title: task.title,
    status: task.status,
    evidenceCount: task.evidence.length,
    updatedAt: task.updatedAt,
  };
}

function locked<T>(store: StateStore, projectRoot: string, fn: () => T): T {
  return store.withLock ? store.withLock(projectRoot, fn) : fn();
}

function cloneTask(task: Task): Task {
  return { ...task, evidence: task.evidence.map((item) => ({ ...item })) };
}

/**
 * Workflow task service: every mutation loads state through the store port,
 * applies the pure domain rules, and saves the whole validated document back.
 * `task_create` auto-initializes project state on first use.
 */
export function createTaskService(store: StateStore, deps: TaskServiceDeps = {}) {
  const newId = deps.newId ?? (() => randomUUID());
  const now = deps.now ?? (() => new Date().toISOString());
  const hashFile = deps.hashFile ?? hashFileAdapter;

  function loadOrInit(projectRoot: string): ProjectState {
    return store.load(projectRoot) ?? initialState(projectRoot, now());
  }

  function findTask(state: ProjectState, taskId: string): Task {
    const task = state.tasks.find((candidate) => candidate.id === taskId);
    if (!task) throw new Error(`task not found: ${taskId}`);
    return task;
  }

  function replaceTask(state: ProjectState, updated: Task): ProjectState {
    return withTasks(
      state,
      state.tasks.map((task) => (task.id === updated.id ? updated : task)),
    );
  }

  return {
    create(projectRoot: string, input: { title: string; requirement?: string }): Task {
      return locked(store, projectRoot, () => {
        const state = loadOrInit(projectRoot);
        const task = createTaskInDomain({ id: newId(), title: input.title, requirement: input.requirement, now: now() });
        store.save(projectRoot, withTasks(state, [...state.tasks, task]));
        return cloneTask(task);
      });
    },

    list(projectRoot: string, status?: TaskStatus): TaskSummary[] {
      const state = store.load(projectRoot);
      if (state === null) return [];
      return state.tasks
        .filter((task) => status === undefined || task.status === status)
        .map(summarizeTask);
    },

    get(projectRoot: string, taskId: string): Task {
      const state = store.load(projectRoot);
      if (state === null) throw new Error(`task not found: ${taskId}`);
      return cloneTask(findTask(state, taskId));
    },

    attachEvidence(
      projectRoot: string,
      taskId: string,
      input: { kind: Evidence['kind']; ref: string; summary?: string; output?: string },
    ): Task {
      if (input.output !== undefined && input.kind !== 'command') {
        throw new Error('invalid evidence: output is only supported for command evidence');
      }
      if (input.output !== undefined && input.output.length > OUTPUT_MAX_CHARS) {
        throw new Error(`invalid evidence: output must be at most ${OUTPUT_MAX_CHARS} characters`);
      }
      // Hash before taking the lock: file IO must not run inside the
      // critical section (a stalled read could outlive the lock lease).
      const sha256 = input.kind === 'file' ? hashFile(projectRoot, input.ref) : hashText(input.ref);
      return locked(store, projectRoot, () => {
        const state = store.load(projectRoot);
        if (state === null) throw new Error(`task not found: ${taskId}`);
        const task = findTask(state, taskId);
        const timestamp = now();
        const evidence: Evidence = {
          id: newId(),
          kind: input.kind,
          ref: input.ref,
          ...(input.summary !== undefined ? { summary: input.summary } : {}),
          sha256,
          ...(input.output !== undefined ? { outputSha256: hashText(input.output) } : {}),
          recordedAt: timestamp,
        };
        const updated = attachEvidenceToTask(task, evidence, timestamp);
        store.save(projectRoot, replaceTask(state, updated));
        return cloneTask(updated);
      });
    },

    transition(projectRoot: string, taskId: string, to: TaskStatus, reason?: string): Task {
      return locked(store, projectRoot, () => {
        const state = store.load(projectRoot);
        if (state === null) throw new Error(`task not found: ${taskId}`);
        const task = findTask(state, taskId);
        const updated = transitionTaskInDomain(task, to, now(), reason);
        store.save(projectRoot, replaceTask(state, updated));
        return cloneTask(updated);
      });
    },
  };
}

export type TaskService = ReturnType<typeof createTaskService>;
