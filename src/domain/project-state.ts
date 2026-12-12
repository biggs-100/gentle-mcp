import { basename } from 'node:path';

import type { Task } from './task.js';

export type HostKind = 'claude' | 'opencode';

export interface HostSetupRecord {
  readonly configPath: string;
  readonly entrypoint: string;
  readonly registeredAt: string;
}

export interface ProjectState {
  readonly schemaVersion: 1;
  readonly project: { readonly rootPath: string; readonly name: string };
  readonly createdAt: string;
  readonly setups: { readonly claude?: HostSetupRecord; readonly opencode?: HostSetupRecord };
  readonly tasks: readonly Task[];
}

function cloneTasks(tasks: readonly Task[]): Task[] {
  return tasks.map((task) => ({ ...task, evidence: task.evidence.map((item) => ({ ...item })) }));
}

export function initialState(rootPath: string, createdAt: string): ProjectState {
  return {
    schemaVersion: 1,
    project: { rootPath, name: basename(rootPath) || rootPath },
    createdAt,
    setups: {},
    tasks: [],
  };
}

export function withSetup(state: ProjectState, host: HostKind, record: HostSetupRecord): ProjectState {
  return {
    ...state,
    project: { ...state.project },
    setups: { ...state.setups, [host]: { ...record } },
    tasks: cloneTasks(state.tasks ?? []),
  };
}

export function withoutSetup(state: ProjectState, host: HostKind): ProjectState {
  const setups = { ...state.setups };
  delete setups[host];
  return { ...state, project: { ...state.project }, setups, tasks: cloneTasks(state.tasks ?? []) };
}

export function withTasks(state: ProjectState, tasks: readonly Task[]): ProjectState {
  return { ...state, project: { ...state.project }, setups: { ...state.setups }, tasks: cloneTasks(tasks) };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function invalid(reason: string): Error {
  return new Error(`invalid gentle-mcp state: ${reason}`);
}

const TASK_STATUSES = new Set(['pending', 'in_progress', 'blocked', 'done', 'cancelled']);
const EVIDENCE_KINDS = new Set(['file', 'command', 'note']);

/**
 * Validate persisted task entries. Shape only: the transition/evidence rules
 * themselves live in task.ts. A state file written before tasks existed has
 * no `tasks` key at all and loads as an empty list (additive, no version bump).
 */
function parseTasks(value: unknown): Task[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw invalid('tasks must be an array');
  return value.map((entry, index) => {
    const at = `tasks[${index}]`;
    if (!isRecord(entry)) throw invalid(`${at} must be an object`);
    if (typeof entry.id !== 'string' || entry.id.trim().length === 0) throw invalid(`${at}.id must be a non-empty string`);
    if (typeof entry.title !== 'string' || entry.title.trim().length < 1 || entry.title.trim().length > 200) {
      throw invalid(`${at}.title must be a string of 1..200 trimmed characters`);
    }
    if (entry.requirement !== undefined && typeof entry.requirement !== 'string') throw invalid(`${at}.requirement must be a string`);
    if (typeof entry.status !== 'string' || !TASK_STATUSES.has(entry.status)) throw invalid(`${at}.status is invalid`);
    if (typeof entry.createdAt !== 'string' || typeof entry.updatedAt !== 'string') throw invalid(`${at} needs string createdAt and updatedAt`);
    if (entry.lastReason !== undefined && typeof entry.lastReason !== 'string') throw invalid(`${at}.lastReason must be a string`);
    if (!Array.isArray(entry.evidence)) throw invalid(`${at}.evidence must be an array`);
    const evidence = entry.evidence.map((item, itemIndex) => {
      const itemAt = `${at}.evidence[${itemIndex}]`;
      if (!isRecord(item)) throw invalid(`${itemAt} must be an object`);
      if (typeof item.id !== 'string' || item.id.trim().length === 0) throw invalid(`${itemAt}.id must be a non-empty string`);
      if (typeof item.kind !== 'string' || !EVIDENCE_KINDS.has(item.kind)) throw invalid(`${itemAt}.kind is invalid`);
      if (typeof item.ref !== 'string' || item.ref.trim().length === 0) throw invalid(`${itemAt}.ref must be a non-empty string`);
      if (item.summary !== undefined && typeof item.summary !== 'string') throw invalid(`${itemAt}.summary must be a string`);
      if (typeof item.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(item.sha256)) throw invalid(`${itemAt}.sha256 must be a 64-character hex digest`);
      if (typeof item.recordedAt !== 'string' || item.recordedAt.length === 0) throw invalid(`${itemAt}.recordedAt must be a non-empty string`);
      return {
        id: item.id,
        kind: item.kind as Task['evidence'][number]['kind'],
        ref: item.ref,
        ...(item.summary !== undefined ? { summary: item.summary } : {}),
        sha256: item.sha256,
        recordedAt: item.recordedAt,
      };
    });
    return {
      id: entry.id,
      title: entry.title,
      ...(entry.requirement !== undefined ? { requirement: entry.requirement } : {}),
      status: entry.status as Task['status'],
      evidence,
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
      ...(entry.lastReason !== undefined ? { lastReason: entry.lastReason } : {}),
    };
  });
}

function parseRecord(value: unknown, host: string): HostSetupRecord {
  if (!isRecord(value)) throw invalid(`setups.${host} must be an object`);
  const { configPath, entrypoint, registeredAt } = value;
  if (typeof configPath !== 'string' || typeof entrypoint !== 'string' || typeof registeredAt !== 'string') {
    throw invalid(`setups.${host} needs string configPath, entrypoint and registeredAt`);
  }
  return { configPath, entrypoint, registeredAt };
}

/** Validate an untrusted parsed value into a ProjectState, or throw. Never repairs silently. */
export function parseProjectState(value: unknown): ProjectState {
  if (!isRecord(value)) throw invalid('state must be an object');
  if (value.schemaVersion !== 1) throw invalid(`unsupported schemaVersion ${String(value.schemaVersion)}`);
  if (!isRecord(value.project) || typeof value.project.rootPath !== 'string' || typeof value.project.name !== 'string') {
    throw invalid('project needs string rootPath and name');
  }
  if (typeof value.createdAt !== 'string') throw invalid('createdAt must be a string');
  if (!isRecord(value.setups)) throw invalid('setups must be an object');
  const setups: { claude?: HostSetupRecord; opencode?: HostSetupRecord } = {};
  if (value.setups.claude !== undefined) setups.claude = parseRecord(value.setups.claude, 'claude');
  if (value.setups.opencode !== undefined) setups.opencode = parseRecord(value.setups.opencode, 'opencode');
  return {
    schemaVersion: 1,
    project: { rootPath: value.project.rootPath, name: value.project.name },
    createdAt: value.createdAt,
    setups,
    tasks: parseTasks(value.tasks),
  };
}
