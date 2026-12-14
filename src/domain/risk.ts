/**
 * Risk assessment of a frozen review candidate: a pure, reasons-first
 * classifier over the changed-file manifest. The tier decides which review
 * lenses are required, and the reasons are the explanation a human reads.
 *
 * This module owns the lens union and its per-tier plan: `review.ts` imports
 * the assessment types and aliases `ReviewLens = RiskLens`, never the other
 * way around, so there is no domain cycle.
 */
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

/** The lens plan a tier requires: none, risk only, or all four in canonical order. */
export function requiredLensesForTier(tier: RiskTier): RiskLens[] {
  if (tier === 'passive') return [];
  if (tier === 'medium') return ['risk'];
  return [...RISK_LENSES];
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
