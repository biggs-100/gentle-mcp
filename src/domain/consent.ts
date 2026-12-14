import type { RiskAssessment, RiskLens } from './risk.js';

/**
 * The consent envelope for one review candidate: the human's decision is
 * bound to the exact diff it was made about, never to a bare boolean. A
 * boolean can be granted without ever relaying the envelope to the human;
 * naming the diff hash forces the decision to name the reviewed bytes, and
 * makes stale consent impossible by construction.
 */
export interface ConsentRequest {
  required: true;
  tier: 'medium' | 'high';
  reasons: readonly string[];
  requiredLenses: readonly RiskLens[];
  diffSha256: string;
  offPath: string;
}

const OFF_PATH = 'leave this candidate unreviewed';

/**
 * Build the envelope a medium/high candidate must answer. Passive candidates
 * need no consent, so they get no envelope at all.
 */
export function consentRequest(
  assessment: Pick<RiskAssessment, 'tier' | 'reasons' | 'requiredLenses'>,
  diffSha256: string,
): ConsentRequest | undefined {
  if (assessment.tier === 'passive') return undefined;
  return {
    required: true,
    tier: assessment.tier,
    reasons: [...assessment.reasons],
    requiredLenses: [...assessment.requiredLenses],
    diffSha256,
    offPath: OFF_PATH,
  };
}

export type ConsentDecision =
  | { ok: true }
  | { ok: false; reason: 'missing' | 'stale'; request: ConsentRequest };

/**
 * Decide whether the consent the caller sent answers THIS candidate. A passive
 * candidate is always ok. Otherwise the consent must be an object naming the
 * exact current diff: a different hash is stale, and anything else (a boolean,
 * null, a string, an array, an object without a hash) is missing.
 */
export function checkConsent(
  assessment: Pick<RiskAssessment, 'tier' | 'reasons' | 'requiredLenses'>,
  diffSha256: string,
  consent: unknown,
): ConsentDecision {
  const request = consentRequest(assessment, diffSha256);
  if (request === undefined) return { ok: true };
  if (typeof consent === 'object' && consent !== null && !Array.isArray(consent)) {
    const named = (consent as { diffSha256?: unknown }).diffSha256;
    if (typeof named === 'string') {
      return named === diffSha256 ? { ok: true } : { ok: false, reason: 'stale', request };
    }
  }
  return { ok: false, reason: 'missing', request };
}

/**
 * The refusal a candidate without valid consent raises. It carries the full
 * envelope so the server can return it as structuredContent: over MCP there is
 * no blocking prompt, so the envelope is the only artifact the host can put in
 * front of the human.
 */
export class ConsentRequiredError extends Error {
  readonly request: ConsentRequest;

  constructor(request: ConsentRequest, reason: 'missing' | 'stale') {
    super(
      reason === 'stale'
        ? `consent names a different candidate: the diff changed since it was assessed (current ${request.diffSha256}) - call review_assess again and confirm the current envelope`
        : `review risk is ${request.tier} (${request.reasons.join(', ')}): confirm this exact candidate by calling review_start with consent: { diffSha256: "${request.diffSha256}" } (required lenses: ${request.requiredLenses.join(', ')}), or ${request.offPath}`,
    );
    this.name = 'ConsentRequiredError';
    this.request = request;
  }
}
