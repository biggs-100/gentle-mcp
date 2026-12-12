export type ConfigObject = Record<string, unknown>;

/** Hosts whose user config carries MCP server entries. */
export type SetupPlanHost = 'claude' | 'opencode';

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

function sectionFor(host: SetupPlanHost): string {
  return host === 'claude' ? 'mcpServers' : 'mcp';
}

/** Pure merge: clone the input, set one named entry under the host's server section, report whether anything changed. */
export function mergeServerEntry(config: ConfigObject, host: SetupPlanHost, name: string, entry: ConfigObject): PlanResult {
  const section = sectionFor(host);
  const next = structuredClone(config);
  const existing = next[section];
  if (existing !== undefined && !isRecord(existing)) {
    throw new Error(`invalid config: ${section} must be an object`);
  }
  const servers: ConfigObject = existing ?? {};
  const changed = !deepEqual(servers[name], entry);
  if (changed) servers[name] = entry;
  next[section] = servers;
  return { config: next, changed };
}

/** Pure removal: clone the input, delete only the named key, report whether anything changed. */
export function removeServerEntry(config: ConfigObject, host: SetupPlanHost, name: string): PlanResult {
  const section = sectionFor(host);
  const next = structuredClone(config);
  const existing = next[section];
  if (!isRecord(existing) || !(name in existing)) return { config: next, changed: false };
  delete existing[name];
  return { config: next, changed: true };
}

export function mergeClaudeConfig(config: ConfigObject, entrypoint: string): PlanResult {
  return mergeServerEntry(config, 'claude', 'gentle-mcp', { type: 'stdio', command: 'node', args: [entrypoint] });
}

export function mergeOpenCodeConfig(config: ConfigObject, entrypoint: string): PlanResult {
  return mergeServerEntry(config, 'opencode', 'gentle-mcp', { type: 'local', command: ['node', entrypoint], enabled: true });
}

export function removeClaudeEntry(config: ConfigObject): PlanResult {
  return removeServerEntry(config, 'claude', 'gentle-mcp');
}

export function removeOpenCodeEntry(config: ConfigObject): PlanResult {
  return removeServerEntry(config, 'opencode', 'gentle-mcp');
}
