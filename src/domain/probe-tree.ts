/**
 * The closed set of refusals one probe-tree materialization can produce.
 * Every one of them stores nothing and leaves no probe tree behind: a
 * refusal is decided before any refutation prompt returns, and the adapter
 * removes the whole probe root before throwing.
 */
export const PROBE_REFUSALS = ['probe_materialization_failed', 'probe_symlink_refused'] as const;

export type ProbeRefusal = (typeof PROBE_REFUSALS)[number];

/**
 * A typed refusal from probe-tree materialization. The message carries the
 * code as its prefix (`probe_materialization_failed: ...`) so a caller that
 * only forwards `message` - the MCP failure envelope - still names the
 * refusal, mirroring `LensExecutionRefusedError`.
 */
export class ProbeTreeRefusedError extends Error {
  readonly code: ProbeRefusal;

  constructor(code: ProbeRefusal, message: string) {
    super(`${code}: ${message}`);
    this.name = 'ProbeTreeRefusedError';
    this.code = code;
  }
}
