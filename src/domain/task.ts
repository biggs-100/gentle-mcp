import { createHash } from 'node:crypto';

export type TaskStatus = 'pending' | 'in_progress' | 'blocked' | 'done' | 'cancelled';
export type EvidenceKind = 'file' | 'command' | 'note';

export interface Evidence {
  readonly id: string;
  readonly kind: EvidenceKind;
  readonly ref: string;
  readonly summary?: string;
  readonly sha256: string;
  readonly outputSha256?: string;
  readonly recordedAt: string;
}

export interface Task {
  readonly id: string;
  readonly title: string;
  readonly requirement?: string;
  readonly status: TaskStatus;
  readonly evidence: readonly Evidence[];
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly lastReason?: string;
}

export const TASK_STATUSES: readonly TaskStatus[] = ['pending', 'in_progress', 'blocked', 'done', 'cancelled'];
export const EVIDENCE_KINDS: readonly EvidenceKind[] = ['file', 'command', 'note'];

/** The only legal edges of the workflow state machine. done/cancelled are terminal. */
const TRANSITIONS: Readonly<Record<TaskStatus, readonly TaskStatus[]>> = {
  pending: ['in_progress', 'cancelled'],
  in_progress: ['blocked', 'done', 'cancelled'],
  blocked: ['in_progress', 'cancelled'],
  done: [],
  cancelled: [],
};

export function isTerminalStatus(status: TaskStatus): boolean {
  return status === 'done' || status === 'cancelled';
}

/** sha256 hex digest of a UTF-8 string. */
export function hashText(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function validateTitle(title: string): string {
  const trimmed = title.trim();
  if (trimmed.length < 1 || trimmed.length > 200) {
    throw new Error('invalid task title: trimmed title must be 1..200 characters');
  }
  return trimmed;
}

export function createTask(input: {
  id: string;
  title: string;
  requirement?: string;
  now: string;
}): Task {
  if (typeof input.id !== 'string' || input.id.trim().length === 0) {
    throw new Error('invalid task: id is required');
  }
  const title = validateTitle(input.title);
  return {
    id: input.id,
    title,
    ...(input.requirement !== undefined ? { requirement: input.requirement } : {}),
    status: 'pending',
    evidence: [],
    createdAt: input.now,
    updatedAt: input.now,
  };
}

export function transitionTask(task: Task, to: TaskStatus, now: string, reason?: string): Task {
  if (!TASK_STATUSES.includes(to)) {
    throw new Error(`invalid task transition: unknown status ${String(to)}`);
  }
  if (to === task.status) {
    throw new Error(`invalid task transition: ${task.status} -> ${to} is a same-status transition`);
  }
  if (!TRANSITIONS[task.status].includes(to)) {
    throw new Error(`invalid task transition: ${task.status} -> ${to}`);
  }
  if (to === 'done' && !task.evidence.some((item) => item.kind === 'file')) {
    throw new Error('cannot transition task to done without file evidence');
  }
  let lastReason = task.lastReason;
  if (reason !== undefined) {
    const trimmed = reason.trim();
    if (trimmed.length > 500) {
      throw new Error('invalid task transition reason: must be at most 500 characters');
    }
    if (trimmed.length > 0) lastReason = trimmed;
  }
  return {
    ...task,
    evidence: task.evidence.map((item) => ({ ...item })),
    status: to,
    updatedAt: now,
    ...(lastReason !== undefined ? { lastReason } : {}),
  };
}

function validateEvidence(evidence: Evidence): void {
  if (typeof evidence.id !== 'string' || evidence.id.trim().length === 0) {
    throw new Error('invalid evidence: id is required');
  }
  if (!EVIDENCE_KINDS.includes(evidence.kind)) {
    throw new Error(`invalid evidence: unknown kind ${String(evidence.kind)}`);
  }
  if (typeof evidence.ref !== 'string' || evidence.ref.trim().length === 0) {
    throw new Error('invalid evidence: ref is required');
  }
  if (typeof evidence.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(evidence.sha256)) {
    throw new Error('invalid evidence: sha256 must be a 64-character hex digest');
  }
  if (typeof evidence.recordedAt !== 'string' || evidence.recordedAt.length === 0) {
    throw new Error('invalid evidence: recordedAt is required');
  }
  if (evidence.summary !== undefined && typeof evidence.summary !== 'string') {
    throw new Error('invalid evidence: summary must be a string');
  }
  if (
    evidence.outputSha256 !== undefined &&
    (typeof evidence.outputSha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(evidence.outputSha256))
  ) {
    throw new Error('invalid evidence: outputSha256 must be a 64-character hex digest');
  }
}

/** Append evidence immutably. Evidence is append-only: there is no removal API. */
export function attachEvidence(task: Task, evidence: Evidence, now: string): Task {
  if (isTerminalStatus(task.status)) {
    throw new Error(`cannot attach evidence to a ${task.status} task`);
  }
  validateEvidence(evidence);
  return {
    ...task,
    evidence: [...task.evidence.map((item) => ({ ...item })), { ...evidence }],
    updatedAt: now,
  };
}
