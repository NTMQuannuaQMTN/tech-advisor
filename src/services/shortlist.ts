/**
 * Shortlist workflow: job analysis → compact profile analysis → a PROVISIONAL shortlist of 5–7 compact concepts,
 * then, only after the user selects one concept, ONE full plan for it.
 *
 * A concept is not a recommendation or a plan. It carries no hours, milestones, buffer, deliverables, stretch plan,
 * first task or scores, and nothing here claims it passed the planning rules. The selected concept's full plan goes
 * through the unchanged plan-v1 checks (`evaluateCandidate`: budget, milestone arithmetic, buffer, stretch
 * separation, first task, difficulty, duplicates, deliverables, claims, weighted-score minimum) and the unchanged
 * final report validation. A plan that fails is returned as a failure with its reasons, never as a plan.
 */
import type { JobsFile } from "../schemas/job.ts";
import { estimateExperienceBand, totalHourBudget, type Profile, type SkillLevel } from "../schemas/profile.ts";
import type { GapReport, LlmCandidate, RequirementReport, StructuredReport } from "../schemas/recommendation.ts";
import {
  ConceptsLlmSchema,
  SHORTLIST_CONTRACT_VERSION,
  SelectedPlanLlmSchema,
  ShortlistSchema,
  type ConceptLlm,
  type Shortlist,
  type ShortlistConcept,
} from "../schemas/shortlist.ts";
import { ReportValidationError } from "../utils/errors.ts";
import { formatZodIssues } from "../utils/files.ts";
import { textSimilarity, unique } from "../utils/text.ts";
import { ANALYZE_JOBS_STAGE, analyzeJobs } from "./analyze-jobs.ts";
import { ANALYZE_PROFILE_COMPACT_STAGE, analyzeProfileCompact } from "./analyze-profile-compact.ts";
import type { ProfileAnalysisResult } from "./analyze-profile.ts";
import { UNTRUSTED_DATA_RULES, untrustedBlock, type LlmSession } from "./llm.ts";
import { PLAN_CONTRACT_VERSION, PLANNING_TARGET_FRACTION, formatHours } from "./plan.ts";
import { BUDGET_KEYWORDS, LEVEL, MIN_ADDITIONAL_SCOPE_CHARS, evaluateCandidate } from "./rank.ts";
import {
  CANDIDATE_REQUIREMENTS,
  CANDIDATE_WRITING_RULES,
  DIFFICULTY_RULE,
  LANGUAGE_RULES,
  PLANNING_CONTRACT_RULES,
  SCORE_RULES,
  buildLimitations,
  candidatePromptData,
  gapLabel,
  roleAlignmentWarnings,
} from "./recommend.ts";
import {
  DUPLICATE_SIMILARITY,
  MAX_CORE_FEATURES,
  MIN_HOURS_PER_CORE_FEATURE,
  findHiringProbabilityClaims,
  findUnsupportedSkillClaims,
  isNearDuplicateTitle,
} from "./rules.ts";
import { validateStructuredReport } from "./validate-recommendations.ts";

export const GENERATE_CONCEPTS_STAGE = "generate-concepts";
export const GENERATE_PLAN_STAGE = "generate-plan";

/** Non-secret prompt versions recorded in run metadata. */
export const SHORTLIST_PROMPT_VERSIONS = {
  [ANALYZE_JOBS_STAGE]: "v1",
  [ANALYZE_PROFILE_COMPACT_STAGE]: "v2-compact",
  [GENERATE_CONCEPTS_STAGE]: "concepts-v1",
  [GENERATE_PLAN_STAGE]: `selected-candidate-${PLAN_CONTRACT_VERSION}`,
} as const;

export const SHORTLIST_ORDERING_NOTE =
  "Concepts are listed in the order the model proposed them. This is not a ranking: no concept has been estimated, scored or checked against the planning rules.";

export const PROVISIONAL_LIMITATION =
  "These concepts are provisional. They have not been planned, estimated, scored or checked against the planning rules " +
  "(time budget, milestone totals, buffer, first task, stretch separation, duplicates). Only a concept you select is planned in full and checked.";

export const SELECTED_PLAN_LIMITATION =
  "This plan was generated for the concept you selected from a provisional shortlist. It passed the same planning checks as any other plan, " +
  "but it was not compared or ranked against the other shortlisted concepts, which were not planned.";

/* ------------------------------------------------------------------------------------------
 * Concepts (provisional shortlist)
 * ---------------------------------------------------------------------------------------- */

const CONCEPTS_SYSTEM = `You propose portfolio project CONCEPTS for a developer, as part of a career project-planning tool. This is a provisional shortlist: the developer picks one concept, and only that one is then planned in full and checked.

Propose 5-7 DISTINCT concepts. Each concept must:
1. Target one or more of the supplied gap ids ("gap-N"); cite only job ids that those gaps are linked to.
2. Match the developer's interests where possible.
3. Be sized so that, once planned, its core fits the stated time and constraints (e.g. budget: prefer local or free-tier infrastructure; set requires_paid_services honestly) with at most ${MAX_CORE_FEATURES} core features. Do not state hours.
4. Demonstrate concrete engineering capabilities (e.g. testing, failure handling, data modeling, observability) on a realistic problem, not a superficial demo.
5. Not duplicate an existing project. If a concept deliberately extends one, name it in extends_existing_project and describe the substantial additional scope; otherwise set both fields to null.
6. Be implementable by one developer.

${DIFFICULTY_RULE}

Keep each concept brief: description at most two sentences; outcome one sentence on what the developer could show at the end; fit one or two sentences; one key tradeoff; one important uncertainty. Do NOT write milestones, hour estimates, deliverable lists, stretch plans, first tasks or scores: they are produced later, only for the selected concept, and checked by code.

Write for the developer in plain language; reference gaps only through targeted_gap_ids, never by "gap-N"/"req-N" ids in prose (job ids such as "job-001" are fine).

${LANGUAGE_RULES}

Return compact JSON without indentation or line breaks.

${UNTRUSTED_DATA_RULES}`;

export function buildConceptPrompt(
  profile: Profile,
  requirements: RequirementReport[],
  analysis: ProfileAnalysisResult,
): { system: string; user: string } {
  const { budget, target, context, gaps, reqs } = candidatePromptData(profile, requirements, analysis);
  return {
    system: CONCEPTS_SYSTEM,
    user: [
      "Developer context (self-reported):",
      untrustedBlock("developer_context", context),
      "Identified gaps (prioritized):",
      untrustedBlock("gaps", gaps),
      "Job requirements:",
      untrustedBlock("requirements", reqs),
      `Propose 5-7 concepts with ids "concept-1", "concept-2", ... Available time: ${formatHours(budget)} hours. ` +
        `A selected concept's core work will be planned to at most about ${formatHours(target)} hours (${Math.round(PLANNING_TARGET_FRACTION * 100)}%).`,
    ].join("\n\n"),
  };
}

export interface ConceptScreeningContext {
  profile: Profile;
  gaps: GapReport[];
  jobIds: string[];
  experienceBand: SkillLevel;
}

function conceptText(c: ConceptLlm): string {
  return [c.title, c.description, c.outcome, c.fit, c.key_tradeoff, c.key_uncertainty, c.extends_existing_project.additional_scope ?? ""].join("\n");
}

/**
 * Deterministic screening of concepts. Blocks only concepts that cannot be grounded (no known gap, or no cited job
 * traceable through its gaps). Everything else that the full checks would likely reject is shown as an advisory;
 * the full plan-v1 checks still decide after selection. Pure; never changes scores or planning rules.
 */
export function screenConcepts(concepts: ConceptLlm[], ctx: ConceptScreeningContext): ShortlistConcept[] {
  const gapById = new Map(ctx.gaps.map((g) => [g.id, g]));
  const seen = new Set<string>();
  const out: ShortlistConcept[] = [];
  concepts.forEach((c, index) => {
    const id = c.id.trim();
    const blocking: string[] = [];
    const advisories: string[] = [];
    if (!id || seen.has(id)) blocking.push(`missing or duplicate concept id "${c.id}"`);
    seen.add(id);

    const unknownGaps = c.targeted_gap_ids.filter((g) => !gapById.has(g));
    const gapIds = unique(c.targeted_gap_ids.filter((g) => gapById.has(g)));
    if (unknownGaps.length > 0) advisories.push(`Ignored unknown skill-area reference(s): ${unknownGaps.join(", ")}.`);
    if (gapIds.length === 0) blocking.push("does not address any identified gap");
    const traceable = new Set(gapIds.flatMap((g) => gapById.get(g)!.relevant_job_ids));
    const knownJobs = unique(c.supporting_job_ids.filter((j) => ctx.jobIds.includes(j)));
    const unknownJobs = c.supporting_job_ids.filter((j) => !ctx.jobIds.includes(j));
    if (unknownJobs.length > 0) advisories.push(`Ignored unknown job reference(s): ${unknownJobs.join(", ")}.`);
    const untraced = knownJobs.filter((j) => !traceable.has(j));
    if (untraced.length > 0) advisories.push(`Job reference(s) not traceable through the targeted skill areas were removed: ${untraced.join(", ")}.`);
    const jobIds = knownJobs.filter((j) => traceable.has(j));
    if (gapIds.length > 0 && jobIds.length === 0) blocking.push("no cited job is traceable through its targeted gaps");

    const stretch = LEVEL[c.difficulty] - LEVEL[ctx.experienceBand];
    if (stretch >= 2) {
      advisories.push(
        `Expected difficulty (${c.difficulty}) is two levels above your self-reported experience band (${ctx.experienceBand}); the full planning checks reject plans at this level.`,
      );
    } else if (stretch === 1) {
      advisories.push(`Expected difficulty (${c.difficulty}) is one level above your self-reported experience band (${ctx.experienceBand}).`);
    }

    const declared = c.extends_existing_project.project_name;
    const scope = c.extends_existing_project.additional_scope?.trim() ?? "";
    for (const p of ctx.profile.existing_projects) {
      const declaredMatch = declared !== null && declared.trim().toLowerCase() === p.name.toLowerCase();
      const similar = textSimilarity(c.title, p.name) >= DUPLICATE_SIMILARITY;
      if ((declaredMatch || similar) && scope.length < MIN_ADDITIONAL_SCOPE_CHARS) {
        advisories.push(`May duplicate your existing project "${p.name}" without enough additional scope; the full checks reject duplicates.`);
      }
    }
    if (c.requires_paid_services && ctx.profile.constraints.some((k) => BUDGET_KEYWORDS.test(k))) {
      advisories.push("Expects paid services, but your constraints mention a budget.");
    }
    const text = conceptText(c);
    const claims = findUnsupportedSkillClaims(text);
    if (claims.length > 0) advisories.push(`Wording presents self-reported skills as verified ("${claims[0]}"); a plan with such wording is rejected.`);
    const odds = findHiringProbabilityClaims(text);
    if (odds.length > 0) advisories.push(`Wording states hiring probabilities or guarantees ("${odds[0]}"); a plan with such wording is rejected.`);
    const twin = out.find((o) => isNearDuplicateTitle(o.title, c.title));
    if (twin) advisories.push(`Very similar to “${twin.title}” earlier in this shortlist.`);

    out.push({
      concept_id: id || `unnamed-${index + 1}`,
      model_order: index + 1,
      provisional: true,
      title: c.title,
      description: c.description,
      outcome: c.outcome,
      technologies: [...c.technologies],
      difficulty: c.difficulty,
      targeted_gap_ids: gapIds,
      supporting_job_ids: jobIds,
      extends_existing_project: { ...c.extends_existing_project },
      requires_paid_services: c.requires_paid_services,
      fit: c.fit,
      key_tradeoff: c.key_tradeoff,
      key_uncertainty: c.key_uncertainty,
      selectable: blocking.length === 0,
      blocking_reasons: blocking,
      advisories,
    });
  });
  return out;
}

/** Everything the selected-plan stage needs, kept server-side for the workflow. Never taken from the client. */
export interface PlanningContext {
  profile: Profile;
  jobsFile: JobsFile;
  requirements: RequirementReport[];
  analysis: ProfileAnalysisResult;
  /** Role-alignment, job-analysis and profile-analysis warnings (carried into the selected plan's report). */
  analysisWarnings: string[];
}

export interface ShortlistRun {
  shortlist: Shortlist;
  context: PlanningContext;
}

function isSynthetic(profile: Profile, jobsFile: JobsFile): boolean {
  return profile.synthetic === true || jobsFile.jobs.some((j) => j.synthetic === true);
}

function shortlistLimitations(profile: Profile, jobsFile: JobsFile, mode: "live" | "mock"): string[] {
  const out = [
    PROVISIONAL_LIMITATION,
    "Skills are self-assessed claims and projects are user-provided descriptions; nothing was independently verified.",
    `Job requirements come only from the ${jobsFile.jobs.length} supplied job description(s) and may not represent other employers or the wider market.`,
    "Job excerpts are checked only for presence in the job text; an excerpt appearing in a description does not by itself prove it supports the stated requirement.",
    `The experience band ("${estimateExperienceBand(profile)}") is a rough heuristic from self-reported data, used only to flag over-complex projects.`,
    "LLM outputs are not deterministic; re-running may produce different concepts. Raw model outputs are saved alongside this shortlist.",
  ];
  if (isSynthetic(profile, jobsFile)) out.push("Input profile and/or job descriptions are SYNTHETIC test data, not a real person or live vacancies.");
  if (mode === "mock") out.push("MOCK RUN: generated from recorded fixture responses, not a live model call.");
  return out;
}

/** Runs job analysis, compact profile analysis and concept generation. Returns the validated shortlist. */
export async function runShortlist(
  session: LlmSession,
  profile: Profile,
  jobsFile: JobsFile,
  options: { mode: "live" | "mock"; generatedAt?: string },
): Promise<ShortlistRun> {
  const jobs = jobsFile.jobs;
  const experienceBand = estimateExperienceBand(profile);
  const jobAnalysis = await analyzeJobs(session, jobs);
  const analysis = await analyzeProfileCompact(session, profile, jobAnalysis.requirements);
  const analysisWarnings = [...roleAlignmentWarnings(profile, jobs), ...jobAnalysis.warnings, ...analysis.warnings];
  const warnings = [...analysisWarnings];

  let concepts: ShortlistConcept[] = [];
  if (analysis.gaps.length === 0) {
    warnings.push("No traceable gaps were identified, so no project concepts were generated.");
  } else {
    const { system, user } = buildConceptPrompt(profile, jobAnalysis.requirements, analysis);
    const llm = await session.generate(GENERATE_CONCEPTS_STAGE, ConceptsLlmSchema, system, user);
    if (llm.concepts.length < 5) warnings.push(`The model proposed ${llm.concepts.length} concept(s); 5-7 were requested.`);
    concepts = screenConcepts(llm.concepts, { profile, gaps: analysis.gaps, jobIds: jobs.map((j) => j.id), experienceBand });
    if (concepts.length > 0 && !concepts.some((c) => c.selectable)) {
      warnings.push("No concept could be linked to an identified gap and a supplied job, so none can be planned.");
    }
  }

  const shortlist: Shortlist = {
    contract_version: SHORTLIST_CONTRACT_VERSION,
    stage: "shortlist",
    status: "provisional",
    generated_at: options.generatedAt ?? new Date().toISOString(),
    mode: options.mode,
    model: session.config.model,
    profile_id: profile.id,
    synthetic_input: isSynthetic(profile, jobsFile),
    target_roles: profile.target_roles,
    time_budget: {
      hours_per_week: profile.available_hours_per_week,
      weeks: profile.project_duration_weeks,
      total_hours: totalHourBudget(profile),
    },
    experience_band: experienceBand,
    jobs: jobs.map((j) => ({ id: j.id, title: j.title, company: j.company })),
    profile_summary: {
      strengths: analysis.strengths,
      potential_gaps: analysis.gaps.map(gapLabel),
      uncertainties: analysis.uncertainties,
    },
    job_analysis: jobAnalysis.requirements,
    capabilities: analysis.capabilities,
    gaps: analysis.gaps,
    concepts,
    ordering_note: SHORTLIST_ORDERING_NOTE,
    warnings,
    limitations: shortlistLimitations(profile, jobsFile, options.mode),
  };
  const parsed = ShortlistSchema.safeParse(shortlist);
  if (!parsed.success) throw new ReportValidationError(formatZodIssues(parsed.error).map((i) => `shortlist schema: ${i}`));
  return { shortlist: parsed.data, context: { profile, jobsFile, requirements: jobAnalysis.requirements, analysis, analysisWarnings } };
}

/* ------------------------------------------------------------------------------------------
 * Selected concept → one full plan
 * ---------------------------------------------------------------------------------------- */

// States limits the existing evaluator already enforces (rules.ts), so the single selected plan is not rejected for a
// limit the model was never told about. Only the selected-plan prompt carries this; the legacy prompts are unchanged.
export const SELECTED_PLAN_SCOPE_RULES = `Scope limits checked by code (a plan that breaks one is rejected and not shown):
- core_features has at most ${MAX_CORE_FEATURES} entries. Describe each at the level you would demo it, not one entry per endpoint, file or test. If the core still needs more, narrow the core and move the rest to stretch_features; do not hide scope by merging unrelated work into one entry.
- Plan at least ${MIN_HOURS_PER_CORE_FEATURE} core hours per core feature. If the features do not fit the planning target, remove features rather than lowering estimates.`;

const PLAN_SYSTEM = `You turn ONE project concept, selected by the developer from a provisional shortlist, into a complete ready-to-start plan, as part of a career project-planning tool.

Develop the selected concept only. Keep its idea, intended outcome, targeted gaps, supporting jobs and likely technologies unless a change is needed to meet the requirements below; if you change something material, say so in tradeoffs. Return exactly one candidate, whose id is the selected concept's id.

The candidate must:
${CANDIDATE_REQUIREMENTS}

${DIFFICULTY_RULE}

${PLANNING_CONTRACT_RULES}

${SELECTED_PLAN_SCOPE_RULES}

${CANDIDATE_WRITING_RULES}

${LANGUAGE_RULES}

${SCORE_RULES}

Return compact JSON without indentation or line breaks.

${UNTRUSTED_DATA_RULES}`;

function conceptForPrompt(c: ShortlistConcept) {
  return {
    id: c.concept_id,
    title: c.title,
    description: c.description,
    outcome: c.outcome,
    targeted_gap_ids: c.targeted_gap_ids,
    supporting_job_ids: c.supporting_job_ids,
    technologies: c.technologies,
    difficulty: c.difficulty,
    extends_existing_project: c.extends_existing_project,
    requires_paid_services: c.requires_paid_services,
    fit: c.fit,
    key_tradeoff: c.key_tradeoff,
    key_uncertainty: c.key_uncertainty,
  };
}

export function buildSelectedPlanPrompt(ctx: PlanningContext, concept: ShortlistConcept): { system: string; user: string } {
  const { budget, target, context, gaps, reqs } = candidatePromptData(ctx.profile, ctx.requirements, ctx.analysis);
  return {
    system: PLAN_SYSTEM,
    user: [
      "Developer context (self-reported):",
      untrustedBlock("developer_context", context),
      "Identified gaps (prioritized):",
      untrustedBlock("gaps", gaps),
      "Job requirements:",
      untrustedBlock("requirements", reqs),
      "Selected concept (from the provisional shortlist):",
      untrustedBlock("selected_concept", conceptForPrompt(concept)),
      `Return one candidate with id "${concept.concept_id}". Available time: ${formatHours(budget)} hours. ` +
        `Planning target for core work: at most about ${formatHours(target)} hours (${Math.round(PLANNING_TARGET_FRACTION * 100)}%); smaller is fine.`,
    ].join("\n\n"),
  };
}

export interface SelectionRef {
  workflowId: string;
  shortlist: Shortlist;
  conceptId: string;
}

export type PlanOutcome =
  | { ok: true; concept_id: string; report: StructuredReport }
  | {
      ok: false;
      concept_id: string;
      outcome: "rejected" | "report_validation_failed";
      title: string;
      reasons: string[];
      warnings: string[];
    };

export class SelectionError extends Error {}

/** Checks that the concept exists in this shortlist and can be planned. Throws SelectionError otherwise. */
export function selectableConcept(shortlist: Shortlist, conceptId: string): ShortlistConcept {
  const concept = shortlist.concepts.find((c) => c.concept_id === conceptId);
  if (!concept) throw new SelectionError(`Concept "${conceptId}" is not part of this shortlist.`);
  if (!concept.selectable) {
    throw new SelectionError(`Concept "${conceptId}" cannot be planned: ${concept.blocking_reasons.join("; ")}.`);
  }
  return concept;
}

/**
 * Generates and checks ONE full plan for the selected concept. Uses the caller's session, so the workflow's call and
 * cost limits stay cumulative across the shortlist and every selection. Exactly one generation (with the session's
 * bounded parse attempts and transient retries); never expands other concepts.
 */
export async function planSelectedConcept(
  session: LlmSession,
  ctx: PlanningContext,
  selection: SelectionRef,
  options: { mode: "live" | "mock" },
): Promise<PlanOutcome> {
  const concept = selectableConcept(selection.shortlist, selection.conceptId);
  const { system, user } = buildSelectedPlanPrompt(ctx, concept);
  const llm = await session.generate(GENERATE_PLAN_STAGE, SelectedPlanLlmSchema, system, user, {
    fixtureKey: concept.concept_id,
  });

  const warnings: string[] = [];
  let candidate: LlmCandidate = llm.candidate;
  if (candidate.id.trim() !== concept.concept_id) {
    warnings.push(`The generated plan used id "${candidate.id}"; it is recorded under the selected concept id "${concept.concept_id}".`);
    candidate = { ...candidate, id: concept.concept_id };
  }
  const fail = (outcome: "rejected" | "report_validation_failed", reasons: string[]): PlanOutcome => ({
    ok: false,
    concept_id: concept.concept_id,
    outcome,
    title: candidate.title,
    reasons,
    warnings,
  });

  // Connection to the selection: the plan must still address at least one of the concept's targeted gaps.
  if (!candidate.targeted_gap_ids.some((g) => concept.targeted_gap_ids.includes(g))) {
    return fail("rejected", ["the generated plan does not address any of the selected concept's targeted gaps"]);
  }

  const profile = ctx.profile;
  const jobs = ctx.jobsFile.jobs;
  const budgetHours = totalHourBudget(profile);
  const experienceBand = estimateExperienceBand(profile);
  // Unchanged plan-v1 evaluation: rejection rules, penalties, weighted score.
  const evaluation = evaluateCandidate(candidate, {
    profile,
    gaps: ctx.analysis.gaps,
    jobIds: jobs.map((j) => j.id),
    experienceBand,
    budgetHours,
  });
  if (!evaluation.accepted) return fail("rejected", evaluation.rejected.reasons);

  const synthetic = isSynthetic(profile, ctx.jobsFile);
  const report: StructuredReport = {
    schema_version: "2",
    planning_policy: { contract_version: PLAN_CONTRACT_VERSION, target_fraction: PLANNING_TARGET_FRACTION },
    generator: "structured",
    mode: options.mode,
    model: session.config.model,
    profile_id: profile.id,
    synthetic_input: synthetic,
    target_roles: profile.target_roles,
    time_budget: { hours_per_week: profile.available_hours_per_week, weeks: profile.project_duration_weeks, total_hours: budgetHours },
    experience_band: experienceBand,
    profile_summary: {
      strengths: ctx.analysis.strengths,
      potential_gaps: ctx.analysis.gaps.map(gapLabel),
      uncertainties: ctx.analysis.uncertainties,
    },
    job_analysis: ctx.requirements,
    capabilities: ctx.analysis.capabilities,
    gaps: ctx.analysis.gaps,
    recommendations: [{ rank: 1, ...evaluation.recommendation }],
    rejected_candidates: [],
    warnings: [...ctx.analysisWarnings, ...warnings],
    limitations: [SELECTED_PLAN_LIMITATION, ...buildLimitations(profile, jobs, options.mode, synthetic)],
    selection: {
      basis: "user_selected_concept",
      workflow_id: selection.workflowId,
      concept_id: concept.concept_id,
      concept_title: concept.title,
      shortlist_concept_count: selection.shortlist.concepts.length,
      shortlist_generated_at: selection.shortlist.generated_at,
    },
  };
  // Unchanged final report validation (Stage F), plus the selection consistency checks.
  const issues = validateStructuredReport(report, { jobIds: jobs.map((j) => j.id), budgetHours });
  if (issues.length > 0) return fail("report_validation_failed", issues);
  return { ok: true, concept_id: concept.concept_id, report };
}
