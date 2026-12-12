import type { Profile, SkillLevel } from "../schemas/profile.ts";
import type {
  Criterion,
  GapReport,
  LlmCandidate,
  Recommendation,
  RejectedCandidate,
  ScoreAdjustment,
  Scores,
} from "../schemas/recommendation.ts";
import { textSimilarity, unique } from "../utils/text.ts";
import { PLANNING_TARGET_FRACTION, checkCandidatePlan } from "./plan.ts";
import {
  DUPLICATE_SIMILARITY,
  MAX_CORE_FEATURES,
  MIN_HOURS_PER_CORE_FEATURE,
  MIN_WEIGHTED_SCORE,
  findHiringProbabilityClaims,
  findUnsupportedSkillClaims,
  isNearDuplicateTitle,
  weightedScore,
} from "./rules.ts";

export interface RankingContext {
  profile: Profile;
  gaps: GapReport[];
  jobIds: string[];
  experienceBand: SkillLevel;
  budgetHours: number;
}

export type CandidateEvaluation =
  | { accepted: true; recommendation: Omit<Recommendation, "rank"> }
  | { accepted: false; rejected: RejectedCandidate };

export const LEVEL: Record<SkillLevel, number> = { beginner: 0, intermediate: 1, advanced: 2 };
export const BUDGET_KEYWORDS = /\b(budget|cost|free|cheap|paid|money|afford)/i;
/** Minimum length of `additional_scope` for an extension of an existing project to count as meaningful. */
export const MIN_ADDITIONAL_SCOPE_CHARS = 40;

export function candidateText(c: LlmCandidate): string {
  return [
    c.title,
    c.summary,
    c.why_recommended,
    c.score_rationale,
    ...c.core_features,
    ...c.scope_boundaries,
    ...c.stretch_features,
    ...c.tradeoffs,
    ...c.milestones.map((m) => `${m.title} ${m.description}`),
    ...c.portfolio_deliverables.map((d) => `${d.deliverable} ${d.how_to_verify}`),
    ...(c.first_task ? [c.first_task.title, c.first_task.done_when, ...c.first_task.prerequisites] : []),
  ].join("\n");
}

/** Applies the rejection rules and score penalties to one candidate. Pure and deterministic. */
export function evaluateCandidate(c: LlmCandidate, ctx: RankingContext): CandidateEvaluation {
  const reasons: string[] = [];
  const warnings: string[] = [];
  const scores: Scores = { ...c.proposed_scores };
  const adjustments: ScoreAdjustment[] = [];
  const lower = (criterion: Criterion, to: number, reason: string) => {
    const from = scores[criterion];
    const target = Math.max(1, Math.min(5, to));
    if (target < from) {
      scores[criterion] = target;
      adjustments.push({ criterion, from, to: target, reason });
    }
  };

  // --- References: gaps and jobs must exist and be traceable ---------------------------
  const gapById = new Map(ctx.gaps.map((g) => [g.id, g]));
  const unknownGaps = c.targeted_gap_ids.filter((g) => !gapById.has(g));
  const gapIds = unique(c.targeted_gap_ids.filter((g) => gapById.has(g)));
  if (unknownGaps.length > 0) warnings.push(`Ignored unknown gap id(s): ${unknownGaps.join(", ")}.`);
  if (gapIds.length === 0) reasons.push("does not address any identified gap");

  const traceableJobs = new Set(gapIds.flatMap((g) => gapById.get(g)!.relevant_job_ids));
  const unknownJobs = c.supporting_job_ids.filter((j) => !ctx.jobIds.includes(j));
  if (unknownJobs.length > 0) warnings.push(`Ignored unknown job id(s): ${unknownJobs.join(", ")}.`);
  const knownJobs = unique(c.supporting_job_ids.filter((j) => ctx.jobIds.includes(j)));
  const untraced = knownJobs.filter((j) => !traceableJobs.has(j));
  const jobIds = knownJobs.filter((j) => traceableJobs.has(j));
  if (untraced.length > 0) {
    warnings.push(`Removed job id(s) not traceable through the targeted gaps: ${untraced.join(", ")}.`);
    lower("job_relevance", scores.job_relevance - 1, "claimed job relevance not fully traceable to targeted gaps");
  }
  if (gapIds.length > 0 && jobIds.length === 0) reasons.push("unsupported job relevance: no cited job is traceable through its targeted gaps");

  // --- Ready-to-start plan: core hours, budget, buffer, stretch, first task (see plan.ts) ----
  const planCheck = checkCandidatePlan(c, ctx.budgetHours);
  reasons.push(...planCheck.reasons);
  warnings.push(...planCheck.warnings);
  if (planCheck.aboveTarget) {
    lower("feasibility", 3, `core plan above the ${Math.round(PLANNING_TARGET_FRACTION * 100)}% planning target (little buffer)`);
  }
  if (planCheck.missingWorkTypes.length > 0) {
    lower("feasibility", scores.feasibility - 1, "core milestones omit setup/testing/documentation/demo work");
  }
  // Core hours are the milestone total computed by code.
  const hours = planCheck.plan?.core_hours ?? c.estimated_hours;

  // --- Scope realism -----------------------------------------------------------------------
  if (c.core_features.length > MAX_CORE_FEATURES) {
    reasons.push(`unrealistic scope: ${c.core_features.length} core features (max ${MAX_CORE_FEATURES})`);
  } else if (hours > 0 && hours / c.core_features.length < MIN_HOURS_PER_CORE_FEATURE) {
    warnings.push(`Core scope looks large for the estimate (${c.core_features.length} core features in ${hours}h).`);
    lower("feasibility", 2, "core scope unrealistic for the hour estimate");
  }

  // --- Complexity vs. experience -----------------------------------------------------------
  const stretch = LEVEL[c.difficulty] - LEVEL[ctx.experienceBand];
  if (stretch >= 2) {
    reasons.push(`excessive complexity: ${c.difficulty} project for a profile with ${ctx.experienceBand}-level self-reported experience`);
  } else if (stretch === 1) {
    warnings.push(`Difficulty (${c.difficulty}) is one level above the self-reported experience band (${ctx.experienceBand}).`);
    lower("feasibility", scores.feasibility - 1, "difficulty one level above experience band");
  }

  // --- Duplication of existing projects ----------------------------------------------------
  const declared = c.overlap_with_existing_project.project_name;
  const scope = c.overlap_with_existing_project.additional_scope?.trim() ?? "";
  for (const p of ctx.profile.existing_projects) {
    const declaredMatch = declared !== null && declared.trim().toLowerCase() === p.name.toLowerCase();
    const similar = textSimilarity(c.title, p.name) >= DUPLICATE_SIMILARITY;
    if ((declaredMatch || similar) && scope.length < MIN_ADDITIONAL_SCOPE_CHARS) {
      reasons.push(`duplicates existing project "${p.name}" without meaningful additional scope`);
    } else if (declaredMatch || similar) {
      warnings.push(`Extends existing project "${p.name}": ${scope}`);
    }
  }

  // --- Observable deliverables --------------------------------------------------------------
  const observable = c.portfolio_deliverables.filter((d) => d.deliverable.trim() && d.how_to_verify.trim());
  if (observable.length === 0) reasons.push("no observable or testable portfolio deliverable");

  // --- Budget constraints --------------------------------------------------------------------
  if (c.requires_paid_services && ctx.profile.constraints.some((k) => BUDGET_KEYWORDS.test(k))) {
    warnings.push("Requires paid services, but the profile lists a budget constraint.");
    lower("feasibility", scores.feasibility - 1, "requires paid services despite budget constraint");
  }

  // --- Language checks -----------------------------------------------------------------------
  const text = candidateText(c);
  const claims = findUnsupportedSkillClaims(text);
  if (claims.length > 0) reasons.push(`presents self-reported skills as verified ("${claims[0]}")`);
  const odds = findHiringProbabilityClaims(text);
  if (odds.length > 0) reasons.push(`states hiring probabilities or guarantees ("${odds[0]}")`);

  if (reasons.length > 0 || planCheck.plan === null || c.first_task === null) {
    const all = reasons.length > 0 ? reasons : ["no usable core plan"];
    return { accepted: false, rejected: { candidate_id: c.id, title: c.title, reasons: all } };
  }

  const score = weightedScore(scores);
  if (score < MIN_WEIGHTED_SCORE) {
    return {
      accepted: false,
      rejected: { candidate_id: c.id, title: c.title, reasons: [`weighted score ${score} below minimum ${MIN_WEIGHTED_SCORE}`] },
    };
  }

  return {
    accepted: true,
    recommendation: {
      candidate_id: c.id,
      title: c.title,
      summary: c.summary,
      why_recommended: c.why_recommended,
      targeted_gap_ids: gapIds,
      supporting_job_ids: jobIds,
      matched_interests: c.matched_interests,
      technologies: c.technologies,
      estimated_hours: hours,
      difficulty: c.difficulty,
      core_features: c.core_features,
      scope_boundaries: c.scope_boundaries.filter((b) => b.trim() !== ""),
      stretch_features: c.stretch_features,
      // Ids are trimmed once here so the report's references match exactly.
      milestones: c.milestones.map((m) => ({ ...m, id: m.id.trim() })),
      first_task: { ...c.first_task, milestone_id: c.first_task.milestone_id.trim() },
      plan: planCheck.plan,
      portfolio_deliverables: observable,
      tradeoffs: c.tradeoffs,
      proposed_scores: c.proposed_scores,
      score_adjustments: adjustments,
      scores,
      weighted_score: score,
      score_rationale: c.score_rationale,
      feasibility_warnings: warnings,
    },
  };
}

export interface RankingResult {
  recommendations: Recommendation[];
  rejected: RejectedCandidate[];
  warnings: string[];
}

/**
 * Evaluates all candidates, sorts deterministically and selects up to `limit` mutually
 * distinct recommendations. Never pads the list to reach `limit`.
 */
export function rankCandidates(candidates: LlmCandidate[], ctx: RankingContext, limit = 3): RankingResult {
  const rejected: RejectedCandidate[] = [];
  const accepted: Omit<Recommendation, "rank">[] = [];
  const warnings: string[] = [];
  const seenIds = new Set<string>();

  if (candidates.length < 5) {
    warnings.push(`The model generated ${candidates.length} candidate(s); 5-7 were requested.`);
  }

  for (const c of candidates) {
    if (seenIds.has(c.id)) {
      rejected.push({ candidate_id: c.id, title: c.title, reasons: ["duplicate candidate id"] });
      continue;
    }
    seenIds.add(c.id);
    const result = evaluateCandidate(c, ctx);
    if (result.accepted) accepted.push(result.recommendation);
    else rejected.push(result.rejected);
  }

  accepted.sort(
    (a, b) =>
      b.weighted_score - a.weighted_score ||
      b.scores.feasibility - a.scores.feasibility ||
      b.scores.job_relevance - a.scores.job_relevance ||
      a.candidate_id.localeCompare(b.candidate_id, "en", { numeric: true }),
  );

  const selected: Omit<Recommendation, "rank">[] = [];
  for (const rec of accepted) {
    const dup = selected.find((s) => isNearDuplicateTitle(s.title, rec.title));
    if (dup) {
      rejected.push({
        candidate_id: rec.candidate_id,
        title: rec.title,
        reasons: [`near-duplicate of higher-ranked recommendation "${dup.title}"`],
      });
      continue;
    }
    if (selected.length < limit) {
      selected.push(rec);
    } else {
      rejected.push({
        candidate_id: rec.candidate_id,
        title: rec.title,
        reasons: [`passed validation but ranked below the top ${limit} (weighted score ${rec.weighted_score})`],
      });
    }
  }

  if (selected.length < limit) {
    warnings.push(
      `Only ${selected.length} candidate(s) passed validation, so fewer than ${limit} recommendations are returned. ` +
        "See rejected_candidates for reasons. No recommendations were fabricated to fill the list.",
    );
  }

  return { recommendations: selected.map((r, i) => ({ rank: i + 1, ...r })), rejected, warnings };
}
