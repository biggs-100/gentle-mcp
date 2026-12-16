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

/**
 * Pure merge math shared by every host adapter (feature 0061): clone the
 * input, set one named entry under the given server section, report whether
 * anything changed. Which section an entry belongs to is the host
 * manifest's fact (`mcpServers` vs `mcp`), not this module's.
 */
export function mergeNamedServerEntry(config: ConfigObject, section: string, name: string, entry: ConfigObject): PlanResult {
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

/** Pure removal math: clone the input, delete only the named key under the given section. */
export function removeNamedServerEntry(config: ConfigObject, section: string, name: string): PlanResult {
  const next = structuredClone(config);
  const existing = next[section];
  if (!isRecord(existing) || !(name in existing)) return { config: next, changed: false };
  delete existing[name];
  return { config: next, changed: true };
}
