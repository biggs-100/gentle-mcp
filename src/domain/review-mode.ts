/**
 * The user-owned receipt-driven review mode switch: a pure resolver over two
 * uncommitted preferences (global, and per-clone). Any `off` wins, the mode
 * is on by default, and anything unrecognizable fails closed to `off` so a
 * corrupt or hand-edited store can never silently re-enable review.
 */

export type ReviewModePreference = 'on' | 'off';
export type ReviewModeScope = 'global' | 'clone';

export interface ReviewModeStatus {
  readonly effective: 'on' | 'off';
  readonly source: 'default' | 'global' | 'clone';
  readonly global: 'on' | 'off' | 'unset';
  readonly clone: 'on' | 'off' | 'unset';
}

/**
 * Coerce an untrusted stored value into a preference. `undefined`/`null`
 * mean unset; anything other than the exact strings `on`/`off` fails closed
 * to `off`.
 */
export function coerceReviewModePreference(value: unknown): ReviewModePreference | undefined {
  if (value === 'on' || value === 'off') return value;
  if (value === undefined || value === null) return undefined;
  return 'off';
}

/**
 * Resolve the effective mode from the global and clone preferences (each
 * coerced first). Clone `off` wins over everything, then global `off`; when
 * neither is off the mode is on, decided by whichever scope is explicitly
 * on, or by default when neither is set.
 */
export function resolveReviewMode(input: { global?: unknown; clone?: unknown }): ReviewModeStatus {
  const global = coerceReviewModePreference(input.global);
  const clone = coerceReviewModePreference(input.clone);
  const status: Pick<ReviewModeStatus, 'global' | 'clone'> = {
    global: global ?? 'unset',
    clone: clone ?? 'unset',
  };
  if (clone === 'off') return { effective: 'off', source: 'clone', ...status };
  if (global === 'off') return { effective: 'off', source: 'global', ...status };
  if (clone === 'on') return { effective: 'on', source: 'clone', ...status };
  if (global === 'on') return { effective: 'on', source: 'global', ...status };
  return { effective: 'on', source: 'default', ...status };
}
