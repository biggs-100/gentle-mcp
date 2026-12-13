export type ReviewLens = 'risk' | 'readability' | 'reliability' | 'resilience';
export type FindingSeverity = 'blocker' | 'warning' | 'suggestion';
export type ReviewStatus = 'capturing' | 'verdict_ready' | 'acknowledged';
export type ReviewVerdict = 'approved' | 'changes_requested';

export interface FrozenFile {
  readonly path: string;
  readonly sha256: string;
  readonly size: number;
  readonly lineCount: number;
  readonly deleted?: boolean;
}

export interface Finding {
  readonly lens: ReviewLens;
  readonly severity: FindingSeverity;
  readonly path?: string;
  readonly line?: number;
  readonly message: string;
  readonly attestedBy?: string;
  readonly recordedAt: string;
}

export interface Review {
  readonly id: string;
  readonly taskId?: string;
  readonly baseRef: string;
  readonly diffSha256: string;
  readonly filesChanged: readonly string[];
  readonly frozenFiles: readonly FrozenFile[];
  readonly findings: readonly Finding[];
  readonly status: ReviewStatus;
  readonly verdict?: ReviewVerdict;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly acknowledgedAt?: string;
  readonly ackBy?: string;
}

export const REVIEW_LENSES: readonly ReviewLens[] = ['risk', 'readability', 'reliability', 'resilience'];
export const FINDING_SEVERITIES: readonly FindingSeverity[] = ['blocker', 'warning', 'suggestion'];
export const REVIEW_STATUSES: readonly ReviewStatus[] = ['capturing', 'verdict_ready', 'acknowledged'];
export const REVIEW_VERDICTS: readonly ReviewVerdict[] = ['approved', 'changes_requested'];

const SHA256_RE = /^[0-9a-f]{64}$/i;

function cloneFinding(finding: Finding): Finding {
  return { ...finding };
}

export function cloneReview(review: Review): Review {
  return {
    ...review,
    filesChanged: [...review.filesChanged],
    frozenFiles: (review.frozenFiles ?? []).map((file) => ({ ...file })),
    findings: review.findings.map(cloneFinding),
  };
}

function validateFrozenFiles(
  files: readonly FrozenFile[],
  fail: (reason: string) => Error,
): FrozenFile[] {
  if (!Array.isArray(files)) throw fail('frozenFiles must be an array');
  const seen = new Set<string>();
  return files.map((file, index) => {
    const at = `frozenFiles[${index}]`;
    if (!isRecord(file)) throw fail(`${at} must be an object`);
    // Machine-generated from git output: a POSIX filename may legally
    // contain a backslash, and containment was already proven by the
    // adapter's realpath check. Only caller-shaped escapes reject here.
    if (typeof file.path !== 'string' || file.path.startsWith('/') || file.path.split('/').includes('..')) {
      throw fail(`${at}.path must be a relative path with no leading / and no .. segments`);
    }
    if (seen.has(file.path)) throw fail(`duplicate frozen file path: ${file.path}`);
    seen.add(file.path);
    if (typeof file.sha256 !== 'string' || !SHA256_RE.test(file.sha256)) {
      throw fail(`${at}.sha256 must be a 64-character hex digest`);
    }
    if (typeof file.size !== 'number' || !Number.isInteger(file.size) || file.size < 0) {
      throw fail(`${at}.size must be a non-negative integer`);
    }
    if (typeof file.lineCount !== 'number' || !Number.isInteger(file.lineCount) || file.lineCount < 0) {
      throw fail(`${at}.lineCount must be a non-negative integer`);
    }
    if (file.deleted !== undefined && typeof file.deleted !== 'boolean') {
      throw fail(`${at}.deleted must be a boolean`);
    }
    return {
      path: file.path,
      sha256: file.sha256,
      size: file.size,
      lineCount: file.lineCount,
      ...(file.deleted ? { deleted: true } : {}),
    };
  });
}

function validateFindingFields(finding: Finding, fail: (reason: string) => Error): { message: string } {
  if (!REVIEW_LENSES.includes(finding.lens)) {
    throw fail(`unknown lens ${String(finding.lens)}`);
  }
  if (!FINDING_SEVERITIES.includes(finding.severity)) {
    throw fail(`unknown severity ${String(finding.severity)}`);
  }
  if (typeof finding.message !== 'string') {
    throw fail('invalid finding message: must be a string of 1..2000 trimmed characters');
  }
  const message = finding.message.trim();
  if (message.length < 1 || message.length > 2000) {
    throw fail('invalid finding message: must be 1..2000 trimmed characters');
  }
  if (finding.path !== undefined) {
    if (
      typeof finding.path !== 'string' ||
      finding.path.trim().length === 0 ||
      finding.path.startsWith('/') ||
      finding.path.includes('\\') ||
      finding.path.split('/').includes('..')
    ) {
      throw fail('invalid finding path: must be a relative path with no leading /, no backslash and no .. segments');
    }
  }
  if (finding.line !== undefined) {
    if (typeof finding.line !== 'number' || !Number.isInteger(finding.line) || finding.line < 1) {
      throw fail('invalid finding line: must be an integer >= 1');
    }
  }
  if (finding.attestedBy !== undefined) {
    if (typeof finding.attestedBy !== 'string' || finding.attestedBy.trim().length === 0 || finding.attestedBy.trim().length > 200) {
      throw fail('invalid finding attestedBy: must be at most 200 characters');
    }
  }
  if (typeof finding.recordedAt !== 'string' || finding.recordedAt.length === 0) {
    throw fail('recordedAt is required');
  }
  return { message };
}

export function createReview(input: {
  id: string;
  taskId?: string;
  baseRef: string;
  diffSha256: string;
  filesChanged: readonly string[];
  frozenFiles?: readonly FrozenFile[];
  now: string;
}): Review {
  if (typeof input.id !== 'string' || input.id.trim().length === 0) {
    throw new Error('invalid review: id is required');
  }
  if (input.taskId !== undefined && (typeof input.taskId !== 'string' || input.taskId.trim().length === 0)) {
    throw new Error('invalid review: taskId must be a non-empty string when present');
  }
  // "" is the stored unborn-HEAD/index label and must round-trip through seal.
  if (typeof input.baseRef !== 'string' || (input.baseRef.trim().length === 0 && input.baseRef !== '')) {
    throw new Error('invalid review: baseRef must be a string');
  }
  if (typeof input.diffSha256 !== 'string' || !SHA256_RE.test(input.diffSha256)) {
    throw new Error('invalid review: diffSha256 must be a 64-character hex digest');
  }
  if (!Array.isArray(input.filesChanged) || input.filesChanged.some((file) => typeof file !== 'string')) {
    throw new Error('invalid review: filesChanged must be an array of strings');
  }
  const frozenFiles = validateFrozenFiles(input.frozenFiles ?? [], (reason) => new Error(`invalid review: ${reason}`));
  if (typeof input.now !== 'string' || input.now.length === 0) {
    throw new Error('invalid review: now is required');
  }
  return {
    id: input.id,
    ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
    baseRef: input.baseRef,
    diffSha256: input.diffSha256,
    filesChanged: [...input.filesChanged],
    frozenFiles,
    findings: [],
    status: 'capturing',
    createdAt: input.now,
    updatedAt: input.now,
  };
}

/** Append a finding immutably. Findings are only capturable while capturing. */
export function captureFinding(review: Review, finding: Finding, now: string): Review {
  if (review.status !== 'capturing') {
    throw new Error(`cannot capture findings on a ${review.status} review`);
  }
  const { message } = validateFindingFields(finding, (reason) => new Error(`invalid finding: ${reason}`));
  if (finding.path !== undefined) {
    const frozen = review.frozenFiles.find((file) => file.path === finding.path);
    if (!frozen) {
      throw new Error(`finding path is not in frozen candidate: ${finding.path}`);
    }
    if (frozen.deleted) {
      throw new Error(`finding cites a deleted frozen file: ${finding.path}`);
    }
    if (finding.line !== undefined && finding.line > frozen.lineCount) {
      throw new Error(`finding line exceeds frozen candidate: ${finding.path}:${finding.line}`);
    }
  }
  return {
    ...review,
    filesChanged: [...review.filesChanged],
    frozenFiles: review.frozenFiles.map((file) => ({ ...file })),
    findings: [...review.findings.map(cloneFinding), { ...finding, message }],
    updatedAt: now,
  };
}

/** The lenses with at least one captured finding, sorted and unique. */
export function capturedLenses(review: Review): ReviewLens[] {
  return [...new Set(review.findings.map((finding) => finding.lens))].sort();
}

function missingLenses(review: Review): ReviewLens[] {
  const captured = new Set(capturedLenses(review));
  return REVIEW_LENSES.filter((lens) => !captured.has(lens));
}

/**
 * The deterministic verdict: every lens must have been captured at least
 * once, and any blocker finding makes it `changes_requested`.
 */
export function verdictFor(review: Review): ReviewVerdict {
  const missing = missingLenses(review);
  if (missing.length > 0) {
    throw new Error(`review is incomplete: missing lenses: ${missing.join(', ')}`);
  }
  return review.findings.some((finding) => finding.severity === 'blocker')
    ? 'changes_requested'
    : 'approved';
}

export function sealReview(review: Review, now: string): Review {
  if (review.status !== 'capturing') {
    throw new Error(`cannot seal a ${review.status} review`);
  }
  const verdict = verdictFor(review);
  return {
    ...cloneReview(review),
    status: 'verdict_ready',
    verdict,
    updatedAt: now,
  };
}

export function acknowledgeReview(review: Review, input: { now: string; by?: string }): Review {
  if (review.status !== 'verdict_ready') {
    throw new Error(`cannot acknowledge a ${review.status} review`);
  }
  let ackBy: string | undefined;
  if (input.by !== undefined) {
    if (typeof input.by !== 'string' || input.by.trim().length === 0 || input.by.trim().length > 200) {
      throw new Error('invalid review acknowledgement: by must be at most 200 characters');
    }
    ackBy = input.by.trim();
  }
  return {
    ...cloneReview(review),
    status: 'acknowledged',
    acknowledgedAt: input.now,
    ...(ackBy !== undefined ? { ackBy } : {}),
    updatedAt: input.now,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Validate a persisted review shape (narrow: field types, enums and the
 * finding rules only — transition rules live in the functions above) and
 * return a normalized clone, or throw `invalid review shape: ...`.
 * project-state.ts duplicates these narrow checks in its parser rather than
 * importing this validator, because Node type-stripping cannot runtime-
 * resolve `./review.js` from `src/` tests; both sides are pinned by tests
 * so the duplicated rules cannot drift apart silently.
 */
export function validateReviewShape(value: unknown): Review {
  const fail = (reason: string): Error => new Error(`invalid review shape: ${reason}`);
  if (!isRecord(value)) throw fail('review must be an object');
  if (typeof value.id !== 'string' || value.id.trim().length === 0) throw fail('id must be a non-empty string');
  if (value.taskId !== undefined && (typeof value.taskId !== 'string' || value.taskId.trim().length === 0)) {
    throw fail('taskId must be a non-empty string');
  }
  if (typeof value.baseRef !== 'string' || (value.baseRef.trim().length === 0 && value.baseRef !== '')) throw fail('baseRef must be a string');
  if (typeof value.diffSha256 !== 'string' || !SHA256_RE.test(value.diffSha256)) {
    throw fail('diffSha256 must be a 64-character hex digest');
  }
  if (!Array.isArray(value.filesChanged) || value.filesChanged.some((file) => typeof file !== 'string')) {
    throw fail('filesChanged must be an array of strings');
  }
  const frozenFiles = validateFrozenFiles((value.frozenFiles ?? []) as FrozenFile[], fail);
  if (typeof value.status !== 'string' || !REVIEW_STATUSES.includes(value.status as ReviewStatus)) {
    throw fail('status is invalid');
  }
  if (value.verdict !== undefined && (typeof value.verdict !== 'string' || !REVIEW_VERDICTS.includes(value.verdict as ReviewVerdict))) {
    throw fail('verdict is invalid');
  }
  if (typeof value.createdAt !== 'string' || value.createdAt.length === 0) throw fail('createdAt must be a non-empty string');
  if (typeof value.updatedAt !== 'string' || value.updatedAt.length === 0) throw fail('updatedAt must be a non-empty string');
  if (value.acknowledgedAt !== undefined && typeof value.acknowledgedAt !== 'string') throw fail('acknowledgedAt must be a string');
  if (value.ackBy !== undefined && (typeof value.ackBy !== 'string' || value.ackBy.length > 200)) {
    throw fail('ackBy must be a string of at most 200 characters');
  }
  if (!Array.isArray(value.findings)) throw fail('findings must be an array');
  const findings = value.findings.map((entry, index) => {
    if (!isRecord(entry)) throw fail(`findings[${index}] must be an object`);
    const finding: Finding = {
      lens: entry.lens as ReviewLens,
      severity: entry.severity as FindingSeverity,
      ...(entry.path !== undefined ? { path: entry.path as string } : {}),
      ...(entry.line !== undefined ? { line: entry.line as number } : {}),
      ...(entry.attestedBy !== undefined ? { attestedBy: entry.attestedBy as string } : {}),
      message: entry.message as string,
      recordedAt: entry.recordedAt as string,
    };
    const { message } = validateFindingFields(finding, (reason) => fail(`findings[${index}]: ${reason}`));
    return { ...finding, message };
  });
  const status = value.status as ReviewStatus;
  if ((status === 'verdict_ready' || status === 'acknowledged') && value.verdict === undefined) {
    throw fail('verdict is required once a review is sealed');
  }
  if (status === 'acknowledged' && typeof value.acknowledgedAt !== 'string') {
    throw fail('acknowledgedAt is required once a review is acknowledged');
  }
  return {
    id: value.id,
    ...(value.taskId !== undefined ? { taskId: value.taskId as string } : {}),
    baseRef: value.baseRef,
    diffSha256: value.diffSha256,
    filesChanged: [...(value.filesChanged as string[])],
    frozenFiles,
    findings,
    status,
    ...(value.verdict !== undefined ? { verdict: value.verdict as ReviewVerdict } : {}),
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
    ...(value.acknowledgedAt !== undefined ? { acknowledgedAt: value.acknowledgedAt as string } : {}),
    ...(value.ackBy !== undefined ? { ackBy: value.ackBy as string } : {}),
  };
}
