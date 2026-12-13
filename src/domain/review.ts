import { createHash } from 'node:crypto';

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

export type ReviewEvidenceKind = 'started' | 'finding_captured' | 'sealed' | 'acknowledged';

export interface ReviewEvidenceEvent {
  readonly seq: number;
  readonly kind: ReviewEvidenceKind;
  readonly at: string;
  readonly prevHash: string;
  readonly hash: string;
  readonly findingIndex?: number;
  readonly lens?: ReviewLens;
  readonly severity?: FindingSeverity;
  readonly path?: string;
  readonly line?: number;
  readonly attestedBy?: string;
  readonly message?: string;
  readonly verdict?: ReviewVerdict;
  readonly findingsCount?: number;
  readonly diffSha256?: string;
  readonly ackBy?: string;
}

export interface Review {
  readonly id: string;
  readonly taskId?: string;
  readonly baseRef: string;
  readonly diffSha256: string;
  readonly filesChanged: readonly string[];
  readonly frozenFiles: readonly FrozenFile[];
  readonly findings: readonly Finding[];
  readonly evidence: readonly ReviewEvidenceEvent[];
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
export const REVIEW_EVIDENCE_KINDS: readonly ReviewEvidenceKind[] = [
  'started',
  'finding_captured',
  'sealed',
  'acknowledged',
];
export const REVIEW_EVIDENCE_GENESIS = '0'.repeat(64);

const SHA256_RE = /^[0-9a-f]{64}$/i;

type EvidenceDraft = Omit<ReviewEvidenceEvent, 'seq' | 'prevHash' | 'hash'>;

function canonicalEvidenceHash(event: Omit<ReviewEvidenceEvent, 'hash'>): string {
  const payload: Record<string, unknown> = {
    seq: event.seq,
    kind: event.kind,
    at: event.at,
    prevHash: event.prevHash,
  };
  if (event.findingIndex !== undefined) payload.findingIndex = event.findingIndex;
  if (event.lens !== undefined) payload.lens = event.lens;
  if (event.severity !== undefined) payload.severity = event.severity;
  if (event.path !== undefined) payload.path = event.path;
  if (event.line !== undefined) payload.line = event.line;
  if (event.attestedBy !== undefined) payload.attestedBy = event.attestedBy;
  if (event.message !== undefined) payload.message = event.message;
  if (event.verdict !== undefined) payload.verdict = event.verdict;
  if (event.findingsCount !== undefined) payload.findingsCount = event.findingsCount;
  if (event.diffSha256 !== undefined) payload.diffSha256 = event.diffSha256;
  if (event.ackBy !== undefined) payload.ackBy = event.ackBy;
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

function makeEvidenceEvent(seq: number, prevHash: string, draft: EvidenceDraft): ReviewEvidenceEvent {
  const withoutHash: Omit<ReviewEvidenceEvent, 'hash'> = {
    seq,
    kind: draft.kind,
    at: draft.at,
    prevHash,
    ...(draft.findingIndex !== undefined ? { findingIndex: draft.findingIndex } : {}),
    ...(draft.lens !== undefined ? { lens: draft.lens } : {}),
    ...(draft.severity !== undefined ? { severity: draft.severity } : {}),
    ...(draft.path !== undefined ? { path: draft.path } : {}),
    ...(draft.line !== undefined ? { line: draft.line } : {}),
    ...(draft.attestedBy !== undefined ? { attestedBy: draft.attestedBy } : {}),
    ...(draft.message !== undefined ? { message: draft.message } : {}),
    ...(draft.verdict !== undefined ? { verdict: draft.verdict } : {}),
    ...(draft.findingsCount !== undefined ? { findingsCount: draft.findingsCount } : {}),
    ...(draft.diffSha256 !== undefined ? { diffSha256: draft.diffSha256 } : {}),
    ...(draft.ackBy !== undefined ? { ackBy: draft.ackBy } : {}),
  };
  return { ...withoutHash, hash: canonicalEvidenceHash(withoutHash) };
}

function appendEvidenceEvent(
  evidence: readonly ReviewEvidenceEvent[],
  draft: EvidenceDraft,
): ReviewEvidenceEvent {
  const seq = evidence.length;
  const prevHash = seq === 0 ? REVIEW_EVIDENCE_GENESIS : evidence[seq - 1].hash;
  return makeEvidenceEvent(seq, prevHash, draft);
}

/**
 * Verify the hash-linked evidence chain. A missing or empty chain (a review
 * persisted before evidence existed) verifies trivially; transitions rebuild
 * such a legacy chain deterministically before appending.
 */
export function verifyReviewEvidence(review: Review): boolean {
  const evidence = review.evidence ?? [];
  if (!Array.isArray(evidence) || evidence.length === 0) return true;
  for (let index = 0; index < evidence.length; index += 1) {
    const event = evidence[index];
    if (event.seq !== index) return false;
    const expectedPrevHash = index === 0 ? REVIEW_EVIDENCE_GENESIS : evidence[index - 1].hash;
    if (event.prevHash !== expectedPrevHash) return false;
    if (event.hash !== canonicalEvidenceHash(event)) return false;
  }
  // The chain must also agree with the plain stored fields: a hand edit to
  // findings, verdict, diff or ack fields leaves the hashes above intact,
  // so without these cross-checks it would pass the next transition.
  if (evidence[0].kind !== 'started') return false;
  if (evidence[0].diffSha256 !== review.diffSha256) return false;

  let cursor = 1;
  const findingEvents: ReviewEvidenceEvent[] = [];
  while (cursor < evidence.length && evidence[cursor].kind === 'finding_captured') {
    findingEvents.push(evidence[cursor]);
    cursor += 1;
  }
  let sealedEvent: ReviewEvidenceEvent | undefined;
  if (cursor < evidence.length && evidence[cursor].kind === 'sealed') {
    sealedEvent = evidence[cursor];
    cursor += 1;
  }
  let acknowledgedEvent: ReviewEvidenceEvent | undefined;
  if (cursor < evidence.length && evidence[cursor].kind === 'acknowledged') {
    acknowledgedEvent = evidence[cursor];
    cursor += 1;
  }
  if (cursor !== evidence.length) return false;

  const findings = review.findings ?? [];
  if (!Array.isArray(findings) || findingEvents.length !== findings.length) return false;
  for (let index = 0; index < findingEvents.length; index += 1) {
    const event = findingEvents[index];
    const finding = findings[index];
    if (event.findingIndex !== index) return false;
    if (event.lens !== finding.lens) return false;
    if (event.severity !== finding.severity) return false;
    if (event.path !== finding.path) return false;
    if (event.line !== finding.line) return false;
    if (event.attestedBy !== finding.attestedBy) return false;
    if (event.message !== finding.message) return false;
  }

  if (sealedEvent) {
    if (sealedEvent.verdict !== review.verdict) return false;
    if (sealedEvent.findingsCount !== findings.length) return false;
    if (sealedEvent.diffSha256 !== review.diffSha256) return false;
  }
  if ((review.status === 'verdict_ready' || review.status === 'acknowledged') && !sealedEvent) return false;

  if (acknowledgedEvent) {
    if (review.status !== 'acknowledged') return false;
    if (acknowledgedEvent.verdict !== review.verdict) return false;
    if (acknowledgedEvent.diffSha256 !== review.diffSha256) return false;
    if (acknowledgedEvent.ackBy !== review.ackBy) return false;
  }
  if (review.status === 'acknowledged' && !acknowledgedEvent) return false;
  return true;
}

function rebuildEvidence(review: Review): ReviewEvidenceEvent[] {
  const chain: ReviewEvidenceEvent[] = [];
  chain.push(
    appendEvidenceEvent(chain, {
      kind: 'started',
      at: review.createdAt,
      diffSha256: review.diffSha256,
    }),
  );
  review.findings.forEach((finding, index) => {
    chain.push(
      appendEvidenceEvent(chain, {
        kind: 'finding_captured',
        at: finding.recordedAt,
        findingIndex: index,
        lens: finding.lens,
        severity: finding.severity,
        ...(finding.path !== undefined ? { path: finding.path } : {}),
        ...(finding.line !== undefined ? { line: finding.line } : {}),
        ...(finding.attestedBy !== undefined ? { attestedBy: finding.attestedBy } : {}),
        message: finding.message.trim(),
      }),
    );
  });
  if (review.verdict !== undefined) {
    chain.push(
      appendEvidenceEvent(chain, {
        kind: 'sealed',
        at: review.updatedAt,
        verdict: review.verdict,
        findingsCount: review.findings.length,
        diffSha256: review.diffSha256,
      }),
    );
  }
  return chain;
}

function evidenceForTransition(review: Review): ReviewEvidenceEvent[] {
  const evidence = review.evidence ?? [];
  if (!Array.isArray(evidence) || evidence.length === 0) return rebuildEvidence(review);
  if (!verifyReviewEvidence(review)) throw new Error('review evidence chain is broken');
  return evidence.map((event) => ({ ...event }));
}

function cloneFinding(finding: Finding): Finding {
  return { ...finding };
}

export function cloneReview(review: Review): Review {
  return {
    ...review,
    filesChanged: [...review.filesChanged],
    frozenFiles: (review.frozenFiles ?? []).map((file) => ({ ...file })),
    findings: review.findings.map(cloneFinding),
    evidence: (review.evidence ?? []).map((event) => ({ ...event })),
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
    evidence: [
      makeEvidenceEvent(0, REVIEW_EVIDENCE_GENESIS, {
        kind: 'started',
        at: input.now,
        diffSha256: input.diffSha256,
      }),
    ],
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
  const evidence = evidenceForTransition(review);
  const event = appendEvidenceEvent(evidence, {
    kind: 'finding_captured',
    at: now,
    findingIndex: review.findings.length,
    lens: finding.lens,
    severity: finding.severity,
    ...(finding.path !== undefined ? { path: finding.path } : {}),
    ...(finding.line !== undefined ? { line: finding.line } : {}),
    ...(finding.attestedBy !== undefined ? { attestedBy: finding.attestedBy } : {}),
    message,
  });
  return {
    ...review,
    filesChanged: [...review.filesChanged],
    frozenFiles: review.frozenFiles.map((file) => ({ ...file })),
    findings: [...review.findings.map(cloneFinding), { ...finding, message }],
    evidence: [...evidence, event],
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
  const evidence = evidenceForTransition(review);
  const event = appendEvidenceEvent(evidence, {
    kind: 'sealed',
    at: now,
    verdict,
    findingsCount: review.findings.length,
    diffSha256: review.diffSha256,
  });
  return {
    ...cloneReview(review),
    status: 'verdict_ready',
    verdict,
    evidence: [...evidence, event],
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
  // Verify the chain against the stored fields before trusting the stored
  // verdict: a tampered findings/verdict edit must report as a broken chain.
  const evidence = evidenceForTransition(review);
  if (review.verdict !== 'approved') {
    throw new Error('cannot acknowledge a changes_requested review: only an approved verdict can burn authority');
  }
  const event = appendEvidenceEvent(evidence, {
    kind: 'acknowledged',
    at: input.now,
    ...(ackBy !== undefined ? { ackBy } : {}),
    verdict: review.verdict,
    diffSha256: review.diffSha256,
  });
  return {
    ...cloneReview(review),
    status: 'acknowledged',
    acknowledgedAt: input.now,
    ...(ackBy !== undefined ? { ackBy } : {}),
    evidence: [...evidence, event],
    updatedAt: input.now,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateEvidenceEvents(
  value: unknown,
  fail: (reason: string) => Error,
): ReviewEvidenceEvent[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw fail('evidence must be an array');
  return value.map((entry, index) => {
    const at = `evidence[${index}]`;
    if (!isRecord(entry)) throw fail(`${at} must be an object`);
    if (typeof entry.seq !== 'number' || !Number.isInteger(entry.seq) || entry.seq !== index) {
      throw fail(`${at}.seq must equal its index`);
    }
    if (typeof entry.kind !== 'string' || !REVIEW_EVIDENCE_KINDS.includes(entry.kind as ReviewEvidenceKind)) {
      throw fail(`${at}.kind is invalid`);
    }
    if (typeof entry.at !== 'string' || entry.at.length === 0) {
      throw fail(`${at}.at must be a non-empty string`);
    }
    if (typeof entry.prevHash !== 'string' || !SHA256_RE.test(entry.prevHash)) {
      throw fail(`${at}.prevHash must be a 64-character hex digest`);
    }
    if (typeof entry.hash !== 'string' || !SHA256_RE.test(entry.hash)) {
      throw fail(`${at}.hash must be a 64-character hex digest`);
    }
    if (
      entry.findingIndex !== undefined &&
      (typeof entry.findingIndex !== 'number' || !Number.isInteger(entry.findingIndex) || entry.findingIndex < 0)
    ) {
      throw fail(`${at}.findingIndex must be a non-negative integer`);
    }
    if (entry.lens !== undefined && (typeof entry.lens !== 'string' || !REVIEW_LENSES.includes(entry.lens as ReviewLens))) {
      throw fail(`${at}.lens is invalid`);
    }
    if (
      entry.severity !== undefined &&
      (typeof entry.severity !== 'string' || !FINDING_SEVERITIES.includes(entry.severity as FindingSeverity))
    ) {
      throw fail(`${at}.severity is invalid`);
    }
    if (entry.path !== undefined) {
      if (
        typeof entry.path !== 'string' ||
        entry.path.trim().length === 0 ||
        entry.path.startsWith('/') ||
        entry.path.includes('\\') ||
        entry.path.split('/').includes('..')
      ) {
        throw fail(`${at}.path must be a relative path with no leading /, no backslash and no .. segments`);
      }
    }
    if (entry.line !== undefined && (typeof entry.line !== 'number' || !Number.isInteger(entry.line) || entry.line < 1)) {
      throw fail(`${at}.line must be an integer >= 1`);
    }
    let message: string | undefined;
    if (entry.message !== undefined) {
      if (typeof entry.message !== 'string') throw fail(`${at}.message must be a string of 1..2000 trimmed characters`);
      message = entry.message.trim();
      if (message.length < 1 || message.length > 2000) {
        throw fail(`${at}.message must be a string of 1..2000 trimmed characters`);
      }
    }
    if (entry.verdict !== undefined && (typeof entry.verdict !== 'string' || !REVIEW_VERDICTS.includes(entry.verdict as ReviewVerdict))) {
      throw fail(`${at}.verdict is invalid`);
    }
    if (
      entry.findingsCount !== undefined &&
      (typeof entry.findingsCount !== 'number' || !Number.isInteger(entry.findingsCount) || entry.findingsCount < 0)
    ) {
      throw fail(`${at}.findingsCount must be a non-negative integer`);
    }
    if (entry.diffSha256 !== undefined && (typeof entry.diffSha256 !== 'string' || !SHA256_RE.test(entry.diffSha256))) {
      throw fail(`${at}.diffSha256 must be a 64-character hex digest`);
    }
    for (const field of ['attestedBy', 'ackBy'] as const) {
      const fieldValue = entry[field];
      if (fieldValue !== undefined && (typeof fieldValue !== 'string' || fieldValue.trim().length > 200)) {
        throw fail(`${at}.${field} must be at most 200 characters`);
      }
    }
    return {
      seq: entry.seq,
      kind: entry.kind as ReviewEvidenceKind,
      at: entry.at,
      prevHash: entry.prevHash,
      ...(entry.findingIndex !== undefined ? { findingIndex: entry.findingIndex as number } : {}),
      ...(entry.lens !== undefined ? { lens: entry.lens as ReviewLens } : {}),
      ...(entry.severity !== undefined ? { severity: entry.severity as FindingSeverity } : {}),
      ...(entry.path !== undefined ? { path: entry.path as string } : {}),
      ...(entry.line !== undefined ? { line: entry.line as number } : {}),
      ...(entry.attestedBy !== undefined ? { attestedBy: entry.attestedBy as string } : {}),
      ...(message !== undefined ? { message } : {}),
      ...(entry.verdict !== undefined ? { verdict: entry.verdict as ReviewVerdict } : {}),
      ...(entry.findingsCount !== undefined ? { findingsCount: entry.findingsCount as number } : {}),
      ...(entry.diffSha256 !== undefined ? { diffSha256: entry.diffSha256 as string } : {}),
      ...(entry.ackBy !== undefined ? { ackBy: entry.ackBy as string } : {}),
      hash: entry.hash,
    };
  });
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
  const evidence = validateEvidenceEvents(value.evidence, fail);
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
    evidence,
    status,
    ...(value.verdict !== undefined ? { verdict: value.verdict as ReviewVerdict } : {}),
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
    ...(value.acknowledgedAt !== undefined ? { acknowledgedAt: value.acknowledgedAt as string } : {}),
    ...(value.ackBy !== undefined ? { ackBy: value.ackBy as string } : {}),
  };
}
