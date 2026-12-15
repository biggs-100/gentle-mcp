import type { FindingSeverity, ReviewLens } from './review.js';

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
