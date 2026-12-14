import type { ReviewModePreference } from '../domain/review-mode.js';

/**
 * Persistence port for the global (per-user) review mode preference.
 * A missing store is unset (`undefined`); a store that exists but is
 * unreadable, corrupt, or invalid fails closed to `off`.
 */
export interface ReviewModeStore {
  load(): ReviewModePreference | undefined;
  save(preference: ReviewModePreference): void;
}
