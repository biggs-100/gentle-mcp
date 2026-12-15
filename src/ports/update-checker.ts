import type { UpdateChannel, UpdateCheckCacheRecord } from '../domain/update-policy.js';

/**
 * Registry port: resolve one dist-tag channel to the version string the
 * registry currently points it at. Implementations throw plain Errors
 * with actionable messages on transport, HTTP, timeout, or malformed
 * document failures; the returned string is a validated version.
 */
export type FetchDistTagVersion = (channel: UpdateChannel) => Promise<string>;

/**
 * Persistence port for the last successful registry answer. `load` never
 * throws on a missing or corrupt file — it returns `null` so a passive
 * read can degrade to "no advisory" instead of failing. `save` may throw;
 * the service persists best-effort and reports whether it succeeded.
 */
export interface UpdateCheckStore {
  load(): UpdateCheckCacheRecord | null;
  save(record: UpdateCheckCacheRecord): void;
}
