import type { JsonStateStore } from '../adapters/json-state-store.js';
import {
  diagnoseProjectState,
  parseProjectStateSalvagingReviews,
  type ProjectStateDiagnosis,
  type ReviewEntryDiagnosis,
} from '../domain/project-state.js';
import { verifyReviewEvidence, type Review } from '../domain/review.js';

/** The state-file diagnosis one project reports: per review, never all-or-nothing. */
export interface DoctorReport {
  projectPath: string;
  statePath: string;
  exists: boolean;
  jsonValid: boolean;
  jsonError?: string;
  stateValid: boolean;
  stateError?: string;
  reviews: ReviewEntryDiagnosis[];
  invalidReviews: number;
  repairable: boolean;
  repaired?: { backupPath: string; dropped: ReviewEntryDiagnosis[] };
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Attach evidence-chain integrity to every schema-valid review. The chain
 * check lives in review.ts (verifyReviewEvidence takes one Review and returns
 * a boolean), so it is computed here instead of the domain parser: when the
 * surrounding state cannot be salvaged for inspection the field stays absent
 * rather than guessing.
 */
function withEvidenceCheck(parsed: unknown, reviews: readonly ReviewEntryDiagnosis[]): ReviewEntryDiagnosis[] {
  let kept: readonly Review[];
  try {
    kept = parseProjectStateSalvagingReviews(parsed).state.reviews;
  } catch {
    return [...reviews];
  }
  let next = 0;
  return reviews.map((review) => {
    if (!review.valid) return review;
    const candidate = kept[next++];
    return candidate === undefined ? review : { ...review, evidenceValid: verifyReviewEvidence(candidate) };
  });
}

/** Read-only diagnosis of the project state file and each stored review entry. */
export function diagnoseState(projectPath: string, store: JsonStateStore): DoctorReport {
  const statePath = store.statePath(projectPath);
  const raw = store.readRaw(projectPath);
  if (raw === null) {
    return {
      projectPath,
      statePath,
      exists: false,
      jsonValid: true,
      stateValid: true,
      reviews: [],
      invalidReviews: 0,
      repairable: false,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return {
      projectPath,
      statePath,
      exists: true,
      jsonValid: false,
      jsonError: message(error),
      stateValid: false,
      reviews: [],
      invalidReviews: 0,
      repairable: false,
    };
  }
  const diagnosis: ProjectStateDiagnosis = diagnoseProjectState(parsed);
  const reviews = withEvidenceCheck(parsed, diagnosis.reviews);
  const invalidReviews = reviews.filter((review) => !review.valid).length;
  let repairable = false;
  if (invalidReviews > 0 && Array.isArray((parsed as { reviews?: unknown }).reviews)) {
    try {
      parseProjectStateSalvagingReviews(parsed);
      repairable = true;
    } catch {
      repairable = false;
    }
  }
  return {
    projectPath,
    statePath,
    exists: true,
    jsonValid: true,
    stateValid: diagnosis.valid,
    ...(diagnosis.error !== undefined ? { stateError: diagnosis.error } : {}),
    reviews,
    invalidReviews,
    repairable,
  };
}

/**
 * Explicit repair under the state lock: back the file up first, then rewrite it
 * with only the schema-invalid review entries quarantined. Refuses (throws)
 * when the JSON is unreadable or the damage is outside reviews, because
 * salvage cannot fix that. With nothing to drop it writes nothing, so a second
 * repair is a no-op.
 */
export function repairState(projectPath: string, store: JsonStateStore, now: Date): DoctorReport {
  return store.withLock(projectPath, () => {
    const report = diagnoseState(projectPath, store);
    if (!report.exists) return report;
    if (!report.jsonValid) {
      throw new Error(
        `cannot repair ${report.statePath}: it is not valid JSON (${report.jsonError ?? 'unknown error'}); ` +
          'run gentle-mcp doctor to inspect it, or restore a backup',
      );
    }
    const parsed: unknown = JSON.parse(store.readRaw(projectPath) as string);
    let salvaged: ReturnType<typeof parseProjectStateSalvagingReviews>;
    try {
      salvaged = parseProjectStateSalvagingReviews(parsed);
    } catch (error) {
      throw new Error(
        `${message(error)}; gentle-mcp doctor cannot repair this automatically: restore .gentle-mcp/state.json from a backup`,
      );
    }
    if (salvaged.dropped.length === 0) return report;
    const backupPath = store.backup(projectPath, now);
    if (backupPath === null) {
      throw new Error(`cannot repair ${report.statePath}: it vanished before the backup was taken; re-run gentle-mcp doctor`);
    }
    store.save(projectPath, salvaged.state);
    const after = diagnoseState(projectPath, store);
    return { ...after, repairable: false, repaired: { backupPath, dropped: [...salvaged.dropped] } };
  });
}

/** Short human report: the state path, its validity and every problem entry. */
export function formatDoctorReport(report: DoctorReport, options: { dryRun?: boolean } = {}): string {
  const lines: string[] = [`state: ${report.statePath}${report.exists ? '' : ' (missing)'}`];
  if (!report.exists) return `${lines.join('\n')}\n`;
  if (!report.jsonValid) {
    lines.push(`  json: invalid: ${report.jsonError ?? 'unknown error'}`);
    return `${lines.join('\n')}\n`;
  }
  lines.push(`  state: ${report.stateValid ? 'valid' : `invalid: ${report.stateError ?? 'unknown error'}`}`);
  lines.push(
    `  reviews: ${report.reviews.length}${report.invalidReviews > 0 ? ` (${report.invalidReviews} invalid)` : ''}`,
  );
  for (const review of report.reviews) {
    if (review.valid && review.evidenceValid !== false) continue;
    const why = review.valid ? 'evidence chain is broken' : (review.reason ?? 'invalid');
    lines.push(`    reviews[${review.index}] id=${review.id ?? '(none)'}: ${why}`);
  }
  if (report.repaired !== undefined) {
    lines.push(`  repaired: backup ${report.repaired.backupPath}, dropped ${report.repaired.dropped.length} review(s)`);
  } else if (options.dryRun === true) {
    lines.push('  dry-run: nothing written');
  } else if (report.repairable) {
    lines.push('  run: gentle-mcp doctor --repair');
  }
  return `${lines.join('\n')}\n`;
}
