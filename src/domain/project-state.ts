import { basename } from 'node:path';

import type { InstalledFileRecord } from './install-ledger.js';
import type { ComponentId } from './component-catalog.js';
import type { ReviewModePreference } from './review-mode.js';
import type { RecoveryProvenance, Review } from './review.js';
import type { Task } from './task.js';

export type HostKind = 'claude' | 'opencode' | 'pi';

export interface EngramSetupRecord {
  readonly command: string[];
  readonly registeredAt: string;
  readonly pluginSetupAt?: string;
  readonly pluginSetupCommand?: string[];
}

/** A separately installed MCP server registered by setup (stdio command or remote URL). */
export interface ExternalServerRecord {
  readonly command?: string[];
  readonly url?: string;
  readonly registeredAt: string;
}

export interface HostSetupRecord {
  readonly configPath: string;
  readonly entrypoint: string;
  readonly registeredAt: string;
  readonly engram?: EngramSetupRecord;
  readonly codegraph?: ExternalServerRecord;
  readonly context7?: ExternalServerRecord;
  /**
   * SHA-256 ownership ledger of the files this setup installed wholesale
   * (copied plugin/skill files, never the merged shared config). Absent on
   * state written before the ledger existed: ownership of those installs
   * cannot be proven retroactively, so uninstall keeps its legacy behaviour.
   */
  readonly installedFiles?: InstalledFileRecord[];
  /**
   * The component ids this host has installed, sorted and unique (feature
   * 0078). Accumulated across selected setups so a later step can
   * uninstall/sync by component; absent when no component selection was ever
   * recorded, which is the pre-selection behaviour.
   */
  readonly components?: ComponentId[];
}

export interface ProjectState {
  readonly schemaVersion: 1;
  readonly project: { readonly rootPath: string; readonly name: string };
  readonly createdAt: string;
  readonly setups: { readonly claude?: HostSetupRecord; readonly opencode?: HostSetupRecord; readonly pi?: HostSetupRecord };
  readonly tasks: readonly Task[];
  readonly reviews: readonly Review[];
  /** Clone-scoped review mode preference (ADR 0016); absent means unset. */
  readonly reviewMode?: ReviewModePreference;
}

function cloneRecoveryValue(recovery: RecoveryProvenance): RecoveryProvenance {
  return {
    predecessorLineageId: recovery.predecessorLineageId,
    predecessorRevision: recovery.predecessorRevision,
    disposition: recovery.disposition,
    reason: recovery.reason,
    actor: recovery.actor,
    ...(recovery.maintainerAuthorization !== undefined
      ? { maintainerAuthorization: recovery.maintainerAuthorization }
      : {}),
    consumedCorrectionAttempts: recovery.consumedCorrectionAttempts,
    consumedCorrectionLines: recovery.consumedCorrectionLines,
    ...(recovery.evidenceRefs !== undefined ? { evidenceRefs: [...recovery.evidenceRefs] } : {}),
  };
}

function cloneTasks(tasks: readonly Task[]): Task[] {
  return tasks.map((task) => ({ ...task, evidence: task.evidence.map((item) => ({ ...item })) }));
}

function cloneReviews(reviews: readonly Review[]): Review[] {
  return reviews.map((review) => ({
    ...review,
    filesChanged: [...review.filesChanged],
    frozenFiles: (review.frozenFiles ?? []).map((file) => ({ ...file })),
    findings: review.findings.map((finding) => ({ ...finding })),
    evidence: (review.evidence ?? []).map((event) => ({
      ...event,
      ...(event.selectedLenses !== undefined ? { selectedLenses: [...event.selectedLenses] } : {}),
      ...(event.agentEscalation !== undefined ? { agentEscalation: { ...event.agentEscalation } } : {}),
      ...(event.recovery !== undefined ? { recovery: cloneRecoveryValue(event.recovery) } : {}),
      ...(event.generation !== undefined ? { generation: event.generation } : {}),
    })),
    ...(review.recovery !== undefined ? { recovery: cloneRecoveryValue(review.recovery) } : {}),
    ...(review.generation !== undefined ? { generation: review.generation } : {}),
    ...(review.selectedLenses !== undefined ? { selectedLenses: [...review.selectedLenses] } : {}),
    ...(review.lensSelectionReason !== undefined ? { lensSelectionReason: review.lensSelectionReason } : {}),
    ...(review.agentEscalation !== undefined ? { agentEscalation: { ...review.agentEscalation } } : {}),
    ...(review.correctionBaseline !== undefined ? { correctionBaseline: { ...review.correctionBaseline } } : {}),
    ...(review.receipt !== undefined ? { receipt: { ...review.receipt } } : {}),
    ...(review.abandonedAt !== undefined ? { abandonedAt: review.abandonedAt } : {}),
    ...(review.abandonedBy !== undefined ? { abandonedBy: review.abandonedBy } : {}),
    ...(review.abandonReason !== undefined ? { abandonReason: review.abandonReason } : {}),
    ...(review.invalidatedAt !== undefined ? { invalidatedAt: review.invalidatedAt } : {}),
    ...(review.invalidatedBy !== undefined ? { invalidatedBy: review.invalidatedBy } : {}),
    ...(review.invalidateReason !== undefined ? { invalidateReason: review.invalidateReason } : {}),
    ...(review.risk !== undefined
      ? { risk: { tier: review.risk.tier, reasons: [...review.risk.reasons], requiredLenses: [...review.risk.requiredLenses] } }
      : {}),
  }));
}

export function initialState(rootPath: string, createdAt: string): ProjectState {
  return {
    schemaVersion: 1,
    project: { rootPath, name: basename(rootPath) || rootPath },
    createdAt,
    setups: {},
    tasks: [],
    reviews: [],
  };
}

function cloneExternal(record: ExternalServerRecord): ExternalServerRecord {
  return {
    ...(record.command !== undefined ? { command: [...record.command] } : {}),
    ...(record.url !== undefined ? { url: record.url } : {}),
    registeredAt: record.registeredAt,
  };
}

function cloneSetupRecord(record: HostSetupRecord): HostSetupRecord {
  return {
    ...record,
    ...(record.engram !== undefined
      ? {
          engram: {
            command: [...record.engram.command],
            registeredAt: record.engram.registeredAt,
            ...(record.engram.pluginSetupAt !== undefined ? { pluginSetupAt: record.engram.pluginSetupAt } : {}),
            ...(record.engram.pluginSetupCommand !== undefined
              ? { pluginSetupCommand: [...record.engram.pluginSetupCommand] }
              : {}),
          },
        }
      : {}),
    ...(record.codegraph !== undefined ? { codegraph: cloneExternal(record.codegraph) } : {}),
    ...(record.context7 !== undefined ? { context7: cloneExternal(record.context7) } : {}),
    ...(record.installedFiles !== undefined
      ? {
          installedFiles: record.installedFiles.map((file) => ({
            path: file.path,
            sha256: file.sha256,
            ...(file.kind !== undefined ? { kind: file.kind } : {}),
            ...(file.blockIds !== undefined ? { blockIds: [...file.blockIds] } : {}),
          })),
        }
      : {}),
    ...(record.components !== undefined ? { components: [...record.components] } : {}),
  };
}

export function withSetup(state: ProjectState, host: HostKind, record: HostSetupRecord): ProjectState {
  // A setup that does not specify an engram record neither registers nor
  // unregisters Engram: an existing host engram record (and the ownership it
  // proves) survives the plain re-setup untouched. Only uninstall clears it.
  const existing = state.setups[host];
  const merged: HostSetupRecord = {
    ...record,
    ...(record.engram === undefined && existing?.engram !== undefined ? { engram: existing.engram } : {}),
    ...(record.codegraph === undefined && existing?.codegraph !== undefined ? { codegraph: existing.codegraph } : {}),
    ...(record.context7 === undefined && existing?.context7 !== undefined ? { context7: existing.context7 } : {}),
    // Same rule as the records above: a setup that does not specify a ledger
    // neither proves nor disproves ownership, so an existing ledger survives
    // it untouched. Setup itself always passes the ledger it just wrote, so
    // a real re-setup replaces the hashes with the just-installed bytes.
    ...(record.installedFiles === undefined && existing?.installedFiles !== undefined
      ? { installedFiles: existing.installedFiles }
      : {}),
    // Same rule again: a setup that carries no component list neither adds nor
    // drops one; only uninstall clears the record.
    ...(record.components === undefined && existing?.components !== undefined
      ? { components: existing.components }
      : {}),
  };
  return {
    ...state,
    project: { ...state.project },
    setups: { ...state.setups, [host]: cloneSetupRecord(merged) },
    tasks: cloneTasks(state.tasks),
    reviews: cloneReviews(state.reviews),
  };
}

export function withoutSetup(state: ProjectState, host: HostKind): ProjectState {
  const setups = { ...state.setups };
  delete setups[host];
  return {
    ...state,
    project: { ...state.project },
    setups,
    tasks: cloneTasks(state.tasks),
    reviews: cloneReviews(state.reviews),
  };
}

export function withTasks(state: ProjectState, tasks: readonly Task[]): ProjectState {
  return {
    ...state,
    project: { ...state.project },
    setups: { ...state.setups },
    tasks: cloneTasks(tasks),
    reviews: cloneReviews(state.reviews),
  };
}

export function withReviews(state: ProjectState, reviews: readonly Review[]): ProjectState {
  return {
    ...state,
    project: { ...state.project },
    setups: { ...state.setups },
    tasks: cloneTasks(state.tasks),
    reviews: cloneReviews(reviews),
  };
}

/** Clone the state with the clone review-mode preference set, or removed when undefined. */
export function withReviewMode(state: ProjectState, preference: ReviewModePreference | undefined): ProjectState {
  const { reviewMode: _reviewMode, ...rest } = state;
  return {
    ...rest,
    ...(preference !== undefined ? { reviewMode: preference } : {}),
    project: { ...state.project },
    setups: { ...state.setups },
    tasks: cloneTasks(state.tasks),
    reviews: cloneReviews(state.reviews),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function invalid(reason: string): Error {
  return new Error(`invalid gentle-mcp state: ${reason}`);
}

const TASK_STATUSES = new Set(['pending', 'in_progress', 'blocked', 'done', 'cancelled']);
const EVIDENCE_KINDS = new Set(['file', 'command', 'note']);

/**
 * Validate persisted task entries. Shape only: the transition/evidence rules
 * themselves live in task.ts. A state file written before tasks existed has
 * no `tasks` key at all and loads as an empty list (additive, no version bump).
 */
function parseTasks(value: unknown): Task[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw invalid('tasks must be an array');
  return value.map((entry, index) => {
    const at = `tasks[${index}]`;
    if (!isRecord(entry)) throw invalid(`${at} must be an object`);
    if (typeof entry.id !== 'string' || entry.id.trim().length === 0) throw invalid(`${at}.id must be a non-empty string`);
    if (typeof entry.title !== 'string' || entry.title.trim().length < 1 || entry.title.trim().length > 200) {
      throw invalid(`${at}.title must be a string of 1..200 trimmed characters`);
    }
    if (entry.requirement !== undefined && typeof entry.requirement !== 'string') throw invalid(`${at}.requirement must be a string`);
    if (typeof entry.status !== 'string' || !TASK_STATUSES.has(entry.status)) throw invalid(`${at}.status is invalid`);
    if (typeof entry.createdAt !== 'string' || typeof entry.updatedAt !== 'string') throw invalid(`${at} needs string createdAt and updatedAt`);
    if (entry.lastReason !== undefined && typeof entry.lastReason !== 'string') throw invalid(`${at}.lastReason must be a string`);
    if (!Array.isArray(entry.evidence)) throw invalid(`${at}.evidence must be an array`);
    const evidence = entry.evidence.map((item, itemIndex) => {
      const itemAt = `${at}.evidence[${itemIndex}]`;
      if (!isRecord(item)) throw invalid(`${itemAt} must be an object`);
      if (typeof item.id !== 'string' || item.id.trim().length === 0) throw invalid(`${itemAt}.id must be a non-empty string`);
      if (typeof item.kind !== 'string' || !EVIDENCE_KINDS.has(item.kind)) throw invalid(`${itemAt}.kind is invalid`);
      if (typeof item.ref !== 'string' || item.ref.trim().length === 0) throw invalid(`${itemAt}.ref must be a non-empty string`);
      if (item.summary !== undefined && typeof item.summary !== 'string') throw invalid(`${itemAt}.summary must be a string`);
      if (typeof item.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(item.sha256)) throw invalid(`${itemAt}.sha256 must be a 64-character hex digest`);
      if (item.outputSha256 !== undefined && (typeof item.outputSha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(item.outputSha256))) throw invalid(`${itemAt}.outputSha256 must be a 64-character hex digest`);
      if (typeof item.recordedAt !== 'string' || item.recordedAt.length === 0) throw invalid(`${itemAt}.recordedAt must be a non-empty string`);
      return {
        id: item.id,
        kind: item.kind as Task['evidence'][number]['kind'],
        ref: item.ref,
        ...(item.summary !== undefined ? { summary: item.summary } : {}),
        sha256: item.sha256,
        ...(item.outputSha256 !== undefined ? { outputSha256: item.outputSha256 } : {}),
        recordedAt: item.recordedAt,
      };
    });
    return {
      id: entry.id,
      title: entry.title,
      ...(entry.requirement !== undefined ? { requirement: entry.requirement } : {}),
      status: entry.status as Task['status'],
      evidence,
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
      ...(entry.lastReason !== undefined ? { lastReason: entry.lastReason } : {}),
    };
  });
}

const REVIEW_LENSES = new Set(['risk', 'readability', 'reliability', 'resilience']);
const REVIEW_LENS_ORDER = ['risk', 'readability', 'reliability', 'resilience'] as const;
const RISK_TIERS = new Set(['passive', 'medium', 'high']);
const FINDING_SEVERITIES = new Set(['blocker', 'warning', 'suggestion']);
const REVIEW_STATUSES = new Set(['capturing', 'verdict_ready', 'correcting', 'acknowledged', 'abandoned', 'invalidated']);
const REVIEW_VERDICTS = new Set(['approved', 'changes_requested']);
const REVIEW_EVIDENCE_KINDS = new Set(['started', 'finding_captured', 'finding_refuted', 'sealed', 'correction_started', 'finding_addressed', 'correction_validated', 'acknowledged', 'abandoned', 'invalidated']);

function expectedLensesForTier(tier: string): string[] {
  if (tier === 'passive') return [];
  if (tier === 'medium') return ['reliability'];
  return [...REVIEW_LENS_ORDER];
}

/**
 * The floor_two correction budget (ADR 0024), duplicated from risk.ts
 * `correctionBudgetFor` exactly like the other review rules here: half the
 * original changed lines rounded up, capped at 200, never below two for a
 * positive candidate. Tests pin both copies so they cannot drift apart.
 */
const CORRECTION_BUDGET_POLICY = 'floor_two';

/**
 * The frozen policy binding shape (ADR 0028), duplicated from review.ts
 * exactly like the other review rules here: a lowercase 64-hex policy hash
 * and frozen content of at most 65536 characters. Content without its hash
 * is invalid; a hash alone is the readable historical shape.
 */
const POLICY_HASH_RE = /^[0-9a-f]{64}$/;
const FROZEN_POLICY_CONTENT_MAX_CHARS = 65_536;

function expectedCorrectionBudget(originalChangedLines: number): number {
  const legacy = Math.min(200, Math.ceil(originalChangedLines / 2));
  return originalChangedLines > 0 && legacy < 2 ? 2 : legacy;
}

/**
 * The narrow agent-escalation rule, duplicated from risk.ts
 * `validateAgentEscalation` exactly like the other review rules here: an
 * integer item from 1 to 6 and a trimmed non-empty reason of at most 500
 * UTF-8 bytes. Returns the trimmed frozen copy.
 */
function parseAgentEscalation(value: unknown, at: string): NonNullable<Review['agentEscalation']> {
  if (!isRecord(value)) throw invalid(`${at} must be an object`);
  const reason = typeof value.reason === 'string' ? value.reason.trim() : '';
  if (
    typeof value.item !== 'number' ||
    !Number.isInteger(value.item) ||
    value.item < 1 ||
    value.item > 6 ||
    reason.length === 0 ||
    new TextEncoder().encode(reason).length > 500
  ) {
    throw invalid(`${at} requires an item from 1 to 6 and a non-empty bounded reason`);
  }
  return { item: value.item, reason };
}

const RECOVERY_DISPOSITIONS = new Set(['scope_changed', 'invalidated', 'escalated']);

/**
 * The narrow recovery-provenance rule (ADR 0027), duplicated from review.ts
 * `validateRecoveryProvenance` exactly like the other review rules here:
 * predecessor differs from the successor's own id, revision is a non-negative
 * integer, reason is trimmed non-blank within 500 UTF-8 bytes, actor within
 * 200 characters, escalated requires maintainer authorization (present only
 * there), evidence refs are escalated-only 64-hex digests, attempts are 0..1,
 * lines are 0..correctionBudget, zero attempts spend zero lines, and only
 * scope_changed may preserve a consumed attempt. Returns the trimmed copy.
 */
function parseRecovery(
  value: unknown,
  at: string,
  ownLineageId: string,
  correctionBudget: number | undefined,
): RecoveryProvenance {
  if (!isRecord(value)) throw invalid(`${at} must be an object`);
  if (correctionBudget === undefined) throw invalid(`${at} requires correctionBudget`);
  if (
    typeof value.predecessorLineageId !== 'string' ||
    value.predecessorLineageId.trim().length === 0 ||
    value.predecessorLineageId === ownLineageId
  ) {
    throw invalid(`${at}.predecessorLineageId must be non-blank and differ from the successor lineage`);
  }
  if (
    typeof value.predecessorRevision !== 'number' ||
    !Number.isInteger(value.predecessorRevision) ||
    value.predecessorRevision < 0
  ) {
    throw invalid(`${at}.predecessorRevision must be a non-negative integer`);
  }
  if (typeof value.disposition !== 'string' || !RECOVERY_DISPOSITIONS.has(value.disposition)) {
    throw invalid(`${at}.disposition is invalid`);
  }
  const disposition = value.disposition as RecoveryProvenance['disposition'];
  const reason = typeof value.reason === 'string' ? value.reason.trim() : '';
  if (reason.length === 0 || new TextEncoder().encode(reason).length > 500) {
    throw invalid(`${at}.reason must be non-blank and at most 500 UTF-8 bytes`);
  }
  const actor = typeof value.actor === 'string' ? value.actor.trim() : '';
  if (actor.length === 0 || actor.length > 200) {
    throw invalid(`${at}.actor must be non-blank and at most 200 characters`);
  }
  let maintainerAuthorization: string | undefined;
  if (value.maintainerAuthorization !== undefined) {
    const trimmed = typeof value.maintainerAuthorization === 'string' ? value.maintainerAuthorization.trim() : '';
    if (
      disposition !== 'escalated' ||
      trimmed.length === 0 ||
      new TextEncoder().encode(trimmed).length > 500
    ) {
      throw invalid(`${at}.maintainerAuthorization is only valid on an escalated recovery and must be non-blank and at most 500 UTF-8 bytes`);
    }
    maintainerAuthorization = trimmed;
  }
  if (disposition === 'escalated' && maintainerAuthorization === undefined) {
    throw invalid(`${at}.maintainerAuthorization is required for an escalated recovery`);
  }
  let evidenceRefs: string[] | undefined;
  if (value.evidenceRefs !== undefined) {
    if (
      disposition !== 'escalated' ||
      !Array.isArray(value.evidenceRefs) ||
      value.evidenceRefs.length === 0 ||
      value.evidenceRefs.some((ref) => typeof ref !== 'string' || !/^[0-9a-f]{64}$/i.test(ref))
    ) {
      throw invalid(`${at}.evidenceRefs are only valid on an escalated recovery and must be non-empty 64-character hex digests`);
    }
    evidenceRefs = [...(value.evidenceRefs as string[])];
  }
  if (
    typeof value.consumedCorrectionAttempts !== 'number' ||
    !Number.isInteger(value.consumedCorrectionAttempts) ||
    value.consumedCorrectionAttempts < 0 ||
    value.consumedCorrectionAttempts > 1
  ) {
    throw invalid(`${at}.consumedCorrectionAttempts must be an integer from 0 to 1`);
  }
  if (
    typeof value.consumedCorrectionLines !== 'number' ||
    !Number.isInteger(value.consumedCorrectionLines) ||
    value.consumedCorrectionLines < 0 ||
    value.consumedCorrectionLines > correctionBudget
  ) {
    throw invalid(`${at}.consumedCorrectionLines must be a non-negative integer within the successor correction budget`);
  }
  if (value.consumedCorrectionAttempts === 0 && value.consumedCorrectionLines !== 0) {
    throw invalid(`${at}.consumedCorrectionLines must be 0 when no correction attempt was consumed`);
  }
  if (value.consumedCorrectionAttempts > 0 && disposition !== 'scope_changed') {
    throw invalid(`${at}.consumedCorrectionAttempts may only be preserved by a scope_changed recovery`);
  }
  return {
    predecessorLineageId: value.predecessorLineageId,
    predecessorRevision: value.predecessorRevision,
    disposition,
    reason,
    actor,
    ...(maintainerAuthorization !== undefined ? { maintainerAuthorization } : {}),
    consumedCorrectionAttempts: value.consumedCorrectionAttempts,
    consumedCorrectionLines: value.consumedCorrectionLines,
    ...(evidenceRefs !== undefined ? { evidenceRefs } : {}),
  };
}

function parseRisk(value: unknown, at: string): Review['risk'] {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw invalid(`${at}.risk must be an object`);
  if (typeof value.tier !== 'string' || !RISK_TIERS.has(value.tier)) throw invalid(`${at}.risk.tier is invalid`);
  if (!Array.isArray(value.reasons) || value.reasons.some((reason) => typeof reason !== 'string' || reason.trim().length === 0)) {
    throw invalid(`${at}.risk.reasons must be an array of non-empty strings`);
  }
  const reasons = value.reasons as string[];
  const canonicalReasons = [...new Set(reasons)].sort();
  if (reasons.length !== canonicalReasons.length || reasons.some((reason, index) => reason !== canonicalReasons[index])) {
    throw invalid(`${at}.risk.reasons must be sorted and unique`);
  }
  if (
    !Array.isArray(value.requiredLenses) ||
    value.requiredLenses.some((lens) => typeof lens !== 'string' || !REVIEW_LENSES.has(lens))
  ) {
    throw invalid(`${at}.risk.requiredLenses must be an array of valid lenses`);
  }
  const expected = expectedLensesForTier(value.tier);
  const requiredLenses = value.requiredLenses as string[];
  // A medium review frozen before the default focus changed carries the
  // historical ['risk'] plan: it stays valid and is preserved verbatim.
  const legacyMedium = value.tier === 'medium' && requiredLenses.length === 1 && requiredLenses[0] === 'risk';
  if (
    !legacyMedium &&
    (requiredLenses.length !== expected.length || requiredLenses.some((lens, index) => lens !== expected[index]))
  ) {
    throw invalid(`${at}.risk.requiredLenses does not match the tier`);
  }
  return {
    tier: value.tier as NonNullable<Review['risk']>['tier'],
    reasons: [...reasons],
    requiredLenses: [...requiredLenses] as NonNullable<Review['risk']>['requiredLenses'],
  };
}

/**
 * Validate persisted review entries. The narrow checks are duplicated here
 * exactly like parseTasks — including finding-field rules (message length,
 * path and line) and the sha256 digest check, not field presence alone —
 * because the tests import this module as .ts, where a runtime sibling
 * import of `./review.js` cannot resolve; review.ts exports the same narrow
 * rules as validateReviewShape for compiled callers, and tests pin both
 * sides so they cannot drift apart silently. A state file written before
 * reviews existed has no `reviews` key at all and loads as an empty list
 * (additive, no version bump), exactly like `tasks`.
 */
function parseReviewEntry(entry: unknown, index: number): Review {
  const at = `reviews[${index}]`;
    if (!isRecord(entry)) throw invalid(`${at} must be an object`);
    if (typeof entry.id !== 'string' || entry.id.trim().length === 0) throw invalid(`${at}.id must be a non-empty string`);
    if (entry.taskId !== undefined && (typeof entry.taskId !== 'string' || entry.taskId.trim().length === 0)) {
      throw invalid(`${at}.taskId must be a non-empty string`);
    }
    if (entry.lineageId !== undefined && (typeof entry.lineageId !== 'string' || entry.lineageId.trim().length === 0)) {
      throw invalid(`${at}.lineageId must be a non-empty string`);
    }
    if (entry.supersedes !== undefined && (typeof entry.supersedes !== 'string' || entry.supersedes.trim().length === 0)) {
      throw invalid(`${at}.supersedes must be a non-empty string`);
    }
    if (typeof entry.baseRef !== 'string' || (entry.baseRef.trim().length === 0 && entry.baseRef !== '')) throw invalid(`${at}.baseRef must be a string`);
    if (typeof entry.diffSha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(entry.diffSha256)) {
      throw invalid(`${at}.diffSha256 must be a 64-character hex digest`);
    }
    if (!Array.isArray(entry.filesChanged) || entry.filesChanged.some((file) => typeof file !== 'string')) {
      throw invalid(`${at}.filesChanged must be an array of strings`);
    }
    const frozenRaw = entry.frozenFiles ?? [];
    if (!Array.isArray(frozenRaw)) throw invalid(`${at}.frozenFiles must be an array`);
    const frozenSeen = new Set<string>();
    const frozenFiles = frozenRaw.map((file, fileIndex) => {
      const fileAt = `${at}.frozenFiles[${fileIndex}]`;
      if (!isRecord(file)) throw invalid(`${fileAt} must be an object`);
      if (typeof file.path !== 'string' || file.path.startsWith('/') || file.path.split('/').includes('..')) {
        throw invalid(`${fileAt}.path must be a relative path with no leading / and no .. segments`);
      }
      if (frozenSeen.has(file.path)) throw invalid(`duplicate frozen file path: ${file.path}`);
      frozenSeen.add(file.path);
      if (typeof file.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(file.sha256)) {
        throw invalid(`${fileAt}.sha256 must be a 64-character hex digest`);
      }
      if (typeof file.size !== 'number' || !Number.isInteger(file.size) || file.size < 0) {
        throw invalid(`${fileAt}.size must be a non-negative integer`);
      }
      if (typeof file.lineCount !== 'number' || !Number.isInteger(file.lineCount) || file.lineCount < 0) {
        throw invalid(`${fileAt}.lineCount must be a non-negative integer`);
      }
      if (file.deleted !== undefined && typeof file.deleted !== 'boolean') {
        throw invalid(`${fileAt}.deleted must be a boolean`);
      }
      if (file.binary !== undefined && typeof file.binary !== 'boolean') {
        throw invalid(`${fileAt}.binary must be a boolean`);
      }
      return {
        path: file.path,
        sha256: file.sha256,
        size: file.size,
        lineCount: file.lineCount,
        ...(file.deleted ? { deleted: true as const } : {}),
        ...(file.binary ? { binary: true as const } : {}),
      };
    });
    if (typeof entry.status !== 'string' || !REVIEW_STATUSES.has(entry.status)) throw invalid(`${at}.status is invalid`);
    if (entry.verdict !== undefined && (typeof entry.verdict !== 'string' || !REVIEW_VERDICTS.has(entry.verdict))) {
      throw invalid(`${at}.verdict is invalid`);
    }
    if (typeof entry.createdAt !== 'string' || entry.createdAt.length === 0) throw invalid(`${at}.createdAt must be a non-empty string`);
    if (typeof entry.updatedAt !== 'string' || entry.updatedAt.length === 0) throw invalid(`${at}.updatedAt must be a non-empty string`);
    if (entry.acknowledgedAt !== undefined && typeof entry.acknowledgedAt !== 'string') throw invalid(`${at}.acknowledgedAt must be a string`);
    if (entry.ackBy !== undefined && (typeof entry.ackBy !== 'string' || entry.ackBy.length > 200)) {
      throw invalid(`${at}.ackBy must be a string of at most 200 characters`);
    }
    if (entry.abandonedAt !== undefined && typeof entry.abandonedAt !== 'string') throw invalid(`${at}.abandonedAt must be a string`);
    if (entry.abandonedBy !== undefined && (typeof entry.abandonedBy !== 'string' || entry.abandonedBy.length > 200)) {
      throw invalid(`${at}.abandonedBy must be a string of at most 200 characters`);
    }
    if (
      entry.abandonReason !== undefined &&
      (typeof entry.abandonReason !== 'string' || entry.abandonReason.trim().length < 1 || entry.abandonReason.trim().length > 2000)
    ) {
      throw invalid(`${at}.abandonReason must be a string of 1..2000 trimmed characters`);
    }
    if (entry.invalidatedAt !== undefined && typeof entry.invalidatedAt !== 'string') throw invalid(`${at}.invalidatedAt must be a string`);
    if (entry.invalidatedBy !== undefined && (typeof entry.invalidatedBy !== 'string' || entry.invalidatedBy.length > 200)) {
      throw invalid(`${at}.invalidatedBy must be a string of at most 200 characters`);
    }
    if (
      entry.invalidateReason !== undefined &&
      (typeof entry.invalidateReason !== 'string' || entry.invalidateReason.trim().length < 1 || entry.invalidateReason.trim().length > 2000)
    ) {
      throw invalid(`${at}.invalidateReason must be a string of 1..2000 trimmed characters`);
    }
    if ((entry.status === 'verdict_ready' || entry.status === 'acknowledged') && entry.verdict === undefined) {
      throw invalid(`${at}.verdict is required once a review is sealed`);
    }
    if (entry.status === 'correcting' && entry.verdict !== 'changes_requested') {
      throw invalid(`${at}: correcting review must carry the changes_requested verdict`);
    }
    if (entry.status === 'acknowledged' && typeof entry.acknowledgedAt !== 'string') {
      throw invalid(`${at}.acknowledgedAt is required once a review is acknowledged`);
    }
    if (entry.status === 'abandoned' && typeof entry.abandonedAt !== 'string') {
      throw invalid(`${at}.abandonedAt is required once a review is abandoned`);
    }
    if (entry.status === 'abandoned' && (typeof entry.abandonReason !== 'string' || entry.abandonReason.trim().length === 0)) {
      throw invalid(`${at}.abandonReason is required once a review is abandoned`);
    }
    if (entry.status === 'invalidated' && typeof entry.invalidatedAt !== 'string') {
      throw invalid(`${at}.invalidatedAt is required once a review is invalidated`);
    }
    if (entry.status === 'invalidated' && (typeof entry.invalidateReason !== 'string' || entry.invalidateReason.trim().length === 0)) {
      throw invalid(`${at}.invalidateReason is required once a review is invalidated`);
    }
    // The frozen correction budget triple (ADR 0024), duplicated from
    // review.ts validateReviewShape: a present budget requires its original
    // line count, the floor_two policy, and the exact re-derived value.
    let originalChangedLines: number | undefined;
    if (entry.originalChangedLines !== undefined) {
      if (typeof entry.originalChangedLines !== 'number' || !Number.isInteger(entry.originalChangedLines) || entry.originalChangedLines < 0) {
        throw invalid(`${at}.originalChangedLines must be a non-negative integer`);
      }
      originalChangedLines = entry.originalChangedLines;
    }
    let correctionBudget: number | undefined;
    if (entry.correctionBudget !== undefined) {
      if (typeof entry.correctionBudget !== 'number' || !Number.isInteger(entry.correctionBudget) || entry.correctionBudget < 0) {
        throw invalid(`${at}.correctionBudget must be a non-negative integer`);
      }
      correctionBudget = entry.correctionBudget;
    }
    let correctionBudgetPolicy: string | undefined;
    if (entry.correctionBudgetPolicy !== undefined) {
      if (entry.correctionBudgetPolicy !== CORRECTION_BUDGET_POLICY) {
        throw invalid(`${at}.correctionBudgetPolicy must be "${CORRECTION_BUDGET_POLICY}"`);
      }
      correctionBudgetPolicy = entry.correctionBudgetPolicy as string;
    }
    if (correctionBudget !== undefined) {
      if (originalChangedLines === undefined) throw invalid(`${at}.correctionBudget requires originalChangedLines`);
      if (correctionBudgetPolicy !== CORRECTION_BUDGET_POLICY) {
        throw invalid(`${at}.correctionBudgetPolicy must be "${CORRECTION_BUDGET_POLICY}"`);
      }
      if (correctionBudget !== expectedCorrectionBudget(originalChangedLines)) {
        throw invalid(`${at}.correctionBudget must equal the ${CORRECTION_BUDGET_POLICY} correction budget for originalChangedLines`);
      }
    }
    let correctionBaseline: Record<string, string> | undefined;
    if (entry.correctionBaseline !== undefined) {
      if (!isRecord(entry.correctionBaseline)) throw invalid(`${at}.correctionBaseline must be a record of string to string`);
      for (const [path, blob] of Object.entries(entry.correctionBaseline)) {
        if (path.length === 0 || path.startsWith('/') || path.split('/').includes('..')) {
          throw invalid(`${at}.correctionBaseline keys must be relative paths with no leading / and no .. segments`);
        }
        if (typeof blob !== 'string') throw invalid(`${at}.correctionBaseline must be a record of string to string`);
      }
      correctionBaseline = { ...(entry.correctionBaseline as Record<string, string>) };
    }
    let correctionActualLines: number | undefined;
    if (entry.correctionActualLines !== undefined) {
      if (typeof entry.correctionActualLines !== 'number' || !Number.isInteger(entry.correctionActualLines) || entry.correctionActualLines < 0) {
        throw invalid(`${at}.correctionActualLines must be a non-negative integer`);
      }
      correctionActualLines = entry.correctionActualLines;
    }
    let receipt: Review['receipt'];
    if (entry.receipt !== undefined) {
      const receiptAt = `${at}.receipt`;
      if (!isRecord(entry.receipt)) throw invalid(`${receiptAt} must be an object`);
      const raw = entry.receipt;
      if (typeof raw.id !== 'string' || !/^[0-9a-f]{64}$/i.test(raw.id)) {
        throw invalid(`${receiptAt}.id must be a 64-character hex digest`);
      }
      if (typeof raw.verdict !== 'string' || !REVIEW_VERDICTS.has(raw.verdict)) throw invalid(`${receiptAt}.verdict is invalid`);
      if (typeof raw.acknowledgedAt !== 'string' || raw.acknowledgedAt.length === 0) {
        throw invalid(`${receiptAt}.acknowledgedAt must be a non-empty string`);
      }
      if (typeof raw.diffSha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(raw.diffSha256)) {
        throw invalid(`${receiptAt}.diffSha256 must be a 64-character hex digest`);
      }
      if (typeof raw.lineageId !== 'string' || raw.lineageId.trim().length === 0) {
        throw invalid(`${receiptAt}.lineageId must be a non-empty string`);
      }
      if (entry.status !== 'acknowledged') throw invalid(`${receiptAt} is only valid on an acknowledged review`);
      receipt = {
        id: raw.id,
        verdict: raw.verdict as NonNullable<Review['receipt']>['verdict'],
        acknowledgedAt: raw.acknowledgedAt,
        diffSha256: raw.diffSha256,
        lineageId: raw.lineageId,
      };
    }
    if (!Array.isArray(entry.findings)) throw invalid(`${at}.findings must be an array`);
    const findings = entry.findings.map((item, itemIndex) => {
      const itemAt = `${at}.findings[${itemIndex}]`;
      if (!isRecord(item)) throw invalid(`${itemAt} must be an object`);
      if (typeof item.lens !== 'string' || !REVIEW_LENSES.has(item.lens)) throw invalid(`${itemAt}.lens is invalid`);
      if (typeof item.severity !== 'string' || !FINDING_SEVERITIES.has(item.severity)) throw invalid(`${itemAt}.severity is invalid`);
      if (typeof item.message !== 'string' || item.message.trim().length < 1 || item.message.trim().length > 2000) {
        throw invalid(`${itemAt}.message must be a string of 1..2000 trimmed characters`);
      }
      if (
        item.path !== undefined &&
        (typeof item.path !== 'string' ||
          item.path.trim().length === 0 ||
          item.path.startsWith('/') ||
          item.path.includes('\\') ||
          item.path.split('/').includes('..'))
      ) {
        throw invalid(`${itemAt}.path must be a relative path with no leading /, no backslash and no .. segments`);
      }
      if (item.line !== undefined && (typeof item.line !== 'number' || !Number.isInteger(item.line) || item.line < 1)) {
        throw invalid(`${itemAt}.line must be an integer >= 1`);
      }
      if (item.attestedBy !== undefined && (typeof item.attestedBy !== 'string' || item.attestedBy.trim().length === 0 || item.attestedBy.trim().length > 200)) {
        throw invalid(`${itemAt}.attestedBy must be at most 200 characters`);
      }
      if (item.artifactDigest !== undefined && (typeof item.artifactDigest !== 'string' || !/^[0-9a-f]{64}$/.test(item.artifactDigest))) {
        throw invalid(`${itemAt}.artifactDigest must be a 64-character hex digest`);
      }
      if (item.refutationDigest !== undefined && (typeof item.refutationDigest !== 'string' || !/^[0-9a-f]{64}$/.test(item.refutationDigest))) {
        throw invalid(`${itemAt}.refutationDigest must be a 64-character hex digest`);
      }
      if ((item.addressedBy === undefined) !== (item.addressedAt === undefined)) {
        throw invalid(`${itemAt}.addressedBy and addressedAt must appear together`);
      }
      if (item.addressedBy !== undefined && (typeof item.addressedBy !== 'string' || item.addressedBy.trim().length === 0 || item.addressedBy.trim().length > 200)) {
        throw invalid(`${itemAt}.addressedBy must be at most 200 characters`);
      }
      if (item.addressedAt !== undefined && (typeof item.addressedAt !== 'string' || item.addressedAt.length === 0)) {
        throw invalid(`${itemAt}.addressedAt must be a non-empty string`);
      }
      if (
        (item.refutedBy === undefined) !== (item.refutedAt === undefined) ||
        (item.refutedBy === undefined) !== (item.refutedReason === undefined)
      ) {
        throw invalid(`${itemAt}.refutedAt, refutedBy and refutedReason must appear together`);
      }
      if (item.refutedBy !== undefined && (typeof item.refutedBy !== 'string' || item.refutedBy.trim().length === 0 || item.refutedBy.trim().length > 200)) {
        throw invalid(`${itemAt}.refutedBy must be at most 200 characters`);
      }
      if (item.refutedReason !== undefined && (typeof item.refutedReason !== 'string' || item.refutedReason.trim().length === 0 || item.refutedReason.trim().length > 2000)) {
        throw invalid(`${itemAt}.refutedReason must be a string of 1..2000 trimmed characters`);
      }
      if (item.refutedAt !== undefined && (typeof item.refutedAt !== 'string' || item.refutedAt.length === 0)) {
        throw invalid(`${itemAt}.refutedAt must be a non-empty string`);
      }
      if (
        item.refutedPath !== undefined &&
        (typeof item.refutedPath !== 'string' ||
          item.refutedPath.trim().length === 0 ||
          item.refutedPath.startsWith('/') ||
          item.refutedPath.includes('\\') ||
          item.refutedPath.split('/').includes('..'))
      ) {
        throw invalid(`${itemAt}.refutedPath must be a relative path with no leading /, no backslash and no .. segments`);
      }
      if (item.refutedLine !== undefined) {
        if (item.refutedPath === undefined) throw invalid(`${itemAt}.refutedLine requires refutedPath`);
        if (typeof item.refutedLine !== 'number' || !Number.isInteger(item.refutedLine) || item.refutedLine < 1) {
          throw invalid(`${itemAt}.refutedLine must be an integer >= 1`);
        }
      }
      if (typeof item.recordedAt !== 'string' || item.recordedAt.length === 0) throw invalid(`${itemAt}.recordedAt must be a non-empty string`);
      return {
        lens: item.lens as Review['findings'][number]['lens'],
        severity: item.severity as Review['findings'][number]['severity'],
        ...(item.path !== undefined ? { path: item.path as string } : {}),
        ...(item.line !== undefined ? { line: item.line as number } : {}),
        ...(item.attestedBy !== undefined ? { attestedBy: item.attestedBy as string } : {}),
        ...(item.artifactDigest !== undefined ? { artifactDigest: item.artifactDigest as string } : {}),
        ...(item.addressedAt !== undefined ? { addressedAt: item.addressedAt as string } : {}),
        ...(item.addressedBy !== undefined ? { addressedBy: item.addressedBy as string } : {}),
        ...(item.refutedAt !== undefined ? { refutedAt: item.refutedAt as string } : {}),
        ...(item.refutedBy !== undefined ? { refutedBy: item.refutedBy as string } : {}),
        ...(item.refutedReason !== undefined ? { refutedReason: item.refutedReason as string } : {}),
        ...(item.refutedPath !== undefined ? { refutedPath: item.refutedPath as string } : {}),
        ...(item.refutedLine !== undefined ? { refutedLine: item.refutedLine as number } : {}),
        ...(item.refutationDigest !== undefined ? { refutationDigest: item.refutationDigest as string } : {}),
        message: item.message,
        recordedAt: item.recordedAt,
      };
    });
    const evidenceRaw = entry.evidence ?? [];
    if (!Array.isArray(evidenceRaw)) throw invalid(`${at}.evidence must be an array`);
    const evidence = evidenceRaw.map((item, itemIndex) => {
      const itemAt = `${at}.evidence[${itemIndex}]`;
      if (!isRecord(item)) throw invalid(`${itemAt} must be an object`);
      if (typeof item.seq !== 'number' || !Number.isInteger(item.seq) || item.seq !== itemIndex) {
        throw invalid(`${itemAt}.seq must equal its index`);
      }
      if (typeof item.kind !== 'string' || !REVIEW_EVIDENCE_KINDS.has(item.kind)) throw invalid(`${itemAt}.kind is invalid`);
      if (typeof item.at !== 'string' || item.at.length === 0) throw invalid(`${itemAt}.at must be a non-empty string`);
      if (typeof item.prevHash !== 'string' || !/^[0-9a-f]{64}$/i.test(item.prevHash)) {
        throw invalid(`${itemAt}.prevHash must be a 64-character hex digest`);
      }
      if (typeof item.hash !== 'string' || !/^[0-9a-f]{64}$/i.test(item.hash)) {
        throw invalid(`${itemAt}.hash must be a 64-character hex digest`);
      }
      if (
        item.findingIndex !== undefined &&
        (typeof item.findingIndex !== 'number' || !Number.isInteger(item.findingIndex) || item.findingIndex < 0)
      ) {
        throw invalid(`${itemAt}.findingIndex must be a non-negative integer`);
      }
      if (item.lens !== undefined && (typeof item.lens !== 'string' || !REVIEW_LENSES.has(item.lens))) {
        throw invalid(`${itemAt}.lens is invalid`);
      }
      if (item.severity !== undefined && (typeof item.severity !== 'string' || !FINDING_SEVERITIES.has(item.severity))) {
        throw invalid(`${itemAt}.severity is invalid`);
      }
      if (
        item.path !== undefined &&
        (typeof item.path !== 'string' ||
          item.path.trim().length === 0 ||
          item.path.startsWith('/') ||
          item.path.includes('\\') ||
          item.path.split('/').includes('..'))
      ) {
        throw invalid(`${itemAt}.path must be a relative path with no leading /, no backslash and no .. segments`);
      }
      if (item.line !== undefined && (typeof item.line !== 'number' || !Number.isInteger(item.line) || item.line < 1)) {
        throw invalid(`${itemAt}.line must be an integer >= 1`);
      }
      if (
        item.message !== undefined &&
        (typeof item.message !== 'string' || item.message.trim().length < 1 || item.message.trim().length > 2000)
      ) {
        throw invalid(`${itemAt}.message must be a string of 1..2000 trimmed characters`);
      }
      if (item.verdict !== undefined && (typeof item.verdict !== 'string' || !REVIEW_VERDICTS.has(item.verdict))) {
        throw invalid(`${itemAt}.verdict is invalid`);
      }
      if (
        item.findingsCount !== undefined &&
        (typeof item.findingsCount !== 'number' || !Number.isInteger(item.findingsCount) || item.findingsCount < 0)
      ) {
        throw invalid(`${itemAt}.findingsCount must be a non-negative integer`);
      }
      if (item.diffSha256 !== undefined && (typeof item.diffSha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(item.diffSha256))) {
        throw invalid(`${itemAt}.diffSha256 must be a 64-character hex digest`);
      }
      if (
        item.attestedBy !== undefined &&
        (typeof item.attestedBy !== 'string' || item.attestedBy.trim().length > 200)
      ) {
        throw invalid(`${itemAt}.attestedBy must be at most 200 characters`);
      }
      if (
        item.ackBy !== undefined &&
        (typeof item.ackBy !== 'string' || item.ackBy.trim().length > 200)
      ) {
        throw invalid(`${itemAt}.ackBy must be at most 200 characters`);
      }
      if (
        item.abandonBy !== undefined &&
        (typeof item.abandonBy !== 'string' || item.abandonBy.trim().length > 200)
      ) {
        throw invalid(`${itemAt}.abandonBy must be at most 200 characters`);
      }
      if (
        item.abandonReason !== undefined &&
        (typeof item.abandonReason !== 'string' || item.abandonReason.trim().length < 1 || item.abandonReason.trim().length > 2000)
      ) {
        throw invalid(`${itemAt}.abandonReason must be a string of 1..2000 trimmed characters`);
      }
      if (
        item.invalidateBy !== undefined &&
        (typeof item.invalidateBy !== 'string' || item.invalidateBy.trim().length > 200)
      ) {
        throw invalid(`${itemAt}.invalidateBy must be at most 200 characters`);
      }
      if (
        item.invalidateReason !== undefined &&
        (typeof item.invalidateReason !== 'string' || item.invalidateReason.trim().length < 1 || item.invalidateReason.trim().length > 2000)
      ) {
        throw invalid(`${itemAt}.invalidateReason must be a string of 1..2000 trimmed characters`);
      }
      if (
        item.addressedCount !== undefined &&
        (typeof item.addressedCount !== 'number' || !Number.isInteger(item.addressedCount) || item.addressedCount < 0)
      ) {
        throw invalid(`${itemAt}.addressedCount must be a non-negative integer`);
      }
      if (item.riskTier !== undefined && (typeof item.riskTier !== 'string' || !RISK_TIERS.has(item.riskTier))) {
        throw invalid(`${itemAt}.riskTier is invalid`);
      }
      if (item.selectedLenses !== undefined) {
        if (
          !Array.isArray(item.selectedLenses) ||
          item.selectedLenses.some((lens) => typeof lens !== 'string' || !REVIEW_LENSES.has(lens))
        ) {
          throw invalid(`${itemAt}.selectedLenses must be an array of valid lenses`);
        }
        const canonical = REVIEW_LENS_ORDER.filter((lens) => (item.selectedLenses as string[]).includes(lens));
        if (
          canonical.length !== item.selectedLenses.length ||
          canonical.some((lens, lensIndex) => lens !== (item.selectedLenses as string[])[lensIndex])
        ) {
          throw invalid(`${itemAt}.selectedLenses must be in canonical order with no repeats`);
        }
      }
      if (
        item.lensSelectionReason !== undefined &&
        (typeof item.lensSelectionReason !== 'string' ||
          item.lensSelectionReason.trim().length < 1 ||
          item.lensSelectionReason.trim().length > 500)
      ) {
        throw invalid(`${itemAt}.lensSelectionReason must be a string of 1..500 trimmed characters`);
      }
      if (
        item.originalChangedLines !== undefined &&
        (typeof item.originalChangedLines !== 'number' || !Number.isInteger(item.originalChangedLines) || item.originalChangedLines < 0)
      ) {
        throw invalid(`${itemAt}.originalChangedLines must be a non-negative integer`);
      }
      if (
        item.correctionBudget !== undefined &&
        (typeof item.correctionBudget !== 'number' || !Number.isInteger(item.correctionBudget) || item.correctionBudget < 0)
      ) {
        throw invalid(`${itemAt}.correctionBudget must be a non-negative integer`);
      }
      if (item.correctionBudgetPolicy !== undefined && item.correctionBudgetPolicy !== CORRECTION_BUDGET_POLICY) {
        throw invalid(`${itemAt}.correctionBudgetPolicy must be "${CORRECTION_BUDGET_POLICY}"`);
      }
      const agentEscalation = item.agentEscalation !== undefined ? parseAgentEscalation(item.agentEscalation, `${itemAt}.agentEscalation`) : undefined;
      let eventRecovery: RecoveryProvenance | undefined;
      if (item.recovery !== undefined) {
        if (item.kind !== 'started') throw invalid(`${itemAt}.recovery is only valid on the started event`);
        eventRecovery = parseRecovery(item.recovery, `${itemAt}.recovery`, entry.id as string, correctionBudget);
      }
      if (
        item.policyHash !== undefined &&
        (typeof item.policyHash !== 'string' || !POLICY_HASH_RE.test(item.policyHash))
      ) {
        throw invalid(`${itemAt}.policyHash must be a 64-character lowercase hex digest`);
      }
      if (
        item.frozenPolicyContent !== undefined &&
        (typeof item.frozenPolicyContent !== 'string' || item.frozenPolicyContent.length > FROZEN_POLICY_CONTENT_MAX_CHARS)
      ) {
        throw invalid(`${itemAt}.frozenPolicyContent must be a string of at most ${FROZEN_POLICY_CONTENT_MAX_CHARS} characters`);
      }
      if (item.frozenPolicyContent !== undefined && item.policyHash === undefined) {
        throw invalid(`${itemAt}.frozenPolicyContent requires policyHash`);
      }
      if (
        (item.policyHash !== undefined || item.frozenPolicyContent !== undefined) &&
        item.kind !== 'started'
      ) {
        throw invalid(`${itemAt}.policyHash and frozenPolicyContent are only valid on the started event`);
      }
      if (
        item.generation !== undefined &&
        (typeof item.generation !== 'number' || !Number.isInteger(item.generation) || item.generation < 1)
      ) {
        throw invalid(`${itemAt}.generation must be a positive integer`);
      }
      if (item.generation !== undefined && item.kind !== 'started') {
        throw invalid(`${itemAt}.generation is only valid on the started event`);
      }
      if (item.artifactDigest !== undefined && (typeof item.artifactDigest !== 'string' || !/^[0-9a-f]{64}$/.test(item.artifactDigest))) {
        throw invalid(`${itemAt}.artifactDigest must be a 64-character hex digest`);
      }
      if (item.refutationDigest !== undefined && (typeof item.refutationDigest !== 'string' || !/^[0-9a-f]{64}$/.test(item.refutationDigest))) {
        throw invalid(`${itemAt}.refutationDigest must be a 64-character hex digest`);
      }
      return {
        seq: item.seq,
        kind: item.kind as Review['evidence'][number]['kind'],
        at: item.at,
        prevHash: item.prevHash,
        ...(item.findingIndex !== undefined ? { findingIndex: item.findingIndex as number } : {}),
        ...(item.lens !== undefined ? { lens: item.lens as Review['evidence'][number]['lens'] } : {}),
        ...(item.severity !== undefined ? { severity: item.severity as Review['evidence'][number]['severity'] } : {}),
        ...(item.path !== undefined ? { path: item.path as string } : {}),
        ...(item.line !== undefined ? { line: item.line as number } : {}),
        ...(item.attestedBy !== undefined ? { attestedBy: item.attestedBy as string } : {}),
        ...(item.message !== undefined ? { message: (item.message as string).trim() } : {}),
        ...(item.verdict !== undefined ? { verdict: item.verdict as Review['evidence'][number]['verdict'] } : {}),
        ...(item.findingsCount !== undefined ? { findingsCount: item.findingsCount as number } : {}),
        ...(item.diffSha256 !== undefined ? { diffSha256: item.diffSha256 as string } : {}),
        ...(item.ackBy !== undefined ? { ackBy: item.ackBy as string } : {}),
        ...(item.abandonBy !== undefined ? { abandonBy: item.abandonBy as string } : {}),
        ...(item.abandonReason !== undefined ? { abandonReason: (item.abandonReason as string).trim() } : {}),
        ...(item.invalidateBy !== undefined ? { invalidateBy: item.invalidateBy as string } : {}),
        ...(item.invalidateReason !== undefined ? { invalidateReason: (item.invalidateReason as string).trim() } : {}),
        ...(item.addressedCount !== undefined ? { addressedCount: item.addressedCount as number } : {}),
        ...(item.riskTier !== undefined ? { riskTier: item.riskTier as NonNullable<Review['evidence'][number]['riskTier']> } : {}),
        ...(item.selectedLenses !== undefined
          ? { selectedLenses: [...(item.selectedLenses as NonNullable<Review['selectedLenses']>)] }
          : {}),
        ...(item.lensSelectionReason !== undefined
          ? { lensSelectionReason: (item.lensSelectionReason as string).trim() }
          : {}),
        ...(agentEscalation !== undefined ? { agentEscalation } : {}),
        ...(item.originalChangedLines !== undefined ? { originalChangedLines: item.originalChangedLines as number } : {}),
        ...(item.correctionBudget !== undefined ? { correctionBudget: item.correctionBudget as number } : {}),
        ...(item.correctionBudgetPolicy !== undefined ? { correctionBudgetPolicy: item.correctionBudgetPolicy as string } : {}),
        ...(item.artifactDigest !== undefined ? { artifactDigest: item.artifactDigest as string } : {}),
        ...(item.refutationDigest !== undefined ? { refutationDigest: item.refutationDigest as string } : {}),
        ...(eventRecovery !== undefined ? { recovery: eventRecovery } : {}),
        ...(item.policyHash !== undefined ? { policyHash: item.policyHash as string } : {}),
        ...(item.frozenPolicyContent !== undefined
          ? { frozenPolicyContent: item.frozenPolicyContent as string }
          : {}),
        ...(item.generation !== undefined ? { generation: item.generation as number } : {}),
        hash: item.hash,
      };
    });
    const risk = parseRisk(entry.risk, at);
    // Risk is minted with its started event: an empty chain beside a stored
    // tier is a hand-edited state. Legacy reviews carry neither.
    if (risk !== undefined && evidence.length === 0) throw invalid(`${at}: risk requires an evidence chain`);
    let selectedLenses: Review['selectedLenses'];
    if (entry.selectedLenses !== undefined) {
      if (
        !Array.isArray(entry.selectedLenses) ||
        entry.selectedLenses.some((lens) => typeof lens !== 'string' || !REVIEW_LENSES.has(lens))
      ) {
        throw invalid(`${at}.selectedLenses must be an array of valid lenses`);
      }
      const canonical = REVIEW_LENS_ORDER.filter((lens) => (entry.selectedLenses as string[]).includes(lens));
      if (
        canonical.length !== entry.selectedLenses.length ||
        canonical.some((lens, lensIndex) => lens !== (entry.selectedLenses as string[])[lensIndex])
      ) {
        throw invalid(`${at}.selectedLenses must be in canonical order with no repeats`);
      }
      selectedLenses = [...(entry.selectedLenses as string[])] as NonNullable<Review['selectedLenses']>;
    }
    let lensSelectionReason: string | undefined;
    if (entry.lensSelectionReason !== undefined) {
      if (selectedLenses === undefined) throw invalid(`${at}.lensSelectionReason requires selectedLenses`);
      if (
        typeof entry.lensSelectionReason !== 'string' ||
        entry.lensSelectionReason.trim().length < 1 ||
        entry.lensSelectionReason.trim().length > 500
      ) {
        throw invalid(`${at}.lensSelectionReason must be a string of 1..500 trimmed characters`);
      }
      lensSelectionReason = entry.lensSelectionReason.trim();
    }
    let agentEscalation: Review['agentEscalation'];
    if (entry.agentEscalation !== undefined) {
      agentEscalation = parseAgentEscalation(entry.agentEscalation, `${at}.agentEscalation`);
      if (risk?.tier !== 'high') throw invalid(`${at}.agentEscalation requires a high risk tier`);
      if (evidence.length === 0) throw invalid(`${at}.agentEscalation requires an evidence chain`);
    }
    if (selectedLenses !== undefined) {
      const tier = risk?.tier;
      if (tier === 'passive' && selectedLenses.length !== 0) {
        throw invalid(`${at}.selectedLenses must be empty for a passive review`);
      }
      if (tier === 'medium' && lensSelectionReason === undefined && selectedLenses.length !== 1) {
        throw invalid(`${at}.selectedLenses must name exactly one lens for a medium review without a reason`);
      }
      if (tier === 'high' && lensSelectionReason === undefined && selectedLenses.length !== 4) {
        throw invalid(`${at}.selectedLenses must name all four lenses for a high review without a reason`);
      }
      if (tier !== 'passive' && selectedLenses.length === 0) {
        throw invalid(`${at}.selectedLenses must name at least one lens`);
      }
      if (evidence.length === 0) throw invalid(`${at}: selectedLenses requires an evidence chain`);
    }
    let recovery: RecoveryProvenance | undefined;
    if (entry.recovery !== undefined) {
      recovery = parseRecovery(entry.recovery, `${at}.recovery`, entry.id as string, correctionBudget);
      const startedRecovery = evidence[0]?.recovery;
      if (
        startedRecovery === undefined ||
        JSON.stringify(cloneRecoveryValue(startedRecovery)) !== JSON.stringify(cloneRecoveryValue(recovery))
      ) {
        throw invalid(`${at}.recovery must agree with the started evidence event`);
      }
    } else if (evidence[0]?.recovery !== undefined) {
      throw invalid(`${at}.recovery must agree with the started evidence event`);
    }
    let policyHash: string | undefined;
    if (entry.policyHash !== undefined) {
      if (typeof entry.policyHash !== 'string' || !POLICY_HASH_RE.test(entry.policyHash)) {
        throw invalid(`${at}.policyHash must be a 64-character lowercase hex digest`);
      }
      policyHash = entry.policyHash;
    }
    let frozenPolicyContent: string | undefined;
    if (entry.frozenPolicyContent !== undefined) {
      if (
        typeof entry.frozenPolicyContent !== 'string' ||
        entry.frozenPolicyContent.length > FROZEN_POLICY_CONTENT_MAX_CHARS
      ) {
        throw invalid(`${at}.frozenPolicyContent must be a string of at most ${FROZEN_POLICY_CONTENT_MAX_CHARS} characters`);
      }
      frozenPolicyContent = entry.frozenPolicyContent;
    }
    if (frozenPolicyContent !== undefined && policyHash === undefined) {
      throw invalid(`${at}.frozenPolicyContent requires policyHash`);
    }
    let generation: number | undefined;
    if (entry.generation !== undefined) {
      if (typeof entry.generation !== 'number' || !Number.isInteger(entry.generation) || entry.generation < 1) {
        throw invalid(`${at}.generation must be a positive integer`);
      }
      generation = entry.generation;
    }
    return {
      id: entry.id,
      ...(entry.taskId !== undefined ? { taskId: entry.taskId as string } : {}),
      ...(entry.lineageId !== undefined ? { lineageId: entry.lineageId as string } : {}),
      ...(entry.supersedes !== undefined ? { supersedes: entry.supersedes as string } : {}),
      baseRef: entry.baseRef,
      diffSha256: entry.diffSha256,
      filesChanged: [...(entry.filesChanged as string[])],
      frozenFiles,
      findings,
      evidence,
      status: entry.status as Review['status'],
      ...(entry.verdict !== undefined ? { verdict: entry.verdict as Review['verdict'] } : {}),
      ...(risk !== undefined ? { risk } : {}),
      ...(selectedLenses !== undefined ? { selectedLenses } : {}),
      ...(lensSelectionReason !== undefined ? { lensSelectionReason } : {}),
      ...(agentEscalation !== undefined ? { agentEscalation } : {}),
      ...(originalChangedLines !== undefined ? { originalChangedLines } : {}),
      ...(correctionBudget !== undefined ? { correctionBudget } : {}),
      ...(correctionBudgetPolicy !== undefined ? { correctionBudgetPolicy } : {}),
      ...(recovery !== undefined ? { recovery } : {}),
      ...(policyHash !== undefined ? { policyHash } : {}),
      ...(frozenPolicyContent !== undefined ? { frozenPolicyContent } : {}),
      ...(generation !== undefined ? { generation } : {}),
      ...(correctionBaseline !== undefined ? { correctionBaseline } : {}),
      ...(correctionActualLines !== undefined ? { correctionActualLines } : {}),
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
      ...(entry.acknowledgedAt !== undefined ? { acknowledgedAt: entry.acknowledgedAt as string } : {}),
      ...(entry.ackBy !== undefined ? { ackBy: entry.ackBy as string } : {}),
      ...(entry.abandonedAt !== undefined ? { abandonedAt: entry.abandonedAt as string } : {}),
      ...(entry.abandonedBy !== undefined ? { abandonedBy: entry.abandonedBy as string } : {}),
      ...(entry.abandonReason !== undefined ? { abandonReason: (entry.abandonReason as string).trim() } : {}),
      ...(entry.invalidatedAt !== undefined ? { invalidatedAt: entry.invalidatedAt as string } : {}),
      ...(entry.invalidatedBy !== undefined ? { invalidatedBy: entry.invalidatedBy as string } : {}),
      ...(entry.invalidateReason !== undefined ? { invalidateReason: (entry.invalidateReason as string).trim() } : {}),
      ...(receipt !== undefined ? { receipt } : {}),
    };
}

function parseReviews(value: unknown): Review[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw invalid('reviews must be an array');
  return value.map((entry, index) => parseReviewEntry(entry, index));
}

function parseExternalServer(value: unknown, at: string): ExternalServerRecord {
  if (!isRecord(value)) throw invalid(`${at} must be an object`);
  const { command, url, registeredAt } = value;
  if (typeof registeredAt !== 'string' || registeredAt.length === 0) {
    throw invalid(`${at}.registeredAt must be a non-empty string`);
  }
  if (command !== undefined && url !== undefined) {
    throw invalid(`${at} must carry either command or url, not both`);
  }
  if (command !== undefined) {
    if (!Array.isArray(command) || command.length === 0 || command.some((token) => typeof token !== 'string' || token.length === 0)) {
      throw invalid(`${at}.command must be a non-empty array of strings`);
    }
    return { command: [...command], registeredAt };
  }
  if (url !== undefined) {
    if (typeof url !== 'string' || url.length === 0) throw invalid(`${at}.url must be a non-empty string`);
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw invalid(`${at}.url must be a valid URL`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw invalid(`${at}.url must be an http(s) URL`);
    }
    return { url, registeredAt };
  }
  throw invalid(`${at} must carry either command or url`);
}

/**
 * Validate persisted installed-file ledger entries (ADR 0038). Lowercase
 * 64-hex only, and no duplicate paths: like frozenFiles, a repeated path
 * would prove the same ownership twice. A state written before the ledger
 * existed has no `installedFiles` key and parses with the field absent.
 * The rule is duplicated here rather than imported from install-ledger.ts
 * exactly like the other narrow rules in this file: tests execute this
 * module directly as TypeScript, where a runtime sibling `.js` import
 * cannot resolve.
 */
function parseInstalledFiles(value: unknown, at: string): InstalledFileRecord[] {
  if (!Array.isArray(value)) throw invalid(`${at} must be an array`);
  const seen = new Set<string>();
  return value.map((entry, index) => {
    const atIndex = `${at}[${index}]`;
    if (!isRecord(entry)) throw invalid(`${atIndex} must be an object`);
    if (typeof entry.path !== 'string' || entry.path.length === 0) {
      throw invalid(`${atIndex}.path must be a non-empty string`);
    }
    if (seen.has(entry.path)) throw invalid(`duplicate installed file path: ${entry.path}`);
    seen.add(entry.path);
    if (typeof entry.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(entry.sha256)) {
      throw invalid(`${atIndex}.sha256 must be a 64-character lowercase hex digest`);
    }
    if (entry.kind === undefined) {
      if (entry.blockIds !== undefined) throw invalid(`${atIndex}.blockIds is only valid on a managed-block record`);
      return { path: entry.path, sha256: entry.sha256 };
    }
    if (entry.kind !== 'managed-block') throw invalid(`${atIndex}.kind must be "managed-block" when present`);
    // A managed-block record owns named blocks, not the file: the ids are the
    // ownership proof, so they must be present, non-empty, sorted and unique.
    if (
      !Array.isArray(entry.blockIds) ||
      entry.blockIds.length === 0 ||
      entry.blockIds.some((id) => typeof id !== 'string' || id.length === 0)
    ) {
      throw invalid(`${atIndex}.blockIds must be a non-empty array of block ids on a managed-block record`);
    }
    const blockIds = entry.blockIds as string[];
    const canonical = [...new Set(blockIds)].sort();
    if (blockIds.length !== canonical.length || blockIds.some((id, blockIndex) => id !== canonical[blockIndex])) {
      throw invalid(`${atIndex}.blockIds must be sorted and unique`);
    }
    return { path: entry.path, sha256: entry.sha256, kind: 'managed-block', blockIds: [...blockIds] };
  });
}

function parseRecord(value: unknown, host: string): HostSetupRecord {
  if (!isRecord(value)) throw invalid(`setups.${host} must be an object`);
  const { configPath, entrypoint, registeredAt } = value;
  if (typeof configPath !== 'string' || typeof entrypoint !== 'string' || typeof registeredAt !== 'string') {
    throw invalid(`setups.${host} needs string configPath, entrypoint and registeredAt`);
  }
  let engram: EngramSetupRecord | undefined;
  if (value.engram !== undefined) {
    const at = `setups.${host}.engram`;
    if (!isRecord(value.engram)) throw invalid(`${at} must be an object`);
    const { command, registeredAt: engramRegisteredAt } = value.engram;
    if (
      !Array.isArray(command) ||
      command.length === 0 ||
      command.some((token) => typeof token !== 'string' || token.length === 0)
    ) {
      throw invalid(`${at}.command must be a non-empty array of strings`);
    }
    if (typeof engramRegisteredAt !== 'string' || engramRegisteredAt.length === 0) {
      throw invalid(`${at}.registeredAt must be a non-empty string`);
    }
    const { pluginSetupAt, pluginSetupCommand } = value.engram;
    if (pluginSetupAt !== undefined && (typeof pluginSetupAt !== 'string' || pluginSetupAt.length === 0)) {
      throw invalid(`${at}.pluginSetupAt must be a non-empty string`);
    }
    if (
      pluginSetupCommand !== undefined &&
      (!Array.isArray(pluginSetupCommand) ||
        pluginSetupCommand.length === 0 ||
        pluginSetupCommand.some((token) => typeof token !== 'string' || token.length === 0))
    ) {
      throw invalid(`${at}.pluginSetupCommand must be a non-empty array of strings`);
    }
    engram = {
      command: [...command],
      registeredAt: engramRegisteredAt,
      ...(pluginSetupAt !== undefined ? { pluginSetupAt } : {}),
      ...(pluginSetupCommand !== undefined ? { pluginSetupCommand: [...pluginSetupCommand] } : {}),
    };
  }
  const codegraph = value.codegraph !== undefined ? parseExternalServer(value.codegraph, `setups.${host}.codegraph`) : undefined;
  const context7 = value.context7 !== undefined ? parseExternalServer(value.context7, `setups.${host}.context7`) : undefined;
  const installedFiles =
    value.installedFiles !== undefined ? parseInstalledFiles(value.installedFiles, `setups.${host}.installedFiles`) : undefined;
  let components: ComponentId[] | undefined;
  if (value.components !== undefined) {
    const at = `setups.${host}.components`;
    if (
      !Array.isArray(value.components) ||
      value.components.some((id) => typeof id !== 'string' || id.length === 0)
    ) {
      throw invalid(`${at} must be an array of non-empty component ids`);
    }
    const ids = value.components as string[];
    // Canonical form is pinned like risk.reasons: sorted and unique. The id's
    // kind is validated at write time by the selection validation; here the
    // stored shape is what persistence can honestly prove.
    const canonical = [...new Set(ids)].sort();
    if (ids.length !== canonical.length || ids.some((id, index) => id !== canonical[index])) {
      throw invalid(`${at} must be sorted and unique`);
    }
    components = [...ids] as ComponentId[];
  }
  return {
    configPath,
    entrypoint,
    registeredAt,
    ...(engram !== undefined ? { engram } : {}),
    ...(codegraph !== undefined ? { codegraph } : {}),
    ...(context7 !== undefined ? { context7 } : {}),
    ...(installedFiles !== undefined ? { installedFiles } : {}),
    ...(components !== undefined ? { components } : {}),
  };
}

/**
 * Coerce a stored reviewMode value. The narrow rule is duplicated from
 * `coerceReviewModePreference` in review-mode.ts, exactly like the review
 * parsing above: this module is executed directly as TypeScript by the
 * src-level tests, where a runtime sibling import of `./review-mode.js`
 * cannot resolve, and the tests pin both sides so they cannot drift apart.
 * A present but invalid value fails closed to `off` and never throws.
 */
function parseReviewModePreference(value: unknown): ReviewModePreference {
  return value === 'on' || value === 'off' ? value : 'off';
}

/** Validate an untrusted parsed value into a ProjectState, or throw. Never repairs silently. */
export function parseProjectState(value: unknown): ProjectState {
  if (!isRecord(value)) throw invalid('state must be an object');
  if (value.schemaVersion !== 1) throw invalid(`unsupported schemaVersion ${String(value.schemaVersion)}`);
  if (!isRecord(value.project) || typeof value.project.rootPath !== 'string' || typeof value.project.name !== 'string') {
    throw invalid('project needs string rootPath and name');
  }
  if (typeof value.createdAt !== 'string') throw invalid('createdAt must be a string');
  if (!isRecord(value.setups)) throw invalid('setups must be an object');
  const setups: { claude?: HostSetupRecord; opencode?: HostSetupRecord; pi?: HostSetupRecord } = {};
  if (value.setups.claude !== undefined) setups.claude = parseRecord(value.setups.claude, 'claude');
  if (value.setups.opencode !== undefined) setups.opencode = parseRecord(value.setups.opencode, 'opencode');
  if (value.setups.pi !== undefined) setups.pi = parseRecord(value.setups.pi, 'pi');
  return {
    schemaVersion: 1,
    project: { rootPath: value.project.rootPath, name: value.project.name },
    createdAt: value.createdAt,
    setups,
    tasks: parseTasks(value.tasks),
    reviews: parseReviews(value.reviews),
    ...(value.reviewMode !== undefined ? { reviewMode: parseReviewModePreference(value.reviewMode) } : {}),
  };
}

/** One stored review entry's fate under the state schema, never a thrown parse. */
export interface ReviewEntryDiagnosis {
  readonly index: number;
  readonly id: string | null;
  readonly valid: boolean;
  readonly reason?: string;
  /**
   * Evidence-chain integrity for a schema-valid review, when the caller could
   * compute it (doctor does, via verifyReviewEvidence). Absent when the entry
   * is invalid or the surrounding state could not be salvaged for inspection.
   */
  readonly evidenceValid?: boolean;
}

export interface ProjectStateDiagnosis {
  readonly valid: boolean;
  readonly error?: string;
  readonly reviews: readonly ReviewEntryDiagnosis[];
}

export interface SalvagedProjectState {
  readonly state: ProjectState;
  readonly dropped: readonly ReviewEntryDiagnosis[];
}

function entryId(entry: unknown): string | null {
  return isRecord(entry) && typeof entry.id === 'string' && entry.id.length > 0 ? entry.id : null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Diagnose a parsed state value without throwing: overall validity comes from
 * the strict parser, and each review entry is judged independently so one bad
 * entry is named instead of hiding every other one behind the first throw.
 */
export function diagnoseProjectState(value: unknown): ProjectStateDiagnosis {
  let valid = true;
  let error: string | undefined;
  try {
    parseProjectState(value);
  } catch (caught) {
    valid = false;
    error = errorMessage(caught);
  }
  const reviews: ReviewEntryDiagnosis[] = [];
  if (isRecord(value) && Array.isArray(value.reviews)) {
    value.reviews.forEach((entry, index) => {
      try {
        parseReviewEntry(entry, index);
        reviews.push({ index, id: entryId(entry), valid: true });
      } catch (caught) {
        reviews.push({ index, id: entryId(entry), valid: false, reason: errorMessage(caught) });
      }
    });
  }
  return { valid, ...(error !== undefined ? { error } : {}), reviews };
}

/**
 * Parse a state keeping only schema-valid review entries and collecting the
 * rest as dropped. Structural damage outside reviews still throws: this
 * quarantines reviews, it does not repair the project, setups or tasks.
 */
export function parseProjectStateSalvagingReviews(value: unknown): SalvagedProjectState {
  if (!isRecord(value) || !Array.isArray(value.reviews)) {
    return { state: parseProjectState(value), dropped: [] };
  }
  const kept: Review[] = [];
  const dropped: ReviewEntryDiagnosis[] = [];
  value.reviews.forEach((entry, index) => {
    try {
      kept.push(parseReviewEntry(entry, index));
    } catch (caught) {
      dropped.push({ index, id: entryId(entry), valid: false, reason: errorMessage(caught) });
    }
  });
  return { state: parseProjectState({ ...value, reviews: kept }), dropped };
}
