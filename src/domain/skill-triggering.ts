/**
 * Pure offline skill-routing proxy: weighted token overlap between a user
 * prompt and a catalog entry's name/description. This is NOT a live-model
 * eval — it only checks that descriptions route plausible prompts to the
 * intended skill deterministically (see evals/skill-triggering.json).
 */

import type { SkillEntry } from './skill-registry.js';

export const STOPWORDS: ReadonlySet<string> = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'when', 'what', 'how',
  'before', 'after', 'from', 'into', 'you', 'your', 'are', 'can',
  'should', 'will', 'than', 'then', 'them', 'they',
]);

/** Minimum top score for a match; below it the prompt routes nowhere. */
export const SKILL_MATCH_THRESHOLD = 2;

const NAME_WEIGHT = 3;
const DESCRIPTION_WEIGHT = 1;

export interface SkillMatch {
  name: string;
  score: number;
}

function tokenize(text: string): Set<string> {
  const tokens = text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  const out = new Set<string>();
  for (const token of tokens) {
    if (token.length < 3 || STOPWORDS.has(token)) continue;
    out.add(token);
  }
  return out;
}

/**
 * Weighted overlap of the prompt's distinct tokens against one entry:
 * a token found in the skill name counts ×3, in the description ×1
 * (a token in both counts both weights).
 */
export function scoreSkill(prompt: string, entry: Pick<SkillEntry, 'name' | 'description'>): number {
  const promptTokens = tokenize(prompt);
  const nameTokens = tokenize(entry.name);
  const descriptionTokens = tokenize(entry.description);
  let score = 0;
  for (const token of promptTokens) {
    if (nameTokens.has(token)) score += NAME_WEIGHT;
    if (descriptionTokens.has(token)) score += DESCRIPTION_WEIGHT;
  }
  return score;
}

/**
 * Top-scoring entry for a prompt, or null when the top score is below
 * SKILL_MATCH_THRESHOLD or tied between entries — ambiguity is a miss,
 * not a guess.
 */
export function matchSkill(
  prompt: string,
  entries: readonly Pick<SkillEntry, 'name' | 'description'>[],
): SkillMatch | null {
  let top: SkillMatch | null = null;
  let tied = false;
  for (const entry of entries) {
    const score = scoreSkill(prompt, entry);
    if (top === null || score > top.score) {
      top = { name: entry.name, score };
      tied = false;
    } else if (score === top.score) {
      tied = true;
    }
  }
  if (top === null || tied || top.score < SKILL_MATCH_THRESHOLD) return null;
  return top;
}
