import { basename } from 'node:path';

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
}

export function initialState(rootPath: string, createdAt: string): ProjectState {
  return {
    schemaVersion: 1,
    project: { rootPath, name: basename(rootPath) || rootPath },
    createdAt,
    setups: {},
  };
}

export function withSetup(state: ProjectState, host: HostKind, record: HostSetupRecord): ProjectState {
  return { ...state, project: { ...state.project }, setups: { ...state.setups, [host]: { ...record } } };
}

export function withoutSetup(state: ProjectState, host: HostKind): ProjectState {
  const setups = { ...state.setups };
  delete setups[host];
  return { ...state, project: { ...state.project }, setups };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function invalid(reason: string): Error {
  return new Error(`invalid gentle-mcp state: ${reason}`);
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
  };
}
