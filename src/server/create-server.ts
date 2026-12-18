import { McpServer } from '@modelcontextprotocol/server';
import { SkillsExtension } from '@modelcontextprotocol/server/ext/skills';
import { resolve } from 'node:path';
import * as z from 'zod/v4';

import { JsonStateStore } from '../adapters/json-state-store.js';
import { ConsentRequiredError } from '../domain/consent.js';
import { getHealth } from '../domain/health.js';
import { GENTLE_MCP_NOTICE } from '../domain/notice.js';
import { initialState, type ProjectState } from '../domain/project-state.js';
import { VERSION } from '../version.js';
import type { StateStore } from '../ports/state-store.js';
import type { ExecuteLens } from '../ports/review-executor.js';
import {
  buildContext,
  createSkillService,
  createSkillSource,
  defaultCatalogLoader,
  type CatalogLoader,
} from './skills.js';
import { createReviewService } from './review.js';
import { detectInstalledHosts, HOST_ADAPTERS } from './setup.js';
import { createTaskService, OUTPUT_MAX_CHARS } from './tasks.js';
import { createUpdateService, type UpdateService } from './update.js';

/** Short instructions advertised at initialize time; hosts keep them in context. */
export const SERVER_INSTRUCTIONS = GENTLE_MCP_NOTICE;

const setupRecordSchema = z.object({
  configPath: z.string(),
  entrypoint: z.string(),
  registeredAt: z.string(),
});
const setupsSchema = z.object({
  claude: setupRecordSchema.optional(),
  opencode: setupRecordSchema.optional(),
  pi: setupRecordSchema.optional(),
});
const initializedSummarySchema = z.object({
  initialized: z.literal(true),
  projectPath: z.string(),
  name: z.string(),
  createdAt: z.string(),
  setups: setupsSchema,
});

function summarize(state: ProjectState) {
  return {
    initialized: true as const,
    projectPath: state.project.rootPath,
    name: state.project.name,
    createdAt: state.createdAt,
    setups: state.setups,
  };
}

const projectPathInput = z.object({
  projectPath: z.string().optional().describe('Project root; defaults to the server process working directory'),
});

const projectPathField = z
  .string()
  .optional()
  .describe('Project root; defaults to the server process working directory');
const taskStatusSchema = z.enum(['pending', 'in_progress', 'blocked', 'done', 'cancelled']);
const evidenceSchema = z.object({
  id: z.string(),
  kind: z.enum(['file', 'command', 'note']),
  ref: z.string(),
  summary: z.string().optional(),
  sha256: z.string(),
  outputSha256: z.string().optional(),
  recordedAt: z.string(),
});
const taskSchema = z.object({
  id: z.string(),
  title: z.string(),
  requirement: z.string().optional(),
  status: taskStatusSchema,
  evidence: z.array(evidenceSchema),
  createdAt: z.string(),
  updatedAt: z.string(),
  lastReason: z.string().optional(),
});
const taskSummaryOutputSchema = z.object({
  id: z.string(),
  title: z.string(),
  status: taskStatusSchema,
  evidenceCount: z.number(),
  updatedAt: z.string(),
});
const toolErrorSchema = z.object({ ok: z.literal(false), error: z.string() });
const skillResourceEntrySchema = z.object({
  uri: z.string(),
  digest: z.string(),
  size: z.number(),
});
const skillEntrySchema = z.object({
  name: z.string(),
  description: z.string(),
  uri: z.string(),
  resources: z.array(skillResourceEntrySchema),
});
const SKILLS_TTL_MS = 300000;
const skillsListOutputSchema = z.union([
  z.object({
    ok: z.literal(true),
    skills: z.array(skillEntrySchema),
    ttlMs: z.number(),
    cacheScope: z.literal('public'),
  }),
  toolErrorSchema,
]);
const skillGetOutputSchema = z.union([z.object({ ok: z.literal(true), skill: skillEntrySchema }), toolErrorSchema]);
const contextOutputSchema = z.union([
  z.object({
    ok: z.literal(true),
    context: z.object({
      initialized: z.boolean(),
      openTasks: z.array(
        z.object({
          id: z.string(),
          title: z.string(),
          status: taskStatusSchema,
          evidenceCount: z.number(),
        }),
      ),
      openReviews: z.array(
        z.object({
          id: z.string(),
          status: z.enum(['capturing', 'verdict_ready', 'correcting']),
          filesChangedCount: z.number(),
        }),
      ),
      openReviewsTotal: z.number(),
      openReviewsTruncated: z.boolean(),
      setups: z.array(z.string()),
      skills: z.array(z.object({ name: z.string(), description: z.string() })),
    }),
    text: z.string(),
  }),
  toolErrorSchema,
]);
const reviewLensSchema = z.enum(['risk', 'readability', 'reliability', 'resilience']);
const consentRequestSchema = z.object({
  required: z.literal(true),
  tier: z.enum(['medium', 'high']),
  reasons: z.array(z.string()),
  requiredLenses: z.array(reviewLensSchema),
  diffSha256: z.string(),
  offPath: z.string(),
});
const findingSeveritySchema = z.enum(['blocker', 'warning', 'suggestion']);
const reviewStatusSchema = z.enum(['capturing', 'verdict_ready', 'correcting', 'acknowledged', 'abandoned', 'invalidated']);
const reviewFindingSchema = z.object({
  lens: reviewLensSchema,
  severity: findingSeveritySchema,
  path: z.string().optional(),
  line: z.number().int().optional(),
  message: z.string(),
  attestedBy: z.string().optional(),
  artifactDigest: z.string().optional(),
  addressedAt: z.string().optional(),
  addressedBy: z.string().optional(),
  refutedAt: z.string().optional(),
  refutedBy: z.string().optional(),
  refutedReason: z.string().optional(),
  refutedPath: z.string().optional(),
  refutedLine: z.number().int().optional(),
  refutationDigest: z.string().optional(),
  recordedAt: z.string(),
});
const frozenFileSchema = z.object({
  path: z.string(),
  sha256: z.string(),
  size: z.number(),
  lineCount: z.number(),
  deleted: z.boolean().optional(),
  binary: z.boolean().optional(),
});
const agentEscalationSchema = z.object({
  item: z.number(),
  reason: z.string(),
});
const recoveryDispositionSchema = z.enum(['scope_changed', 'invalidated', 'escalated']);
const recoverySchema = z.object({
  predecessorLineageId: z.string(),
  predecessorRevision: z.number().int(),
  disposition: recoveryDispositionSchema,
  reason: z.string(),
  actor: z.string(),
  maintainerAuthorization: z.string().optional(),
  consumedCorrectionAttempts: z.number().int(),
  consumedCorrectionLines: z.number().int(),
  evidenceRefs: z.array(z.string()).optional(),
});
const reviewEvidenceEventSchema = z.object({
  seq: z.number().int(),
  kind: z.enum(['started', 'finding_captured', 'finding_refuted', 'sealed', 'correction_started', 'finding_addressed', 'correction_validated', 'acknowledged', 'abandoned', 'invalidated']),
  at: z.string(),
  prevHash: z.string(),
  hash: z.string(),
  findingIndex: z.number().int().optional(),
  lens: reviewLensSchema.optional(),
  severity: findingSeveritySchema.optional(),
  path: z.string().optional(),
  line: z.number().int().optional(),
  attestedBy: z.string().optional(),
  message: z.string().optional(),
  verdict: z.enum(['approved', 'changes_requested']).optional(),
  findingsCount: z.number().int().optional(),
  diffSha256: z.string().optional(),
  ackBy: z.string().optional(),
  abandonBy: z.string().optional(),
  abandonReason: z.string().optional(),
  invalidateBy: z.string().optional(),
  invalidateReason: z.string().optional(),
  addressedCount: z.number().int().optional(),
  riskTier: z.enum(['passive', 'medium', 'high']).optional(),
  selectedLenses: z.array(reviewLensSchema).optional(),
  lensSelectionReason: z.string().optional(),
  artifactDigest: z.string().optional(),
  refutationDigest: z.string().optional(),
  agentEscalation: agentEscalationSchema.optional(),
  originalChangedLines: z.number().int().optional(),
  correctionBudget: z.number().int().optional(),
  correctionBudgetPolicy: z.string().optional(),
  recovery: recoverySchema.optional(),
  policyHash: z.string().optional(),
  frozenPolicyContent: z.string().optional(),
  generation: z.number().int().optional(),
});
const artifactSubjectSchema = z.object({
  lens: reviewLensSchema,
  capture: z.string(),
  refute: z.string(),
});
const reviewRiskSchema = z.object({
  tier: z.enum(['passive', 'medium', 'high']),
  reasons: z.array(z.string()),
  requiredLenses: z.array(reviewLensSchema),
});
const reviewSchema = z.object({
  id: z.string(),
  taskId: z.string().optional(),
  lineageId: z.string().optional(),
  supersedes: z.string().optional(),
  baseRef: z.string(),
  diffSha256: z.string(),
  filesChanged: z.array(z.string()),
  frozenFiles: z.array(frozenFileSchema),
  findings: z.array(reviewFindingSchema),
  evidence: z.array(reviewEvidenceEventSchema),
  revision: z.number().int(),
  status: reviewStatusSchema,
  verdict: z.enum(['approved', 'changes_requested']).optional(),
  risk: reviewRiskSchema.optional(),
  selectedLenses: z.array(reviewLensSchema).optional(),
  lensSelectionReason: z.string().optional(),
  agentEscalation: agentEscalationSchema.optional(),
  originalChangedLines: z.number().int().optional(),
  correctionBudget: z.number().int().optional(),
  correctionBudgetPolicy: z.string().optional(),
  correctionActualLines: z.number().int().optional(),
  recovery: recoverySchema.optional(),
  policyHash: z.string().optional(),
  frozenPolicyContent: z.string().optional(),
  generation: z.number().int().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  acknowledgedAt: z.string().optional(),
  ackBy: z.string().optional(),
  abandonedAt: z.string().optional(),
  abandonedBy: z.string().optional(),
  abandonReason: z.string().optional(),
  invalidatedAt: z.string().optional(),
  invalidatedBy: z.string().optional(),
  invalidateReason: z.string().optional(),
  receipt: z
    .object({
      id: z.string(),
      verdict: z.enum(['approved', 'changes_requested']),
      acknowledgedAt: z.string(),
      diffSha256: z.string(),
      lineageId: z.string(),
    })
    .optional(),
});
const reviewSummarySchema = z.object({
  id: z.string(),
  taskId: z.string().optional(),
  lineageId: z.string().optional(),
  supersedes: z.string().optional(),
  receiptId: z.string().optional(),
  status: reviewStatusSchema,
  verdict: z.enum(['approved', 'changes_requested']).optional(),
  baseRef: z.string(),
  diffSha256: z.string(),
  filesChanged: z.array(z.string()),
  filesChangedCount: z.number(),
  frozenFileCount: z.number(),
  findingsCount: z.number(),
  evidenceCount: z.number(),
  revision: z.number().int(),
  evidenceTipHash: z.string().optional(),
  evidenceVerified: z.boolean(),
  burned: z.boolean(),
  inCorrection: z.boolean(),
  correctionValidated: z.boolean(),
  capturedLenses: z.array(reviewLensSchema),
  riskTier: z.enum(['passive', 'medium', 'high']).optional(),
  riskReasons: z.array(z.string()).optional(),
  requiredLenses: z.array(reviewLensSchema),
  artifactSubjects: z.array(artifactSubjectSchema),
  selectedLenses: z.array(reviewLensSchema).optional(),
  lensSelectionReason: z.string().optional(),
  agentEscalation: agentEscalationSchema.optional(),
  originalChangedLines: z.number().int().optional(),
  correctionBudget: z.number().int().optional(),
  correctionBudgetPolicy: z.string().optional(),
  correctionActualLines: z.number().int().optional(),
  recovery: recoverySchema.optional(),
  policyHash: z.string().optional(),
  generation: z.number().int().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  acknowledgedAt: z.string().optional(),
  ackBy: z.string().optional(),
  abandonedAt: z.string().optional(),
  abandonedBy: z.string().optional(),
  abandonReason: z.string().optional(),
  invalidatedAt: z.string().optional(),
  invalidatedBy: z.string().optional(),
  invalidateReason: z.string().optional(),
  // review_start only: the content-addressed digest of the captured patch
  // stored under `.gentle-mcp/objects` (shared through the git common dir in
  // a checkout), or why it was not stored (over cap).
  patchObject: z.string().optional(),
  patchSkipped: z.string().optional(),
});
const reviewOutputSchema = z.union([z.object({ ok: z.literal(true), review: reviewSchema }), toolErrorSchema]);
const reviewRelayRequestOutputSchema = z.union([
  z.object({
    ok: z.literal(true),
    request: z.object({
      reviewId: z.string(),
      lens: reviewLensSchema,
      expectedRevision: z.number().int(),
      prompt: z.string(),
    }),
  }),
  toolErrorSchema,
]);
const planLensOutcomeSchema = z.union([
  z.object({ lens: reviewLensSchema, ok: z.literal(true), findings: z.number().int() }),
  z.object({ lens: reviewLensSchema, ok: z.literal(false), error: z.string() }),
]);
const reviewExecutePlanOutputSchema = z.union([
  z.object({ ok: z.literal(true), review: reviewSchema, lenses: z.array(planLensOutcomeSchema) }),
  toolErrorSchema,
]);
const relayPlanLensEntrySchema = z.union([
  z.object({ lens: reviewLensSchema, ok: z.literal(true), prompt: z.string() }),
  z.object({ lens: reviewLensSchema, ok: z.literal(false), error: z.string() }),
]);
const reviewRelayPlanRequestOutputSchema = z.union([
  z.object({
    ok: z.literal(true),
    request: z.object({
      reviewId: z.string(),
      expectedRevision: z.number().int(),
      lenses: z.array(relayPlanLensEntrySchema),
    }),
  }),
  toolErrorSchema,
]);
const reviewRelayRefuteRequestOutputSchema = z.union([
  z.object({
    ok: z.literal(true),
    request: z.object({
      reviewId: z.string(),
      findingIndex: z.number().int(),
      expectedRevision: z.number().int(),
      prompt: z.string(),
      probeDir: z.string(),
    }),
  }),
  toolErrorSchema,
]);
const reviewStartOutputSchema = z.union([
  z.object({ ok: z.literal(true), review: reviewSummarySchema }),
  z.object({ ok: z.literal(false), error: z.string(), consent: consentRequestSchema.optional() }),
]);
const reviewListOutputSchema = z.union([
  z.object({ ok: z.literal(true), reviews: z.array(reviewSummarySchema) }),
  toolErrorSchema,
]);
const reviewAssessOutputSchema = z.union([
  z.object({
    ok: z.literal(true),
    assessment: z.object({
      tier: z.enum(['passive', 'medium', 'high']),
      reasons: z.array(z.string()),
      requiredLenses: z.array(reviewLensSchema),
      filesChangedCount: z.number(),
      diffSha256: z.string(),
      originalChangedLines: z.number(),
      correctionBudget: z.number(),
    }),
  }),
  toolErrorSchema,
]);
const reviewCoverageOutputSchema = z.union([
  z.object({
    ok: z.literal(true),
    coverage: z.object({
      covered: z.boolean(),
      reviewId: z.string().optional(),
      receiptId: z.string().optional(),
      lineageId: z.string().optional(),
      diffSha256: z.string(),
      disabled: z.literal(true).optional(),
    }),
  }),
  toolErrorSchema,
]);
const reviewStatusViewSchema = z.object({
  transition: z.object({
    kind: z.enum(['execute', 'collect', 'stop']),
    reasonCode: z.string(),
    execute: z
      .object({
        operation: z.string(),
        binding: z.object({
          reviewId: z.string().optional(),
          lineageId: z.string().optional(),
          diffSha256: z.string(),
          revision: z.number().int(),
        }),
      })
      .optional(),
    collect: z
      .object({
        inputs: z.array(
          z.object({ name: z.string(), operation: z.string(), lens: reviewLensSchema.optional() }),
        ),
      })
      .optional(),
    continuation: z.string().optional(),
  }),
  revision: z.number().int(),
  forecast: z.object({
    horizon: z.enum(['partial', 'terminal']),
    steps: z.array(z.object({ operation: z.string(), reasonCode: z.string() })),
  }),
  reviewId: z.string().optional(),
});
const reviewStatusOutputSchema = z.union([
  z.object({ ok: z.literal(true), status: reviewStatusViewSchema }),
  toolErrorSchema,
]);
const expectedRevisionField = z
  .number()
  .int()
  .min(0)
  .describe('Required compare-and-swap guard (ADR 0026): the review revision from the review_status binding (or the last summary revision); a missing or stale value refuses the mutation storing nothing');
const reviewModeOutputSchema = z.union([
  z.object({
    ok: z.literal(true),
    mode: z.object({
      effective: z.enum(['on', 'off']),
      source: z.enum(['default', 'global', 'clone']),
      global: z.enum(['on', 'off', 'unset']),
      clone: z.enum(['on', 'off', 'unset']),
    }),
  }),
  toolErrorSchema,
]);
const taskOutputSchema = z.union([z.object({ ok: z.literal(true), task: taskSchema }), toolErrorSchema]);
const taskListOutputSchema = z.union([
  z.object({ ok: z.literal(true), tasks: z.array(taskSummaryOutputSchema) }),
  toolErrorSchema,
]);

/**
 * The correction blob baseline is internal mechanics (ADR 0024): it lives in
 * domain/state only and is stripped from every MCP payload here, because the
 * schemas deliberately omit it while the serialized text would otherwise
 * carry it through.
 */
/** Full review payloads carry their revision (evidence length, ADR 0025) beside the evidence chain. */
function withRevision(review: any): any {
  return { ...review, revision: (review.evidence ?? []).length };
}

function stripCorrectionBaseline(payload: Record<string, unknown>): Record<string, unknown> {
  const review = payload.review;
  if (review !== null && typeof review === 'object' && !Array.isArray(review) && 'correctionBaseline' in review) {
    const { correctionBaseline: _correctionBaseline, ...rest } = review as Record<string, unknown>;
    return { ...payload, review: rest };
  }
  return payload;
}

function success(payload: Record<string, unknown>) {
  const structuredContent = { ok: true as const, ...stripCorrectionBaseline(payload) };
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(structuredContent) }],
    structuredContent,
  };
}

function failure(error: unknown) {
  const structuredContent = {
    ok: false as const,
    error: error instanceof Error ? error.message : String(error),
  };
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(structuredContent) }],
    structuredContent,
    isError: true,
  };
}

const healthInputSchema = z.object({});

const healthOutputSchema = z.object({
  status: z.literal('ok'),
  service: z.literal('gentle-mcp'),
});

const updateAdvisorySchema = z.object({
  channel: z.enum(['latest', 'beta']),
  latestVersion: z.string(),
  checkedAt: z.string(),
  stale: z.boolean(),
});

const detectedHostIdSchema = z.enum(Object.keys(HOST_ADAPTERS) as [string, ...string[]]);

const setupStatusOutputSchema = z.object({
  initialized: z.boolean(),
  projectPath: z.string(),
  name: z.string().optional(),
  createdAt: z.string().optional(),
  setups: setupsSchema.optional(),
  // Passive, cache-derived only (ADR 0041): present when a previous
  // explicit check left a cache record; never fetched for this call.
  update: updateAdvisorySchema.optional(),
  // Presence-only host detection (ADR 0043): which supported hosts' config
  // signals exist on this machine. Pure local read, never fetched.
  detectedHosts: z.array(detectedHostIdSchema).optional(),
});

const taskCreateInputSchema = z.object({
  projectPath: projectPathField,
  title: z.string(),
  requirement: z.string().optional(),
});

const taskListInputSchema = z.object({
  projectPath: projectPathField,
  status: taskStatusSchema.optional(),
});

const taskGetInputSchema = z.object({
  projectPath: projectPathField,
  taskId: z.string(),
});

const taskTransitionInputSchema = z.object({
  projectPath: projectPathField,
  taskId: z.string(),
  to: taskStatusSchema,
  reason: z.string().optional(),
});

const taskAttachEvidenceInputSchema = z.object({
  projectPath: projectPathField,
  taskId: z.string(),
  kind: z.enum(['file', 'command', 'note']),
  ref: z.string(),
  summary: z.string().optional(),
  output: z.string().max(OUTPUT_MAX_CHARS).optional(),
});

const reviewStartInputSchema = z.object({
  projectPath: projectPathField,
  taskId: z.string().optional(),
  baseRef: z.string().optional(),
  consent: z
    .object({ diffSha256: z.string().regex(/^[0-9a-f]{64}$/) })
    .optional()
    .describe(
      'Required for medium/high risk candidates: it must name the exact diffSha256 from review_assess (or from the refusal envelope), accepting the tier and its required lenses for that candidate. A bare boolean is not accepted.',
    ),
  supersedes: z
    .string()
    .optional()
    .describe('Id of an unacknowledged review this one replaces: the new review inherits its lineage id'),
  disposition: recoveryDispositionSchema
    .optional()
    .describe(
      'Recovery disposition for the superseded predecessor (required with supersedes, refused without it): scope_changed when the candidate scope moved, invalidated when the predecessor was invalidated, or escalated when the maintainer raised it.',
    ),
  dispositionReason: z
    .string()
    .max(500)
    .optional()
    .describe('Why this recovery disposition was declared (required with supersedes, at most 500 characters); frozen trimmed with the review.'),
  actor: z
    .string()
    .max(200)
    .optional()
    .describe('Identity declaring the recovery disposition (required with supersedes, at most 200 characters); frozen trimmed with the review.'),
  maintainerAuthorization: z
    .string()
    .max(500)
    .optional()
    .describe('Maintainer authorization text required by the escalated disposition (at most 500 characters); stored as attested text only, with no cryptographic binding in this transport.'),
  lenses: z
    .array(z.enum(['risk', 'readability', 'reliability', 'resilience']))
    .optional()
    .describe(
      'Agent-selected lens plan (1-4 lenses, frozen with lensesReason): requires lensesReason, is refused on passive candidates, and cannot be combined with focus.',
    ),
  lensesReason: z
    .string()
    .max(500)
    .optional()
    .describe('Why this lens selection was made (required with lenses, at most 500 characters); frozen with the selection.'),
  focus: z
    .enum(['risk', 'readability', 'reliability', 'resilience'])
    .optional()
    .describe('The single lens a medium candidate runs; defaults to reliability. Ignored on passive and high candidates.'),
  escalateItem: z
    .number()
    .int()
    .min(1)
    .max(6)
    .optional()
    .describe(
      'Agent escalation to high risk, citing one item: 1 data or irreversible effects, 2 security, 3 contracts others consume, 4 concurrency, 5 delivery or environment, 6 no test catches it. Must come together with escalateReason; raises the tier before lens selection and consent, so an escalated candidate requires consent and runs all four lenses.',
    ),
  escalateReason: z
    .string()
    .max(500)
    .optional()
    .describe(
      'Why this candidate is high risk despite the classifier tier (required with escalateItem, at most 500 characters); must come together with escalateItem and is frozen trimmed with the review.',
    ),
});

const reviewAssessInputSchema = z.object({
  projectPath: projectPathField,
  baseRef: z.string().optional(),
  escalateItem: z
    .number()
    .int()
    .min(1)
    .max(6)
    .optional()
    .describe(
      'Agent escalation to high risk, citing one item: 1 data or irreversible effects, 2 security, 3 contracts others consume, 4 concurrency, 5 delivery or environment, 6 no test catches it. Must come together with escalateReason; raises the tier before lens selection and consent, exactly as review_start would assess it.',
    ),
  escalateReason: z
    .string()
    .max(500)
    .optional()
    .describe(
      'Why this candidate is high risk despite the classifier tier (required with escalateItem, at most 500 characters); must come together with escalateItem.',
    ),
});

const reviewCoverageInputSchema = z.object({
  projectPath: projectPathField,
  baseRef: z.string().optional(),
});

const reviewModeInputSchema = z.object({
  projectPath: projectPathField,
});

const reviewStatusInputSchema = z.object({
  projectPath: projectPathField,
  reviewId: z.string().optional(),
  baseRef: z.string().optional(),
});

const reviewCaptureInputSchema = z.object({
  projectPath: projectPathField,
  reviewId: z.string(),
  lens: reviewLensSchema,
  severity: findingSeveritySchema,
  path: z.string().optional(),
  line: z.number().int().optional(),
  message: z.string(),
  attestedBy: z.string().max(200).optional().describe('Identity of the isolated lens session that produced this finding'),
  expectedRevision: expectedRevisionField,
});

const reviewExecuteInputSchema = z.object({
  projectPath: projectPathField,
  reviewId: z.string(),
  lens: reviewLensSchema,
  expectedRevision: expectedRevisionField,
});

const reviewExecutePlanInputSchema = z.object({
  projectPath: projectPathField,
  reviewId: z.string(),
  expectedRevision: expectedRevisionField,
});

const reviewRelayRequestInputSchema = z.object({
  projectPath: projectPathField,
  reviewId: z.string(),
  lens: reviewLensSchema,
  expectedRevision: expectedRevisionField,
});

const reviewRelayPlanRequestInputSchema = z.object({
  projectPath: projectPathField,
  reviewId: z.string(),
  expectedRevision: expectedRevisionField,
});

const reviewRelaySubmitInputSchema = z.object({
  projectPath: projectPathField,
  reviewId: z.string(),
  lens: reviewLensSchema,
  expectedRevision: expectedRevisionField,
  attestedBy: z.string(),
  findings: z.array(
    z.object({
      lens: reviewLensSchema,
      severity: findingSeveritySchema,
      path: z.string().optional(),
      line: z.number().int().optional(),
      message: z.string(),
    }),
  ),
});

const reviewRelayRefuteRequestInputSchema = z.object({
  projectPath: projectPathField,
  reviewId: z.string(),
  findingIndex: z.number().int().min(0),
  expectedRevision: expectedRevisionField,
});

const reviewRelayRefuteSubmitInputSchema = z.object({
  projectPath: projectPathField,
  reviewId: z.string(),
  findingIndex: z.number().int().min(0),
  by: z.string(),
  reason: z.string(),
  path: z.string().optional(),
  line: z.number().int().min(1).optional(),
  reproduction: z
    .object({
      argv: z.array(z.string()).min(1),
      exitCode: z.number().int(),
      stdout: z.string(),
    })
    .optional(),
  expectedRevision: expectedRevisionField,
});

const reviewRefuteInputSchema = z.object({
  projectPath: projectPathField,
  reviewId: z.string(),
  findingIndex: z.number().int().min(0),
  by: z.string(),
  reason: z.string(),
  path: z.string().optional(),
  line: z.number().int().min(1).optional(),
  expectedRevision: expectedRevisionField,
});

const reviewSealInputSchema = z.object({
  projectPath: projectPathField,
  reviewId: z.string(),
  expectedRevision: expectedRevisionField,
});

const reviewCorrectionStartInputSchema = z.object({
  projectPath: projectPathField,
  reviewId: z.string(),
  expectedRevision: expectedRevisionField,
});

const reviewFindingAddressedInputSchema = z.object({
  projectPath: projectPathField,
  reviewId: z.string(),
  findingIndex: z.number().int().min(0),
  by: z.string(),
  expectedRevision: expectedRevisionField,
});

const reviewCorrectionValidateInputSchema = z.object({
  projectPath: projectPathField,
  reviewId: z.string(),
  expectedRevision: expectedRevisionField,
});

const reviewAckInputSchema = z.object({
  projectPath: projectPathField,
  reviewId: z.string(),
  by: z.string().optional(),
  expectedRevision: expectedRevisionField,
});

const reviewAbandonInputSchema = z.object({
  projectPath: projectPathField,
  reviewId: z.string(),
  reason: z.string().min(1),
  by: z.string().optional(),
  expectedRevision: expectedRevisionField,
});

const reviewInvalidateInputSchema = z.object({
  projectPath: projectPathField,
  reviewId: z.string(),
  reason: z.string().min(1),
  by: z.string().optional(),
  expectedRevision: expectedRevisionField,
});

const reviewGetInputSchema = z.object({
  projectPath: projectPathField,
  reviewId: z.string(),
});

const reviewListInputSchema = z.object({
  projectPath: projectPathField,
  status: reviewStatusSchema.optional(),
  taskId: z.string().optional(),
});

const skillsGetInputSchema = z.object({ projectPath: projectPathField, name: z.string() });

const contextGetInputSchema = z.object({
  projectPath: projectPathField,
  maxTasks: z.number().int().min(0).optional().describe('Max open tasks to include (default 10)'),
  budgetChars: z.number().int().min(0).optional().describe('Max characters of rendered text (default 6000, hard cap 20000)'),
});

/**
 * Published review-integration contract version (ADR 0037). The contracts
 * generator reads this single const into the manifest; schema changes that
 * are additive and optional are a minor bump, breaking input/output changes
 * are a major bump with a new v<N> contracts directory (old versions kept).
 */
export const REVIEW_INTEGRATION_CONTRACT_VERSION = '1.2.0';

export interface ToolContractSchema {
  name: string;
  input: z.ZodType;
  output: z.ZodType;
}

/**
 * Single source of truth for published JSON contracts: every tool input and
 * output schema, in registration order. `contracts:generate` converts these
 * with zod v4 `z.toJSONSchema`; hand-written JSON beside them would drift.
 */
export const TOOL_CONTRACT_SCHEMAS: readonly ToolContractSchema[] = [
  { name: 'health', input: healthInputSchema, output: healthOutputSchema },
  { name: 'project_init', input: projectPathInput, output: initializedSummarySchema },
  { name: 'setup_status', input: projectPathInput, output: setupStatusOutputSchema },
  { name: 'task_create', input: taskCreateInputSchema, output: taskOutputSchema },
  { name: 'task_list', input: taskListInputSchema, output: taskListOutputSchema },
  { name: 'task_get', input: taskGetInputSchema, output: taskOutputSchema },
  { name: 'task_transition', input: taskTransitionInputSchema, output: taskOutputSchema },
  { name: 'task_attach_evidence', input: taskAttachEvidenceInputSchema, output: taskOutputSchema },
  { name: 'review_start', input: reviewStartInputSchema, output: reviewStartOutputSchema },
  { name: 'review_assess', input: reviewAssessInputSchema, output: reviewAssessOutputSchema },
  { name: 'review_coverage', input: reviewCoverageInputSchema, output: reviewCoverageOutputSchema },
  { name: 'review_mode', input: reviewModeInputSchema, output: reviewModeOutputSchema },
  { name: 'review_status', input: reviewStatusInputSchema, output: reviewStatusOutputSchema },
  { name: 'review_capture', input: reviewCaptureInputSchema, output: reviewOutputSchema },
  { name: 'review_execute', input: reviewExecuteInputSchema, output: reviewOutputSchema },
  { name: 'review_execute_plan', input: reviewExecutePlanInputSchema, output: reviewExecutePlanOutputSchema },
  { name: 'review_relay_request', input: reviewRelayRequestInputSchema, output: reviewRelayRequestOutputSchema },
  { name: 'review_relay_plan_request', input: reviewRelayPlanRequestInputSchema, output: reviewRelayPlanRequestOutputSchema },
  { name: 'review_relay_submit', input: reviewRelaySubmitInputSchema, output: reviewOutputSchema },
  { name: 'review_relay_refute_request', input: reviewRelayRefuteRequestInputSchema, output: reviewRelayRefuteRequestOutputSchema },
  { name: 'review_relay_refute_submit', input: reviewRelayRefuteSubmitInputSchema, output: reviewOutputSchema },
  { name: 'review_refute', input: reviewRefuteInputSchema, output: reviewOutputSchema },
  { name: 'review_seal', input: reviewSealInputSchema, output: reviewOutputSchema },
  { name: 'review_correction_start', input: reviewCorrectionStartInputSchema, output: reviewOutputSchema },
  { name: 'review_finding_addressed', input: reviewFindingAddressedInputSchema, output: reviewOutputSchema },
  { name: 'review_correction_validate', input: reviewCorrectionValidateInputSchema, output: reviewOutputSchema },
  { name: 'review_ack', input: reviewAckInputSchema, output: reviewOutputSchema },
  { name: 'review_abandon', input: reviewAbandonInputSchema, output: reviewOutputSchema },
  { name: 'review_invalidate', input: reviewInvalidateInputSchema, output: reviewOutputSchema },
  { name: 'review_get', input: reviewGetInputSchema, output: reviewOutputSchema },
  { name: 'review_list', input: reviewListInputSchema, output: reviewListOutputSchema },
  { name: 'skills_list', input: projectPathInput, output: skillsListOutputSchema },
  { name: 'skills_get', input: skillsGetInputSchema, output: skillGetOutputSchema },
  { name: 'context_get', input: contextGetInputSchema, output: contextOutputSchema },
];

export function createServer(
  store: StateStore = new JsonStateStore(),
  catalogLoader: CatalogLoader = defaultCatalogLoader,
  lensExecutor?: ExecuteLens,
  updateService?: UpdateService,
): McpServer {
  const tasks = createTaskService(store);
  const reviews = createReviewService(store, lensExecutor === undefined ? {} : { executeLens: lensExecutor });
  const updates = updateService ?? createUpdateService();
  const skills = createSkillService(catalogLoader);
  const server = new McpServer(
    { name: 'gentle-mcp', version: VERSION },
    { instructions: SERVER_INSTRUCTIONS, capabilities: { tools: {} } },
  );

  server.registerTool(
    'health',
    {
      description: 'Report whether the gentle-mcp server is up. Takes no arguments.',
      annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
      inputSchema: healthInputSchema,
      outputSchema: healthOutputSchema,
    },
    async () => {
      const health = getHealth();
      return {
        content: [{ type: 'text', text: JSON.stringify(health) }],
        structuredContent: health,
      };
    },
  );

  server.registerTool(
    'project_init',
    {
      description: 'Initialize gentle-mcp state for a project (.gentle-mcp/state.json). Idempotent: returns the existing state when already initialized.',
      annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false },
      inputSchema: projectPathInput,
      outputSchema: initializedSummarySchema,
    },
    async ({ projectPath }) => {
      const root = resolve(projectPath ?? process.cwd());
      const run = () => {
        const existing = store.load(root);
        const state = existing ?? initialState(root, new Date().toISOString());
        if (!existing) store.save(root, state);
        return summarize(state);
      };
      const summary = store.withLock ? store.withLock(root, run) : run();
      return { content: [{ type: 'text', text: JSON.stringify(summary) }], structuredContent: summary };
    },
  );

  server.registerTool(
    'setup_status',
    {
      description: 'Report gentle-mcp initialization and host registrations for a project. Read-only; creates nothing.',
      annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
      inputSchema: projectPathInput,
      outputSchema: setupStatusOutputSchema,
    },
    async ({ projectPath }) => {
      const root = resolve(projectPath ?? process.cwd());
      const state = store.load(root);
      const base = state === null ? { initialized: false as const, projectPath: root } : summarize(state);
      // Passive update advisory (ADR 0041): cache-derived only, never
      // fetched here, and never allowed to fail this read-only tool.
      let update: ReturnType<UpdateService['cachedAdvisory']>;
      try {
        update = updates.cachedAdvisory();
      } catch {
        update = null;
      }
      // Host detection (ADR 0043): local presence check only, and never
      // allowed to fail this read-only tool.
      let detectedHosts: ReturnType<typeof detectInstalledHosts> | undefined;
      try {
        detectedHosts = detectInstalledHosts();
      } catch {
        detectedHosts = undefined;
      }
      const withUpdate = update === null ? base : { ...base, update };
      const summary = detectedHosts === undefined ? withUpdate : { ...withUpdate, detectedHosts };
      return { content: [{ type: 'text', text: JSON.stringify(summary) }], structuredContent: summary };
    },
  );

  server.registerTool(
    'task_create',
    {
      description: 'Create a workflow task (auto-initializes project state on first use). Title is trimmed and must be 1..200 characters.',
      annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false },
      inputSchema: taskCreateInputSchema,
      outputSchema: taskOutputSchema,
    },
    async ({ projectPath, title, requirement }) => {
      try {
        return success({ task: tasks.create(resolve(projectPath ?? process.cwd()), { title, requirement }) });
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    'task_list',
    {
      description: 'List workflow task summaries (id, title, status, evidenceCount, updatedAt), optionally filtered by status. Read-only.',
      annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
      inputSchema: taskListInputSchema,
      outputSchema: taskListOutputSchema,
    },
    async ({ projectPath, status }) => {
      try {
        return success({ tasks: tasks.list(resolve(projectPath ?? process.cwd()), status) });
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    'task_get',
    {
      description: 'Fetch one workflow task in full, including its evidence. Read-only.',
      annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
      inputSchema: taskGetInputSchema,
      outputSchema: taskOutputSchema,
    },
    async ({ projectPath, taskId }) => {
      try {
        return success({ task: tasks.get(resolve(projectPath ?? process.cwd()), taskId) });
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    'task_transition',
    {
      description: 'Move a task along the workflow state machine. done requires at least one file evidence item. An optional reason (max 500 chars) is stored as lastReason.',
      annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false },
      inputSchema: taskTransitionInputSchema,
      outputSchema: taskOutputSchema,
    },
    async ({ projectPath, taskId, to, reason }) => {
      try {
        return success({ task: tasks.transition(resolve(projectPath ?? process.cwd()), taskId, to, reason) });
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    'task_attach_evidence',
    {
      description: 'Attach append-only evidence to a non-terminal task. file refs are hashed from disk (confined to the project); command/note refs are hashed from their text. For command evidence, pass output to also store its sha256. A task can reach done only with at least one file evidence item.',
      annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false },
      inputSchema: taskAttachEvidenceInputSchema,
      outputSchema: taskOutputSchema,
    },
    async ({ projectPath, taskId, kind, ref, summary, output }) => {
      try {
        return success({
          task: tasks.attachEvidence(resolve(projectPath ?? process.cwd()), taskId, { kind, ref, summary, output }),
        });
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    'review_start',
    {
      description: 'Start a lite review: capture the working-tree diff against baseRef (default HEAD), assess its risk tier, and fingerprint it. Passive candidates (documents only) start freely; medium or high candidates refuse until called with consent naming the exact candidate diffSha256 (use review_assess to preview the tier, reasons and hash without writing anything), and the refusal carries the full consent envelope in structuredContent. The medium default is one focus lens (reliability unless focus says otherwise), high runs all four, and an agent may select 1-4 lenses with lensesReason on medium/high candidates. Auto-initializes project state on first use and returns a review summary. Start the review BEFORE fixing findings, so later edits are caught as stale at seal time. The correction budget is frozen at start from the original changed lines (floor_two: half rounded up, capped at 200, at least 2 for a positive candidate; ADR 0024). Supersession freezes generation as the predecessor generation plus one, and a predecessor that already has a successor is refused as a lineage fork.',
      annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false },
      inputSchema: reviewStartInputSchema,
      outputSchema: reviewStartOutputSchema,
    },
    async ({ projectPath, taskId, baseRef, consent, supersedes, disposition, dispositionReason, actor, maintainerAuthorization, lenses, lensesReason, focus, escalateItem, escalateReason }) => {
      try {
        return success({
          review: await reviews.start(resolve(projectPath ?? process.cwd()), {
            taskId,
            baseRef,
            consent,
            supersedes,
            disposition,
            dispositionReason,
            actor,
            maintainerAuthorization,
            lenses,
            lensesReason,
            focus,
            escalateItem,
            escalateReason,
          }),
        });
      } catch (error) {
        if (error instanceof ConsentRequiredError) {
          const structuredContent = { ok: false as const, error: error.message, consent: error.request };
          return {
            content: [{ type: 'text' as const, text: JSON.stringify(structuredContent) }],
            structuredContent,
            isError: true,
          };
        }
        return failure(error);
      }
    },
  );

  server.registerTool(
    'review_assess',
    {
      description: 'Assess the risk of the current review candidate without writing anything: returns the tier (passive/medium/high), the reasons that drove it, the required review lenses, the changed-file count and the diff fingerprint. Read-only preview for review_start consent.',
      annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
      inputSchema: reviewAssessInputSchema,
      outputSchema: reviewAssessOutputSchema,
    },
    async ({ projectPath, baseRef, escalateItem, escalateReason }) => {
      try {
        return success({ assessment: await reviews.assess(resolve(projectPath ?? process.cwd()), { baseRef, escalateItem, escalateReason }) });
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    'review_coverage',
    {
      description: 'Ask whether the current diff is already approved: captures the working-tree diff against baseRef (default HEAD) and reports whether an acknowledged, approved review covers the same diff hash and frozen manifest. Read-only: returns { covered, reviewId?, receiptId?, lineageId?, diffSha256 }. Exact-diff coverage: any edit requires a new review.',
      annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
      inputSchema: reviewCoverageInputSchema,
      outputSchema: reviewCoverageOutputSchema,
    },
    async ({ projectPath, baseRef }) => {
      try {
        return success({ coverage: await reviews.coverage(resolve(projectPath ?? process.cwd()), { baseRef }) });
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    'review_mode',
    {
      description: 'Report the user-owned receipt-driven review mode for a project: the effective on/off, which scope decided it (default/global/clone), and each scope value (on/off/unset). Any off wins and failures fail closed. Read-only status only: writes (enable/disable) are CLI-only via `gentle-mcp review-mode enable|disable --scope global|clone`; this tool never changes the mode.',
      annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
      inputSchema: reviewModeInputSchema,
      outputSchema: reviewModeOutputSchema,
    },
    async ({ projectPath }) => {
      try {
        return success({ mode: reviews.mode(resolve(projectPath ?? process.cwd())) });
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    'review_status',
    {
      description: 'Derive the sole next review transition and current revision (STATUS negotiation, ADR 0025): execute names the complete next operation bound to the revision, collect names the lens inputs still missing, and stop names why no command is derived. Without reviewId it derives the fresh-candidate transition (start, empty-scope stop, or mode-off stop). Read-only: every mutation must pass the returned revision as expectedRevision.',
      annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
      inputSchema: reviewStatusInputSchema,
      outputSchema: reviewStatusOutputSchema,
    },
    async ({ projectPath, reviewId, baseRef }) => {
      try {
        return success({ status: await reviews.status(resolve(projectPath ?? process.cwd()), { reviewId, baseRef }) });
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    'review_capture',
    {
      description: 'Capture one review finding for a lens (risk, readability, reliability, resilience), in a separate pass per lens. Only valid while the review is capturing; findings are append-only. Admission binds the finding to the review frozen subject, so the server recomputes its artifact digest and a mismatched supplied digest is refused storing nothing.',
      annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false },
      inputSchema: reviewCaptureInputSchema,
      outputSchema: reviewOutputSchema,
    },
    async ({ projectPath, reviewId, lens, severity, path, line, message, attestedBy, expectedRevision }) => {
      try {
        return success({
          review: withRevision(reviews.capture(resolve(projectPath ?? process.cwd()), reviewId, {
            lens,
            severity,
            path,
            line,
            message,
            attestedBy,
            expectedRevision,
          })),
        });
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    'review_execute',
    {
      description: 'Execute one planned review lens over the frozen candidate and admit the result: the configured executor receives the lens instruction, the frozen manifest and the patch, and every finding it returns is validated before anything is stored. The candidate hash is re-checked before and after the execution, so a moved candidate is refused as candidate_moved and a malformed result as malformed_result — either way nothing is stored. Only valid while the review is capturing and only for a lens in its frozen plan (lens_not_planned otherwise); with no executor configured it reports executor_unavailable.',
      annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false },
      inputSchema: reviewExecuteInputSchema,
      outputSchema: reviewOutputSchema,
    },
    async ({ projectPath, reviewId, lens, expectedRevision }) => {
      try {
        return success({
          review: withRevision(
            await reviews.executeLens(resolve(projectPath ?? process.cwd()), reviewId, { lens, expectedRevision }),
          ),
        });
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    'review_execute_plan',
    {
      description: 'Execute the whole frozen lens plan over the frozen candidate in one call: every planned lens launches concurrently on the configured executor, then results are admitted serially in canonical plan order (completion order is not authority), each through the same validation, candidate-hash re-check and locked admission as review_execute. Returns one outcome per planned lens in plan order — { lens, ok: true, findings } or { lens, ok: false, error } — so partial success is possible: stored findings exist exactly for the ok lenses, and sealing still requires every planned lens captured. A moved candidate refuses the whole call as candidate_moved before any lens executes, and with no executor configured it reports executor_unavailable. Only valid while the review is capturing.',
      annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false },
      inputSchema: reviewExecutePlanInputSchema,
      outputSchema: reviewExecutePlanOutputSchema,
    },
    async ({ projectPath, reviewId, expectedRevision }) => {
      try {
        const result = await reviews.executePlan(resolve(projectPath ?? process.cwd()), reviewId, { expectedRevision });
        return success({ review: withRevision(result.review), lenses: result.lenses });
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    'review_relay_request',
    {
      description: 'Compose one relayed lens execution for the host agent: run the returned prompt with a host subagent, then submit its JSON result with review_relay_submit. This call stores nothing, bumps no revision and records no evidence. Only valid while the review is capturing and only for a lens in its frozen plan; a moved candidate is refused as candidate_moved and an over-budget prompt as context_budget_exceeded.',
      annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
      inputSchema: reviewRelayRequestInputSchema,
      outputSchema: reviewRelayRequestOutputSchema,
    },
    async ({ projectPath, reviewId, lens, expectedRevision }) => {
      try {
        return success({
          request: await reviews.relayRequest(resolve(projectPath ?? process.cwd()), reviewId, { lens, expectedRevision }),
        });
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    'review_relay_plan_request',
    {
      description: 'Compose one relayed lens prompt per planned lens for the host agent in a single call: run each returned prompt with a host subagent (parallelizable host-side), then submit each result separately with review_relay_submit. Each entry is { lens, ok: true, prompt } or { lens, ok: false, error } — one lens over budget never blocks the remaining lenses. This call stores nothing, bumps no revision and records no evidence. Only valid while the review is capturing; a moved candidate refuses the whole call as candidate_moved.',
      annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
      inputSchema: reviewRelayPlanRequestInputSchema,
      outputSchema: reviewRelayPlanRequestOutputSchema,
    },
    async ({ projectPath, reviewId, expectedRevision }) => {
      try {
        return success({
          request: await reviews.relayPlanRequest(resolve(projectPath ?? process.cwd()), reviewId, { expectedRevision }),
        });
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    'review_relay_submit',
    {
      description: 'Submit one relayed lens result the host agent produced from a review_relay_request prompt and admit it like review_execute: the whole result is validated first, the candidate hash is re-checked, and admission runs inside the lock with the submitted attestedBy. A malformed result is refused as malformed_result and a moved candidate as candidate_moved — either way nothing is stored. Only valid while the review is capturing and only for a lens in its frozen plan.',
      annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false },
      inputSchema: reviewRelaySubmitInputSchema,
      outputSchema: reviewOutputSchema,
    },
    async ({ projectPath, reviewId, lens, expectedRevision, attestedBy, findings }) => {
      try {
        return success({
          review: withRevision(
            await reviews.relaySubmit(resolve(projectPath ?? process.cwd()), reviewId, {
              lens,
              expectedRevision,
              attestedBy,
              findings,
            }),
          ),
        });
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    'review_relay_refute_request',
    {
      description: 'Compose the refutation prompt for one blocker finding for a host subagent, run the returned prompt with a host subagent (the refuter identity must differ from the capturer), then submit its result with review_relay_refute_submit. This call stores nothing, bumps no revision and records no evidence. Only valid while the review is capturing and only for an unrefuted blocker; a moved candidate is refused as candidate_moved and an over-budget prompt as context_budget_exceeded. The frozen candidate is materialized into a hash-verified probe tree; the prompt names its absolute path. If the subagent upholds the blocker, simply do not submit.',
      annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
      inputSchema: reviewRelayRefuteRequestInputSchema,
      outputSchema: reviewRelayRefuteRequestOutputSchema,
    },
    async ({ projectPath, reviewId, findingIndex, expectedRevision }) => {
      try {
        return success({
          request: await reviews.relayRefuteRequest(resolve(projectPath ?? process.cwd()), reviewId, {
            findingIndex,
            expectedRevision,
          }),
        });
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    'review_relay_refute_submit',
    {
      description: 'Submit one relayed refutation the host agent produced from a review_relay_refute_request prompt and admit it like review_refute: the candidate hash is re-checked, and admission runs inside the lock through the domain refutation rules (blocker-only, once, refuter differs from the capturer, frozen citation when claimed). A moved candidate is refused as candidate_moved — either way a refusal stores nothing. Only valid while the review is capturing. An optional reproduction claim (argv, exitCode, stdout) is replayed server-side in a fresh probe tree and admitted only on exit+stdout match; argv runs without a shell.',
      annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false },
      inputSchema: reviewRelayRefuteSubmitInputSchema,
      outputSchema: reviewOutputSchema,
    },
    async ({ projectPath, reviewId, findingIndex, by, reason, path, line, reproduction, expectedRevision }) => {
      try {
        return success({
          review: withRevision(
            await reviews.relayRefuteSubmit(resolve(projectPath ?? process.cwd()), reviewId, {
              findingIndex,
              by,
              reason,
              path,
              line,
              ...(reproduction !== undefined ? { reproduction } : {}),
              expectedRevision,
            }),
          ),
        });
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    'review_refute',
    {
      description: 'Refute one blocker finding while the review is capturing, with a frozen-snapshot citation (path/line) when claimed. Refuted blockers are excluded from the verdict. Only blocker findings can be refuted, at most once. The refuter must differ from the identity that captured the finding, because self-refutation is refused at admission.',
      annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false },
      inputSchema: reviewRefuteInputSchema,
      outputSchema: reviewOutputSchema,
    },
    async ({ projectPath, reviewId, findingIndex, by, reason, path, line, expectedRevision }) => {
      try {
        return success({
          review: withRevision(reviews.refute(resolve(projectPath ?? process.cwd()), reviewId, {
            findingIndex,
            by,
            reason,
            path,
            line,
            expectedRevision,
          })),
        });
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    'review_seal',
    {
      description: 'Seal a review: requires one finding per lens in the frozen plan (none for passive, one focus lens for medium defaulting to reliability, all four for high, or the agent-selected subset) and re-checks the diff fingerprint. Fails naming the missing lenses when incomplete, or as stale when the diff changed since capture. Any unrefuted blocker makes the verdict changes_requested, otherwise approved.',
      annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false },
      inputSchema: reviewSealInputSchema,
      outputSchema: reviewOutputSchema,
    },
    async ({ projectPath, reviewId, expectedRevision }) => {
      try {
        return success({ review: withRevision(await reviews.seal(resolve(projectPath ?? process.cwd()), reviewId, expectedRevision)) });
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    'review_correction_start',
    {
      description: 'Start the single bounded correction round on a sealed changes_requested review. There is one correction round only: a second round is rejected. Only blocker-cited frozen paths may change during the correction; other files must stay untouched.',
      annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false },
      inputSchema: reviewCorrectionStartInputSchema,
      outputSchema: reviewOutputSchema,
    },
    async ({ projectPath, reviewId, expectedRevision }) => {
      try {
        return success({ review: withRevision(await reviews.startCorrection(resolve(projectPath ?? process.cwd()), reviewId, expectedRevision)) });
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    'review_finding_addressed',
    {
      description: 'Mark one blocker finding as addressed during the correction round, attesting who fixed it (by). Only blocker findings can be addressed, each at most once. Only blocker-cited frozen paths may change during the correction.',
      annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false },
      inputSchema: reviewFindingAddressedInputSchema,
      outputSchema: reviewOutputSchema,
    },
    async ({ projectPath, reviewId, findingIndex, by, expectedRevision }) => {
      try {
        return success({
          review: withRevision(reviews.markAddressed(resolve(projectPath ?? process.cwd()), reviewId, { findingIndex, by, expectedRevision })),
        });
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    'review_correction_validate',
    {
      description: 'Validate the correction against the frozen manifest: every blocker must be addressed, only blocker-cited frozen paths may change, and every blocker-cited file must have changed. On success the review is re-verdicted (approved when all blockers are addressed) over the recaptured manifest. One correction round only.',
      annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false },
      inputSchema: reviewCorrectionValidateInputSchema,
      outputSchema: reviewOutputSchema,
    },
    async ({ projectPath, reviewId, expectedRevision }) => {
      try {
        return success({ review: withRevision(await reviews.validateCorrection(resolve(projectPath ?? process.cwd()), reviewId, expectedRevision)) });
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    'review_ack',
    {
      description: 'Acknowledge a sealed approved review (optional ackBy), burning its authority terminally: only an approved verdict can be acknowledged, and acknowledgement appends the final acknowledged evidence event. A changes_requested review cannot be acknowledged. This records the review outcome only; it does not fix code and does not transition any linked task.',
      annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false },
      inputSchema: reviewAckInputSchema,
      outputSchema: reviewOutputSchema,
    },
    async ({ projectPath, reviewId, by, expectedRevision }) => {
      try {
        return success({ review: withRevision(reviews.ack(resolve(projectPath ?? process.cwd()), reviewId, expectedRevision, by)) });
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    'review_abandon',
    {
      description: 'Abandon a stuck review (capturing, verdict_ready or correcting) with a required reason and optional by, releasing it terminally: the captured findings stay as history, but the review can no longer be sealed, corrected or acknowledged, and it never covers a diff. An acknowledged approved review can never be abandoned — its receipt is never touched.',
      annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false },
      inputSchema: reviewAbandonInputSchema,
      outputSchema: reviewOutputSchema,
    },
    async ({ projectPath, reviewId, reason, by, expectedRevision }) => {
      try {
        return success({ review: withRevision(reviews.abandon(resolve(projectPath ?? process.cwd()), reviewId, { reason, by, expectedRevision })) });
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    'review_invalidate',
    {
      description: 'Invalidate a pristine review with a required reason and optional by: pristine means still capturing, no findings captured and only the started evidence event, so nothing admitted is destroyed. Once a finding was captured the review is no longer pristine — use review_abandon instead. An acknowledged approved review can never be invalidated — its receipt is never touched.',
      annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false },
      inputSchema: reviewInvalidateInputSchema,
      outputSchema: reviewOutputSchema,
    },
    async ({ projectPath, reviewId, reason, by, expectedRevision }) => {
      try {
        return success({ review: withRevision(reviews.invalidate(resolve(projectPath ?? process.cwd()), reviewId, { reason, by, expectedRevision })) });
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    'review_get',
    {
      description: 'Fetch one review in full, including its findings. Read-only.',
      annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
      inputSchema: reviewGetInputSchema,
      outputSchema: reviewOutputSchema,
    },
    async ({ projectPath, reviewId }) => {
      try {
        return success({ review: withRevision(reviews.get(resolve(projectPath ?? process.cwd()), reviewId)) });
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    'review_list',
    {
      description: 'List review summaries, optionally filtered by status and/or taskId. Read-only.',
      annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
      inputSchema: reviewListInputSchema,
      outputSchema: reviewListOutputSchema,
    },
    async ({ projectPath, status, taskId }) => {
      try {
        return success({
          reviews: reviews.list(resolve(projectPath ?? process.cwd()), { status, taskId }),
        });
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    'skills_list',
    {
      description: 'List the served skill catalog (canonical package skills plus the project .agents/skills) with per-file sha256 digests and sizes. Read-only.',
      annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
      inputSchema: projectPathInput,
      outputSchema: skillsListOutputSchema,
    },
    async ({ projectPath }) => {
      try {
        return success({
          skills: skills.list(resolve(projectPath ?? process.cwd())),
          ttlMs: SKILLS_TTL_MS,
          cacheScope: 'public' as const,
        });
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    'skills_get',
    {
      description: 'Fetch one served skill catalog entry by name, including its file resources. Read-only.',
      annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
      inputSchema: skillsGetInputSchema,
      outputSchema: skillGetOutputSchema,
    },
    async ({ projectPath, name }) => {
      try {
        return success({ skill: skills.get(resolve(projectPath ?? process.cwd()), name) });
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    'context_get',
    {
      description: 'Report compact project context: initialization, open tasks, host setups, and served skills, plus a deterministic text rendering bounded by budgetChars (default 6000, hard cap 20000). Read-only; creates nothing.',
      annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
      inputSchema: contextGetInputSchema,
      outputSchema: contextOutputSchema,
    },
    async ({ projectPath, maxTasks, budgetChars }) => {
      try {
        const { context, text } = buildContext(store, catalogLoader, {
          projectRoot: resolve(projectPath ?? process.cwd()),
          maxTasks,
          budgetChars,
        });
        return success({ context, text });
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerPrompt(
    'workflow-start',
    {
      title: 'Start tracked workflow',
      description: 'Begin multi-step work as a gentle-mcp task with evidence-gated completion.',
      argsSchema: z.object({
        title: z.string().min(1).describe('Deliverable behavior in one short title'),
        requirement: z.string().optional().describe('Requirement id or quoted requirement text'),
      }),
    },
    ({ title, requirement }) => ({
      messages: [
        {
          role: 'user' as const,
          content: {
            type: 'text' as const,
            text: [
              `Start tracked work: ${title}${requirement ? ` (requirement: ${requirement})` : ''}.`,
              'Call task_create first (one task per deliverable behavior), transition it to in_progress, and check skills_list for the workflow skill when unsure about the state machine.',
              'Before marking done: attach evidence — a file item is required (changed artifact or a log file written into the project); command/note evidence alone never satisfies the gate.',
              'If blocked, transition to blocked with a reason instead of working around the blocker silently.',
            ].join('\n'),
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    'review-session',
    {
      title: 'Run a lite review',
      description: 'Review the current diff across the required lenses and seal a deterministic verdict.',
      argsSchema: z.object({
        focus: z.string().optional().describe('Optional focus: paths, risk area, or concern to emphasize'),
      }),
    },
    ({ focus }) => ({
      messages: [
        {
          role: 'user' as const,
          content: {
            type: 'text' as const,
            text: [
              `Run a gentle-mcp lite review${focus ? ` with focus: ${focus}` : ''}.`,
              'Call review_start first so the diff fingerprint is captured before any fixes.',
              'Then capture findings in separate passes per lens in the frozen plan (none for passive, one focus lens for medium defaulting to reliability, all four for high, or the agent-selected subset) citing concrete file:line evidence. A required lens with no findings still needs a capture to complete; record a suggestion-level pass note if needed.',
              'Seal the review: an unrefuted blocker yields changes_requested, anything else approved; refuted blockers are excluded — use review_refute while capturing to refute one. If sealing reports stale, the diff moved — start a NEW review, never edit captured findings.',
              'Acknowledge the review only after reading the verdict; acknowledging records the outcome and does not fix code.',
            ].join('\n'),
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    'context-brief',
    {
      title: 'Project context brief',
      description: 'Summarize open tasks, host setups, and available skills for this project.',
    },
    () => ({
      messages: [
        {
          role: 'user' as const,
          content: {
            type: 'text' as const,
            text: 'Call context_get and skills_list for this project, then summarize briefly: initialization state, open tasks (oldest first), any open reviews, host setups present, and which served skills are relevant to the work ahead. Do not change anything.',
          },
        },
      ],
    }),
  );

  // SEP-2640 skills extension: registers the skill://{+path} resource
  // template, the skills/list + skills/get protocol methods, and the
  // io.modelcontextprotocol/skills capability, all served by the same
  // catalog loader as the tools above. Must attach before connecting.
  new SkillsExtension({
    source: createSkillSource(catalogLoader),
    cacheHint: { ttlMs: SKILLS_TTL_MS, cacheScope: 'public' },
  }).attach(server);

  return server;
}
