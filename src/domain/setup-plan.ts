export type ConfigObject = Record<string, unknown>;

export interface PlanResult {
  readonly config: ConfigObject;
  readonly changed: boolean;
}

function isRecord(value: unknown): value is ConfigObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => deepEqual(v, b[i]));
  }
  if (!isRecord(a) || !isRecord(b)) return false;
  const keysA = Object.keys(a);
  return keysA.length === Object.keys(b).length && keysA.every((k) => k in b && deepEqual(a[k], b[k]));
}

/** Pure merge: clone the input, set one entry under one section, report whether anything changed. */
function mergeEntry(config: ConfigObject, section: string, entrypointEntry: ConfigObject): PlanResult {
  const next = structuredClone(config);
  const existing = next[section];
  if (existing !== undefined && !isRecord(existing)) {
    throw new Error(`invalid config: ${section} must be an object`);
  }
  const servers: ConfigObject = existing ?? {};
  const changed = !deepEqual(servers['gentle-mcp'], entrypointEntry);
  if (changed) servers['gentle-mcp'] = entrypointEntry;
  next[section] = servers;
  return { config: next, changed };
}

/** Pure removal: clone the input, delete only our key, report whether anything changed. */
function removeEntry(config: ConfigObject, section: string): PlanResult {
  const next = structuredClone(config);
  const existing = next[section];
  if (!isRecord(existing) || !('gentle-mcp' in existing)) return { config: next, changed: false };
  delete existing['gentle-mcp'];
  return { config: next, changed: true };
}

export function mergeClaudeConfig(config: ConfigObject, entrypoint: string): PlanResult {
  return mergeEntry(config, 'mcpServers', { type: 'stdio', command: 'node', args: [entrypoint] });
}

export function mergeOpenCodeConfig(config: ConfigObject, entrypoint: string): PlanResult {
  return mergeEntry(config, 'mcp', { type: 'local', command: ['node', entrypoint], enabled: true });
}

export function removeClaudeEntry(config: ConfigObject): PlanResult {
  return removeEntry(config, 'mcpServers');
}

export function removeOpenCodeEntry(config: ConfigObject): PlanResult {
  return removeEntry(config, 'mcp');
}
