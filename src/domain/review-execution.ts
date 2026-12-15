import type { Finding, FindingSeverity, FrozenFile, ReviewLens } from './review.js';

/**
 * The composed prompt budget: the instruction, the frozen manifest and the
 * patch must fit in 4 MiB of UTF-8 bytes. An over-budget prompt is refused
 * before anything runs it - the evidence is never truncated, so a reviewer
 * that cannot see the whole candidate must fail loudly instead of reviewing
 * half of it. The command adapter re-exports this constant for its existing
 * callers; the budget itself lives in the domain beside the composers.
 */
export const MAX_PROMPT_BYTES = 4 * 1024 * 1024;

/**
 * The closed set of refusals one lens execution can produce. Every one of
 * them stores nothing: a refusal is decided before any finding is admitted.
 * `executor_unavailable`, `executor_timeout` and `context_budget_exceeded`
 * come from the adapter; `candidate_moved` and `lens_not_planned` from the
 * service; `malformed_result` from this module's validator.
 */
export const EXECUTION_REFUSALS = [
  'executor_unavailable',
  'executor_timeout',
  'context_budget_exceeded',
  'malformed_result',
  'candidate_moved',
  'lens_not_planned',
] as const;

export type ExecutionRefusal = (typeof EXECUTION_REFUSALS)[number];

/**
 * A typed refusal from lens execution. The message carries the code as its
 * prefix (`candidate_moved: ...`) so a caller that only forwards `message`
 * - the MCP failure envelope - still names the refusal.
 */
export class LensExecutionRefusedError extends Error {
  readonly code: ExecutionRefusal;

  constructor(code: ExecutionRefusal, message: string) {
    super(`${code}: ${message}`);
    this.name = 'LensExecutionRefusedError';
    this.code = code;
  }
}

/**
 * One finding as the executor reported it and as this validator accepts it.
 * Structurally identical to the port's `ExecutedFinding`; it is declared here
 * so the domain stays importable without the port (a domain file may only
 * import node: builtins and sibling domain files).
 */
export interface ValidatedExecutedFinding {
  readonly lens: ReviewLens;
  readonly severity: FindingSeverity;
  readonly path?: string;
  readonly line?: number;
  readonly message: string;
}

export interface ExecutedResultAccepted {
  readonly ok: true;
  readonly attestedBy: string;
  readonly findings: readonly ValidatedExecutedFinding[];
}

export interface ExecutedResultRefused {
  readonly ok: false;
  readonly code: 'malformed_result';
  readonly reason: string;
}

export type ExecutedResultValidation = ExecutedResultAccepted | ExecutedResultRefused;

/**
 * Everything the prompt composer needs to build one lens prompt: structurally
 * identical to the port's `LensExecutionRequest`, declared here so the domain
 * stays importable without the port (a domain file may only import node:
 * builtins and sibling domain files).
 */
export interface LensPromptRequest {
  readonly reviewId: string;
  readonly lens: ReviewLens;
  readonly baseRef: string;
  readonly diffSha256: string;
  readonly patch: string;
  readonly frozenFiles: readonly FrozenFile[];
}

/**
 * One paragraph per lens, taken verbatim from `skills/review/references/lenses.md`
 * (the bullets of each lens joined into a paragraph). The executor receives
 * the paragraph of the lens it was asked for, so the checklist lives in the
 * skill file and only this copy travels with the prompt.
 */
const LENS_INSTRUCTIONS: Record<ReviewLens, string> = {
  risk:
    'What can break if this ships as-is: data loss, security exposure, irreversible side effects, surprising cost. ' +
    'Boundaries touched for the first time, new external inputs, new persisted state. ' +
    'Anything that would be hard or impossible to undo after merge.',
  readability:
    'Can the next reader tell what changed and why without archaeology? ' +
    "Names, structure and comments match the surrounding code's conventions. " +
    'Dead code, commented-out blocks, or mystery flags left behind.',
  reliability:
    'Error paths: what happens on failure, timeout, partial write, empty input? ' +
    'Concurrent or repeated runs: idempotent where it must be, loud where it must not silently succeed. ' +
    'Tests actually cover the new behavior, including the failure edge.',
  resilience:
    'Degradation: when a dependency or input is unavailable, does the change fail safe, retry boundedly, or cascade? ' +
    'Limits and caps on unbounded work (loops, retries, file sizes, memory). ' +
    'Observability: would we notice, from logs or state, that this broke?',
};

function manifestText(frozenFiles: readonly FrozenFile[]): string {
  if (frozenFiles.length === 0) return '(no frozen files)';
  return frozenFiles
    .map(
      (file) =>
        `- ${file.path} sha256=${file.sha256} size=${file.size} lines=${file.lineCount}` +
        `${file.deleted === true ? ' (deleted)' : ''}${file.binary === true ? ' (binary)' : ''}`,
    )
    .join('\n');
}

/**
 * Compose the one prompt one lens receives: the lens instruction, the frozen
 * candidate (review id, base, diff hash, manifest) and the patch, followed by
 * the exact output contract. Deterministic for a given request, so the same
 * frozen candidate always composes the same bytes.
 */
export function composeLensPrompt(request: LensPromptRequest): string {
  const instruction = LENS_INSTRUCTIONS[request.lens];
  if (instruction === undefined) {
    throw new Error(`unknown review lens: ${String(request.lens)}`);
  }
  return [
    `You are executing one review lens: ${request.lens}.`,
    instruction,
    `Review this frozen candidate: review ${request.reviewId}, base ${request.baseRef.length > 0 ? request.baseRef : '(unborn HEAD)'}, diff ${request.diffSha256}.`,
    `Frozen manifest:\n${manifestText(request.frozenFiles)}`,
    `Patch:\n${request.patch}`,
    'Respond with one JSON object on stdout and nothing else:',
    `{"findings":[{"lens":"${request.lens}","severity":"blocker|warning|suggestion","path":"relative/path","line":1,"message":"..."}]}`,
    'Omit path and line when the finding is not tied to one file.',
    'A lens that found nothing is never silence: report exactly one suggestion finding whose message begins with "clean:" and states that this lens found nothing, because the review seals on one finding per planned lens.',
  ].join('\n\n');
}

/**
 * Everything the refutation prompt composer needs: structurally identical to
 * the relay request the service assembles, declared here so the domain stays
 * importable without the port.
 */
export interface RefutationPromptRequest {
  readonly reviewId: string;
  readonly findingIndex: number;
  readonly baseRef: string;
  readonly diffSha256: string;
  readonly patch: string;
  readonly frozenFiles: readonly FrozenFile[];
  readonly finding: Finding;
  /**
   * The absolute probe tree materialized from the frozen candidate (ADR
   * 0034). When present, the prompt points the refuter at that tree; when
   * absent, the composed prompt is byte-identical to the pre-probe form.
   */
  readonly probeDir?: string;
}

/**
 * Compose the one prompt one refuter receives: the blocker finding under
 * refutation (lens, severity, path and line when present, message and the
 * capturer's attestedBy), the independence instruction, the frozen candidate
 * (review id, base, diff hash, manifest) and the patch, followed by the exact
 * output contract. Deterministic for a given request, so the same frozen
 * candidate and finding always compose the same bytes.
 */
export function composeRefutationPrompt(request: RefutationPromptRequest): string {
  const { finding } = request;
  const capturer = finding.attestedBy ?? '(unknown)';
  const findingLines = [
    `- lens: ${finding.lens}`,
    `- severity: ${finding.severity}`,
    ...(finding.path !== undefined ? [`- path: ${finding.path}`] : []),
    ...(finding.line !== undefined ? [`- line: ${finding.line}`] : []),
    `- message: ${finding.message}`,
    `- captured by (attestedBy): ${capturer}`,
  ];
  const sections = [
    `You are refuting one blocker finding (index ${request.findingIndex}) on a frozen review candidate. Decide whether this blocker holds against the frozen evidence.`,
    `Blocker finding:\n${findingLines.join('\n')}`,
    `Refuter independence: your identity as the refuter must not be the capturer. The "by" identity you submit must never be ${capturer} - the identity that captured this finding cannot refute it, and the server refuses self-refutation.`,
    `Review this frozen candidate: review ${request.reviewId}, base ${request.baseRef.length > 0 ? request.baseRef : '(unborn HEAD)'}, diff ${request.diffSha256}.`,
    `Frozen manifest:\n${manifestText(request.frozenFiles)}`,
    `Patch:\n${request.patch}`,
    ...(request.probeDir !== undefined && request.probeDir.length > 0
      ? [
          `Probe tree: ${request.probeDir}\n` +
            'The frozen candidate has been materialized into the probe tree above, byte-for-byte against the frozen manifest. ' +
            'Reproduce the blocker by running commands inside that tree, and cite path:line from the probe tree when you refute it.',
        ]
      : []),
    'Respond with one JSON object on stdout and nothing else:',
    '{"by":"<refuter identity>","reason":"...","path":"optional relative frozen path","line":1}',
    'Omit path and line when your refutation does not cite one frozen file.',
    'Or respond with exactly {"upheld":true} if the blocker holds: an upheld blocker is not refuted, and no refutation is submitted for it.',
    'To submit verified reproduction, include "reproduction": {"argv": [...], "exitCode": 0, "stdout": "<exact stdout, keep it small>"} in your submission: ' +
      'the argv is executed without a shell inside a fresh verified probe tree, and the refutation is admitted only if the replay exit code and stdout match the claim after probe-path normalization. ' +
      'Prefer relative paths in command output.',
  ].join('\n\n');
  return sections;
}

/** Message bound, matching the finding admission rule in review.ts. */
const MESSAGE_MAX_CHARS = 2000;
/** Attested identity bound, matching the finding admission rule in review.ts. */
const ATTESTED_BY_MAX_CHARS = 200;

// The severity set is owned by review.ts (declared once, there). It is
// duplicated as a literal here because review.ts is executed directly as
// TypeScript by the src-level tests and a value import of a sibling module
// cannot be resolved by Node's type stripping (only type-only imports are
// erased). A domain test pins this copy to the domain union.
const EXECUTED_SEVERITIES: readonly FindingSeverity[] = ['blocker', 'warning', 'suggestion'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function refusal(reason: string): ExecutedResultRefused {
  return { ok: false, code: 'malformed_result', reason };
}

/**
 * Validate one executor result for the requested lens, purely: every finding
 * must carry exactly that lens, a known severity, a trimmed message of 1..2000
 * characters, a relative path with no backslash and no `..` segment, and an
 * integer line >= 1 when present. The first violation is returned as a typed
 * `malformed_result` refusal, so the service can refuse the whole result and
 * admit nothing. Accepted findings are normalized (message and path trimmed)
 * and structurally match the port's `ExecutedFinding`.
 */
export function validateExecutedResult(result: unknown, lens: ReviewLens): ExecutedResultValidation {
  if (!isRecord(result)) return refusal('executor result must be an object with attestedBy and findings');
  if (typeof result.attestedBy !== 'string') {
    return refusal('executor result attestedBy must be a string');
  }
  const attestedBy = result.attestedBy.trim();
  if (attestedBy.length === 0 || attestedBy.length > ATTESTED_BY_MAX_CHARS) {
    return refusal(`executor result attestedBy must be 1..${ATTESTED_BY_MAX_CHARS} trimmed characters`);
  }
  if (!Array.isArray(result.findings)) return refusal('executor result findings must be an array');
  if (result.findings.length === 0) {
    return refusal(
      'an execution must report at least one finding: a lens that found nothing reports one suggestion saying so, because a review seals on one finding per lens',
    );
  }
  const findings: ValidatedExecutedFinding[] = [];
  for (let index = 0; index < result.findings.length; index += 1) {
    const at = `findings[${index}]`;
    const finding: unknown = result.findings[index];
    if (!isRecord(finding)) return refusal(`${at} must be an object`);
    if (finding.lens !== lens) {
      return refusal(`${at}.lens must be the requested lens "${lens}", got ${JSON.stringify(finding.lens)}`);
    }
    if (!EXECUTED_SEVERITIES.includes(finding.severity as FindingSeverity)) {
      return refusal(`${at}.severity must be one of ${EXECUTED_SEVERITIES.join(', ')}, got ${JSON.stringify(finding.severity)}`);
    }
    if (typeof finding.message !== 'string') {
      return refusal(`${at}.message must be a string`);
    }
    const message = finding.message.trim();
    if (message.length < 1 || message.length > MESSAGE_MAX_CHARS) {
      return refusal(`${at}.message must be 1..${MESSAGE_MAX_CHARS} trimmed characters`);
    }
    let path: string | undefined;
    if (finding.path !== undefined) {
      if (
        typeof finding.path !== 'string' ||
        finding.path.trim().length === 0 ||
        finding.path.trim().startsWith('/') ||
        finding.path.includes('\\') ||
        finding.path.split('/').includes('..')
      ) {
        return refusal(`${at}.path must be a relative path with no leading /, no backslash and no .. segments`);
      }
      path = finding.path.trim();
    }
    let line: number | undefined;
    if (finding.line !== undefined) {
      if (typeof finding.line !== 'number' || !Number.isInteger(finding.line) || finding.line < 1) {
        return refusal(`${at}.line must be an integer >= 1`);
      }
      line = finding.line;
    }
    findings.push({
      lens,
      severity: finding.severity as FindingSeverity,
      ...(path !== undefined ? { path } : {}),
      ...(line !== undefined ? { line } : {}),
      message,
    });
  }
  return { ok: true, attestedBy, findings };
}
