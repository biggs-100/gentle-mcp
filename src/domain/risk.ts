/**
 * Risk assessment of a frozen review candidate: a pure, reasons-first
 * classifier over the changed-file manifest. The tier decides whether
 * reviewers run at all; the focus (or an agent selection) decides which
 * lenses run. The reasons are the explanation a human reads.
 *
 * This module owns the lens union and its per-tier plan: `review.ts` imports
 * the assessment types and aliases `ReviewLens = RiskLens`, never the other
 * way around, so there is no domain cycle.
 */
import { createHash } from 'node:crypto';
export type RiskTier = 'passive' | 'medium' | 'high';

export const RISK_LENSES = ['risk', 'readability', 'reliability', 'resilience'] as const;
export type RiskLens = (typeof RISK_LENSES)[number];

export interface RiskInput {
  path: string;
  size: number;
  deleted?: boolean;
  binary?: boolean;
}

export interface RiskAssessment {
  tier: RiskTier;
  reasons: string[];
  requiredLenses: RiskLens[];
}

/** The default lens plan a tier carries: none, the default focus lens, or all four in canonical order. */
export function requiredLensesForTier(tier: RiskTier): RiskLens[] {
  if (tier === 'passive') return [];
  if (tier === 'medium') return ['reliability'];
  return [...RISK_LENSES];
}

export const LENS_SELECTION_REASON_MAX = 500;

/**
 * Correction budget (ADR 0024), mirroring gentle-ai's compact correction
 * policy (`MaxCorrectionChangedLines`, `CorrectionBudget` +
 * `CompactCorrectionBudget`/`floor_two`): half the original changed lines
 * rounded up, capped at 200, and never below two for a positive candidate —
 * so a small candidate cannot be rewritten wholesale and a large one is not
 * strangled. The budget is derived at review start and frozen into the
 * started evidence event; the policy name travels with it so an unknown
 * policy is refused on re-derivation.
 */
export const MAX_CORRECTION_CHANGED_LINES = 200;
export const CORRECTION_BUDGET_POLICY = 'floor_two' as const;

/**
 * The frozen review policy (ADR 0028), mirroring gentle-ai's policy binding
 * in `internal/reviewtransaction/compact.go`: START derives the policy hash
 * from the exact policy text it read and freezes content + hash together, so
 * a receipt proves the rules it was judged under even after the defaults
 * later change. There is no policy FILE in this product; the frozen content
 * is the canonical rules JSON derived here from this module's own constants,
 * so it cannot drift from the planner it describes. `review.ts` duplicates
 * the derivation (type-stripped tests cannot runtime-import `./risk.js`
 * from `review.ts`) and a domain test pins the two copies together.
 */
export const REVIEW_POLICY_VERSION = 1;

/** The `correctionContextLines` bound in the frozen policy; pinned equal to review.ts `MAX_CORRECTION_CONTEXT_LINES` by test. */
const REVIEW_POLICY_CORRECTION_CONTEXT_LINES = 20_000;

/**
 * The canonical frozen policy content: JSON.stringify of exactly the rules
 * object, in fixed key order. Built from this module's own constants
 * (`requiredLensesForTier`, `MAX_CORRECTION_CHANGED_LINES`,
 * `CORRECTION_BUDGET_POLICY`) so the frozen text cannot drift from them.
 */
export function reviewPolicyContent(): string {
  return JSON.stringify({
    version: REVIEW_POLICY_VERSION,
    tiers: ['passive', 'medium', 'high'],
    lensPlans: {
      passive: requiredLensesForTier('passive'),
      medium: requiredLensesForTier('medium'),
      high: requiredLensesForTier('high'),
    },
    focusDefault: 'reliability',
    agentEscalationItems: [1, 2, 3, 4, 5, 6],
    correctionBudgetPolicy: CORRECTION_BUDGET_POLICY,
    maxCorrectionChangedLines: MAX_CORRECTION_CHANGED_LINES,
    correctionContextLines: REVIEW_POLICY_CORRECTION_CONTEXT_LINES,
  });
}

/**
 * The sha256 hex of a frozen policy content (by default the canonical one),
 * mirroring gentle-ai's `compactPolicyContentHash`.
 */
export function reviewPolicyHash(content: string = reviewPolicyContent()): string {
  return createHash('sha256').update(content).digest('hex');
}

/** The floor_two correction budget for a candidate of `originalChangedLines` changed lines. */
export function correctionBudgetFor(originalChangedLines: number): number {
  if (!Number.isInteger(originalChangedLines) || originalChangedLines < 0) {
    throw new Error('original changed lines cannot be negative');
  }
  const legacy = Math.min(MAX_CORRECTION_CHANGED_LINES, Math.ceil(originalChangedLines / 2));
  return originalChangedLines > 0 && legacy < 2 ? 2 : legacy;
}

/**
 * The default lens plan for a tier, mirroring gentle-ai SelectReviewLenses:
 * passive runs no lenses, medium runs exactly one lens (the focus, reliability
 * when none is named), and high runs all four. Focus is consulted only on
 * medium; passive and high ignore it.
 */
export function selectReviewLenses(assessment: Pick<RiskAssessment, 'tier'>, focus?: string): RiskLens[] {
  if (assessment.tier === 'passive') return [];
  if (assessment.tier === 'high') return [...RISK_LENSES];
  if (focus !== undefined && !(RISK_LENSES as readonly string[]).includes(focus)) {
    throw new Error(`unsupported review focus "${focus}"`);
  }
  return [(focus ?? 'reliability') as RiskLens];
}

/**
 * An agent's explicit lens selection, mirroring gentle-ai
 * SelectAgentReviewLenses: any non-empty subset of the canonical lenses on a
 * medium or high candidate, returned in canonical order.
 */
export function selectAgentReviewLenses(assessment: Pick<RiskAssessment, 'tier'>, lenses: readonly string[]): RiskLens[] {
  if (assessment.tier !== 'medium' && assessment.tier !== 'high') {
    throw new Error(`an agent lens selection needs a medium or high risk review, not "${assessment.tier}"`);
  }
  const seen = new Set<string>();
  for (const lens of lenses) {
    if (!(RISK_LENSES as readonly string[]).includes(lens)) {
      throw new Error(`unknown review lens "${lens}"`);
    }
    if (seen.has(lens)) {
      throw new Error(`repeated review lens "${lens}"`);
    }
    seen.add(lens);
  }
  if (seen.size === 0) {
    throw new Error('an agent lens selection names no lens');
  }
  return RISK_LENSES.filter((lens) => seen.has(lens));
}

/** A lens selection reason is trimmed non-blank and at most 500 characters. */
export function validateLensSelectionReason(reason: string): void {
  if (typeof reason !== 'string' || reason.trim().length === 0 || reason.trim().length > LENS_SELECTION_REASON_MAX) {
    throw new Error(`a lens selection reason is required and must be at most ${LENS_SELECTION_REASON_MAX} characters`);
  }
}

/**
 * An agent's own escalation of a review to high risk, mirroring gentle-ai's
 * CompactAgentEscalation: one cited item of the shared high-risk list
 * (1 data or irreversible effects, 2 security, 3 contracts others consume,
 * 4 concurrency, 5 delivery or environment, 6 no test would catch a
 * regression) and a one-line reason. It can only raise a tier, never lower
 * one, and it is applied before lens selection and consent so the envelope
 * and plan always see the escalated tier.
 */
export interface AgentEscalation {
  item: number;
  reason: string;
}

/** The escalation reason bound in UTF-8 bytes, mirroring gentle-ai's AgentEscalationReasonMax. */
export const AGENT_ESCALATION_REASON_MAX_BYTES = 500;

/** An escalation needs an integer item from 1 to 6 and a trimmed non-empty reason of at most 500 UTF-8 bytes. */
export function validateAgentEscalation(escalation: AgentEscalation): void {
  const reason = typeof escalation?.reason === 'string' ? escalation.reason.trim() : '';
  if (
    !Number.isInteger(escalation?.item) ||
    escalation.item < 1 ||
    escalation.item > 6 ||
    reason.length === 0 ||
    new TextEncoder().encode(reason).length > AGENT_ESCALATION_REASON_MAX_BYTES
  ) {
    throw new Error('an agent escalation requires an item from 1 to 6 and a non-empty bounded reason');
  }
}

/**
 * Raise an assessment to high under an agent escalation, mirroring gentle-ai's
 * escalateReviewStartAssessment: `agent_escalation` is prepended (deduped)
 * ahead of the classifier's reasons and the plan becomes the high plan.
 * Without an escalation the assessment is returned unchanged.
 */
export function escalateAssessment(assessment: RiskAssessment, escalation?: AgentEscalation): RiskAssessment {
  if (escalation === undefined) return assessment;
  validateAgentEscalation(escalation);
  return {
    tier: 'high',
    reasons: [...new Set(['agent_escalation', ...assessment.reasons])],
    requiredLenses: requiredLensesForTier('high'),
  };
}

const PASSIVE_EXTENSIONS = new Set(['.md', '.mdx', '.txt']);
const AUTH_SEGMENTS = new Set(['auth', 'security', 'webhook', 'payment', 'oauth', 'session', 'token']);
const TEST_SEGMENTS = new Set(['test', 'tests', 'spec']);
const EXECUTABLE_EXTENSIONS = new Set(['.sh', '.ps1', '.bat', '.cmd', '.exe']);
const SECRET_EXTENSIONS = new Set(['.pem', '.key', '.p12', '.pfx']);
const HIGH_REASONS = new Set(['secrets path', 'auth path', 'workflow file', 'binary file', 'executable script']);

function segments(path: string): string[] {
  return path.split('/').filter((segment) => segment.length > 0);
}

function basename(path: string): string {
  const parts = segments(path);
  return parts.length === 0 ? path : parts[parts.length - 1];
}

function extension(path: string): string {
  const name = basename(path).toLowerCase();
  const dot = name.lastIndexOf('.');
  return dot <= 0 ? '' : name.slice(dot);
}

// Only bounds what counts as an extension for segment words: a longer suffix is
// treated as part of the name, not discarded.
const MAX_EXTENSION_LENGTH = 5;

/**
 * The words a path segment is matched on: a trailing extension is dropped when
 * it is short and alphanumeric (`auth.ts` -> `auth`), then the stem is split on
 * `-`, `_` and `.` so `session-manager` still names `session`. Extensions longer
 * than a typical one are left in place: they are far more likely to be part of
 * a name than a suffix to discard.
 */
function segmentWords(segment: string): string[] {
  const lower = segment.toLowerCase();
  const dot = lower.lastIndexOf('.');
  const suffix = dot > 0 ? lower.slice(dot + 1) : '';
  const stem =
    dot > 0 && suffix.length > 0 && suffix.length <= MAX_EXTENSION_LENGTH && /^[a-z0-9]+$/.test(suffix)
      ? lower.slice(0, dot)
      : lower;
  return stem.split(/[-_.]/).filter((word) => word.length > 0);
}

function isTestPath(path: string): boolean {
  const parts = segments(path).map((segment) => segment.toLowerCase());
  if (parts.slice(0, -1).some((segment) => TEST_SEGMENTS.has(segment))) return true;
  const name = basename(path).toLowerCase();
  return name.includes('.test.') || name.includes('.spec.');
}

function fileReasons(file: RiskInput): string[] {
  const reasons: string[] = [];
  const name = basename(file.path);
  const lowerName = name.toLowerCase();
  const lowerSegments = segments(file.path).map((segment) => segment.toLowerCase());
  const ext = extension(file.path);

  // Secrets are named by path shape, not content: the classifier never reads
  // the file, it only sees the manifest entry.
  if (
    /\.env/i.test(name) ||
    lowerSegments.some((segment) => /secret|credential/i.test(segment)) ||
    SECRET_EXTENSIONS.has(ext)
  ) {
    reasons.push('secrets path');
  }

  const words = segments(file.path).flatMap(segmentWords);
  if (!isTestPath(file.path) && words.some((word) => AUTH_SEGMENTS.has(word))) {
    reasons.push('auth path');
  }

  if (file.path.startsWith('.github/') || lowerName.includes('dockerfile') || lowerName.includes('makefile')) {
    reasons.push('workflow file');
  }

  if (
    lowerName === 'package.json' ||
    lowerName === 'package-lock.json' ||
    /^tsconfig.*\.json$/.test(lowerName) ||
    ['.yml', '.yaml', '.toml', '.ini', '.json'].includes(ext)
  ) {
    reasons.push('config file');
  }

  if (file.binary === true) reasons.push('binary file');
  if (EXECUTABLE_EXTENSIONS.has(ext)) reasons.push('executable script');
  if (file.deleted === true) reasons.push('deleted file');

  // The fallback only fires when nothing more specific described the file:
  // a config file is not also "source code", and a document extension is
  // never "source code" either - a passive-extension file that collected a
  // reason is judged by that reason alone.
  if (reasons.length === 0 && !PASSIVE_EXTENSIONS.has(ext)) reasons.push('source code');
  return reasons;
}

/**
 * Classify a candidate by its changed files. Passive means every file is a
 * document that collected no reason: a passive extension, not deleted, not
 * binary, and nothing else matched. An empty candidate is passive. Any
 * high-risk reason (secrets, auth, workflow, binary, executable) escalates
 * to high; everything else that is not passive is medium.
 */
export function assessRisk(files: readonly RiskInput[]): RiskAssessment {
  const reasons = [...new Set(files.flatMap((file) => fileReasons(file)))].sort();
  const tier: RiskTier =
    reasons.length === 0
      ? 'passive'
      : reasons.some((reason) => HIGH_REASONS.has(reason))
        ? 'high'
        : 'medium';
  const requiredLenses: RiskLens[] = requiredLensesForTier(tier);
  return { tier, reasons, requiredLenses };
}
