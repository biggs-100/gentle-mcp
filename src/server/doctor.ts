import { createHash } from 'node:crypto';

import type { JsonStateStore } from '../adapters/json-state-store.js';
import { FileReviewObjectStore } from '../adapters/review-object-store.js';
import {
  diagnoseProjectState,
  parseProjectStateSalvagingReviews,
  type ProjectStateDiagnosis,
  type ReviewEntryDiagnosis,
} from '../domain/project-state.js';
import { verifyReviewEvidence, type Review } from '../domain/review.js';
import type { ObjectStoreHealth, ReviewObjectStore } from '../ports/review-object-store.js';

/** One review's stored-patch link: its identity, the pointer's object and whether it verifies. */
export interface ReviewPatchDiagnosis {
  readonly reviewId: string;
  readonly diffSha256: string;
  readonly object?: string;
  readonly present: boolean;
  readonly verified: boolean;
}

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
  /** Health of the content-addressed patch store (under the git common dir in a checkout, else `.gentle-mcp/objects`). */
  objects: ObjectStoreHealth;
  /** Per valid review, the pointer/object state of its stored patch. */
  patches: ReviewPatchDiagnosis[];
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

/**
 * The stored-patch link of every schema-valid review, paired with the salvaged
 * reviews exactly like the evidence check: when the surrounding state cannot
 * be salvaged for inspection the list stays empty rather than guessing.
 */
function withPatchLinks(
  parsed: unknown,
  reviews: readonly ReviewEntryDiagnosis[],
  objectStore: ReviewObjectStore,
  projectPath: string,
): ReviewPatchDiagnosis[] {
  let kept: readonly Review[];
  try {
    kept = parseProjectStateSalvagingReviews(parsed).state.reviews;
  } catch {
    return [];
  }
  const links: ReviewPatchDiagnosis[] = [];
  let next = 0;
  for (const review of reviews) {
    if (!review.valid) continue;
    const candidate = kept[next++];
    if (candidate === undefined) continue;
    links.push({ reviewId: candidate.id, ...objectStore.patchLink(projectPath, candidate.diffSha256) });
  }
  return links;
}

/** Read-only diagnosis of the project state file, each stored review entry and the patch store. */
export function diagnoseState(
  projectPath: string,
  store: JsonStateStore,
  objectStore: ReviewObjectStore = new FileReviewObjectStore(),
): DoctorReport {
  const statePath = store.statePath(projectPath);
  const objects = objectStore.health(projectPath);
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
      objects,
      patches: [],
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
      objects,
      patches: [],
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
    objects,
    patches: withPatchLinks(parsed, reviews, objectStore, projectPath),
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

/**
 * Resolve a review id or a diffSha256 to the stored patch bytes. A 64-hex
 * token is the review identity itself; anything else is a review id, looked
 * up through the SALVAGED state because doctor must work on a damaged file.
 * Refuses a missing pointer, a missing object or a corrupted object (the bytes
 * no longer hash to their key) - it never returns unverified bytes.
 */
export function readStoredPatch(
  projectPath: string,
  store: JsonStateStore,
  objectStore: ReviewObjectStore,
  idOrDigest: string,
): Buffer {
  const diffSha256 = /^[0-9a-f]{64}$/.test(idOrDigest)
    ? idOrDigest
    : reviewDiffSha256(projectPath, store, idOrDigest);
  let object: string | null;
  try {
    object = objectStore.patchObject(projectPath, diffSha256);
  } catch (error) {
    throw new Error(`cannot read the stored patch pointer for ${idOrDigest}: ${message(error)}; run gentle-mcp doctor`);
  }
  if (object === null) {
    throw new Error(`no stored patch for ${idOrDigest}; run gentle-mcp doctor to inspect the object store`);
  }
  let bytes: Buffer | null;
  try {
    bytes = objectStore.get(projectPath, object);
  } catch (error) {
    throw new Error(`cannot read stored patch object ${object} for ${idOrDigest}: ${message(error)}; run gentle-mcp doctor`);
  }
  if (bytes === null) {
    throw new Error(
      `stored patch object ${object} is missing for ${idOrDigest}; run gentle-mcp doctor to inspect the object store`,
    );
  }
  if (createHash('sha256').update(bytes).digest('hex') !== object) {
    throw new Error(`stored patch for ${idOrDigest} is corrupted: object ${object} does not hash to its key; run gentle-mcp doctor`);
  }
  return bytes;
}

/** The diff identity of one review id, read through the salvaged state. */
function reviewDiffSha256(projectPath: string, store: JsonStateStore, reviewId: string): string {
  const raw = store.readRaw(projectPath);
  if (raw === null) throw new Error(`no project state for ${reviewId}; run gentle-mcp doctor`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`cannot read project state for ${reviewId}: ${message(error)}; run gentle-mcp doctor`);
  }
  const review = parseProjectStateSalvagingReviews(parsed).state.reviews.find((candidate) => candidate.id === reviewId);
  if (review === undefined) throw new Error(`review not found: ${reviewId}; run gentle-mcp doctor to list stored reviews`);
  return review.diffSha256;
}

/** Short human report: the state path, its validity and every problem entry. */
export function formatDoctorReport(report: DoctorReport, options: { dryRun?: boolean } = {}): string {
  const lines: string[] = [`state: ${report.statePath}${report.exists ? '' : ' (missing)'}`];
  const objectLines = [
    `  objects: ${report.objects.total} stored, ${report.objects.verified} verified` +
      (report.objects.corrupted.length > 0 ? `, ${report.objects.corrupted.length} corrupted` : '') +
      (report.objects.unreadable.length > 0 ? `, ${report.objects.unreadable.length} unreadable` : '') +
      (report.objects.error !== undefined ? `: ${report.objects.error}` : ''),
    `  objects root: ${report.objects.root}`,
    ...(report.objects.fallback !== undefined ? [`  objects fallback: ${report.objects.fallback}`] : []),
  ];
  if (!report.exists) return `${[...lines, ...objectLines].join('\n')}\n`;
  if (!report.jsonValid) {
    lines.push(`  json: invalid: ${report.jsonError ?? 'unknown error'}`);
    return `${[...lines, ...objectLines].join('\n')}\n`;
  }
  lines.push(`  state: ${report.stateValid ? 'valid' : `invalid: ${report.stateError ?? 'unknown error'}`}`);
  lines.push(
    `  reviews: ${report.reviews.length}${report.invalidReviews > 0 ? ` (${report.invalidReviews} invalid)` : ''}`,
  );
  lines.push(...objectLines);
  for (const review of report.reviews) {
    if (review.valid && review.evidenceValid !== false) continue;
    const why = review.valid ? 'evidence chain is broken' : (review.reason ?? 'invalid');
    lines.push(`    reviews[${review.index}] id=${review.id ?? '(none)'}: ${why}`);
  }
  for (const patch of report.patches) {
    if (patch.present && patch.verified) continue;
    const state =
      patch.object === undefined
        ? 'no pointer'
        : !patch.present
          ? `object ${patch.object} missing`
          : `object ${patch.object} corrupted`;
    lines.push(`    patch ${patch.reviewId} diff=${patch.diffSha256}: ${state}`);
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
