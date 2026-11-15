import { CRITERIA, type Criterion, type Scores } from "../schemas/recommendation.ts";
import { textSimilarity } from "../utils/text.ts";

/** Rubric weights in percent. Must sum to 100. */
export const WEIGHTS: Readonly<Record<Criterion, number>> = {
  job_relevance: 30,
  personalization: 25,
  feasibility: 20,
  technical_depth: 15,
  actionability: 10,
};

/** Candidates below this weighted score are not recommended. */
export const MIN_WEIGHTED_SCORE = 2.5;
/** Title similarity (token Jaccard) at or above which two projects count as near-duplicates. */
export const DUPLICATE_SIMILARITY = 0.5;
/** Fraction of the total time budget above which a project is flagged as "tight". */
export const TIGHT_BUDGET_FRACTION = 0.85;
/** Minimum hours per core feature before the scope is flagged as unrealistic. */
export const MIN_HOURS_PER_CORE_FEATURE = 2.5;
export const MAX_CORE_FEATURES = 8;

/**
 * Deterministic weighted score: integer arithmetic on percent weights, rounded to 2 decimals.
 * The LLM never supplies this number.
 */
export function weightedScore(scores: Scores): number {
  let total = 0;
  for (const c of CRITERIA) total += WEIGHTS[c] * scores[c];
  return Math.round(total) / 100;
}

const NEGATION_BEFORE = /\b(not|no|never|un|isn'?t|aren'?t|without|cannot|can'?t|won'?t|doesn'?t|don'?t)\b[^.]{0,25}$/i;

function findMatches(text: string, patterns: RegExp[]): string[] {
  const hits: string[] = [];
  for (const pattern of patterns) {
    const re = new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`);
    for (const m of text.matchAll(re)) {
      const before = text.slice(Math.max(0, (m.index ?? 0) - 40), m.index ?? 0);
      if (NEGATION_BEFORE.test(before)) continue;
      hits.push(m[0]);
    }
  }
  return hits;
}

const VERIFIED_SKILL_PATTERNS = [
  /\b(verified|proven|confirmed|certified)\s+(skills?|expertise|experience|proficiency|mastery|abilit(?:y|ies)|competenc(?:e|y|ies))\b/i,
  /\byou(?:'ve| have)?\s+(?:already\s+)?mastered\b/i,
  /\b(?:your|their|the student's|the developer's)\s+mastery\b/i,
  /\b(?:already|clearly)\s+(?:an?\s+)?expert\b/i,
];

const HIRING_PROBABILITY_PATTERNS = [
  /\b\d{1,3}(?:\.\d+)?\s*%\s*(?:higher\s+|more\s+|better\s+|greater\s+)?(?:chance|probability|likelihood|likely|odds)\b/i,
  /\b(?:chance|probability|likelihood|odds)\s+of\s+(?:getting\s+|being\s+|landing\s+|receiving\s+)?(?:hired|an?\s+(?:offer|interview|job))/i,
  /\bguarantee[sd]?\b[^.]{0,40}\b(?:job|interview|offer|hired)\b/i,
  /\b(?:will|would)\s+(?:get|land)\s+you\s+(?:an?\s+|the\s+)?(?:job|interview|offer)\b/i,
  /\b\d+(?:\.\d+)?\s*x\s+more\s+(?:likely|interviews|offers)\b/i,
];

/** Phrases that present self-reported skills as verified or mastered. */
export function findUnsupportedSkillClaims(text: string): string[] {
  return findMatches(text, VERIFIED_SKILL_PATTERNS);
}

/** Phrases that state hiring probabilities, guarantees or similar fake precision. */
export function findHiringProbabilityClaims(text: string): string[] {
  return findMatches(text, HIRING_PROBABILITY_PATTERNS);
}

export function isNearDuplicateTitle(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase() || textSimilarity(a, b) >= DUPLICATE_SIMILARITY;
}
