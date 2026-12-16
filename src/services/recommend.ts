import type { JobsFile } from "../schemas/job.ts";
import { estimateExperienceBand, totalHourBudget, type Profile } from "../schemas/profile.ts";
import {
  CandidatesLlmSchema,
  type GapReport,
  type RequirementReport,
  type StructuredReport,
} from "../schemas/recommendation.ts";
import { ReportValidationError } from "../utils/errors.ts";
import { significantTokens } from "../utils/text.ts";
import { analyzeJobs } from "./analyze-jobs.ts";
import { analyzeProfile, hasWorkExperience, workExperienceData, type ProfileAnalysisResult } from "./analyze-profile.ts";
import { UNTRUSTED_DATA_RULES, untrustedBlock, type LlmSession } from "./llm.ts";
import { PLAN_CONTRACT_VERSION, PLANNING_TARGET_FRACTION, formatHours, roundHours } from "./plan.ts";
import { rankCandidates } from "./rank.ts";
import { MIN_WEIGHTED_SCORE, WEIGHTS } from "./rules.ts";
import { validateStructuredReport } from "./validate-recommendations.ts";

export const GENERATE_CANDIDATES_STAGE = "generate-candidates";

/** Non-secret prompt versions recorded in run metadata, so future comparisons are reproducible. */
export const STRUCTURED_PROMPT_VERSIONS = {
  "analyze-jobs": "v1",
  "analyze-profile": "v1",
  "generate-candidates": `candidates-${PLAN_CONTRACT_VERSION}`,
} as const;

/* Prompt blocks shared by the original candidate stage and the selected-plan stage, so both use exactly the same
 * planning-contract wording. SYSTEM below reassembles them byte-for-byte into the original prompt. */
export const CANDIDATE_REQUIREMENTS = `1. Target one or more of the supplied gap ids ("gap-N"); cite only job ids that those gaps are linked to.
2. Match the developer's interests where possible (list matched interests verbatim; empty if none).
3. Be a ready-to-start plan (see "Planning contract" below) that fits the stated time and constraints (e.g. budget: prefer local or free-tier infrastructure; set requires_paid_services honestly).
4. Demonstrate concrete engineering capabilities (e.g. testing, failure handling, data modeling, observability) on a realistic problem, not a superficial demo.
5. Not duplicate an existing project. If a candidate deliberately extends one, name it in overlap_with_existing_project and describe the substantial additional scope; otherwise set both fields to null.
6. Be implementable by one developer.
7. Have at least one observable or testable portfolio deliverable, with how a reviewer can verify it.`;
export const DIFFICULTY_RULE = `Match difficulty to the self-reported experience band; do not favor complexity for its own sake. A smaller, well-tested project is better for a beginner than an ambitious one they cannot finish.`;
export const PLANNING_CONTRACT_RULES = `Planning contract (every candidate):
- CORE = a small, useful project that stands on its own. List included features in core_features and what the core deliberately excludes in scope_boundaries.
- milestones are CORE work only, ids "M1", "M2", ... in order. Each has estimated_hours and work_types. Include setup, testing, documentation and a demo inside the core milestones; they are part of the estimate, not extra.
- estimated_hours = the exact sum of the core milestone hours. Nothing else is added.
- Keep core work at or below the planning target given in the request, leaving the rest as buffer for setbacks. The target is a ceiling, not a quota: if the right project is smaller, keep it smaller. Never exceed the available hours. Do not make work look smaller by lowering numbers - make the scope smaller and move the rest to stretch.
- stretch_features are optional additions that are NOT needed to finish the core; they must not appear in core milestones, deliverables or the first task. stretch_estimated_hours is their combined estimate (or null); it is never part of core hours.
- portfolio_deliverables are the core completion criteria, each with how to verify it; none may require stretch work.
- first_task: ONE specific action the student can start today, at most 2 hours, part of one core milestone (milestone_id) and counted inside that milestone's hours, with an observable done_when (a file, a passing test, command output...) and explicit prerequisites ([] if none). Not "learn X" or "set up everything".`;
export const CANDIDATE_WRITING_RULES = `Write title, summary, why_recommended, features, milestones and deliverables for the developer in plain language; reference gaps only through targeted_gap_ids, never by "gap-N"/"req-N" ids in prose (job ids such as "job-001" are fine).`;
export const LANGUAGE_RULES = `Language rules: skills and projects in the profile are self-reported and unverified - never call them verified, proven or mastered. Do not state hiring probabilities, percentages, or guarantees of interviews or offers.`;
export const SCORE_RULES = `Propose integer scores 1-5 for each criterion. They are proposals: code re-checks feasibility, traceability and duplication and computes the weighted total.
- job_relevance: 5 = directly exercises several requirements cited in multiple supplied jobs; 1 = tangential.
- personalization: 5 = builds clearly on this developer's projects/skills/interests and closes their specific gaps; 1 = generic.
- feasibility: 5 = the core comfortably fits the planning target for this experience band; 1 = unlikely to be finished.
- technical_depth: 5 = substantive engineering challenges with portfolio value; 1 = trivial.
- actionability: 5 = clear milestones and first steps; 1 = vague.`;

const SYSTEM = `You design portfolio projects for a developer, as part of a career project-planning tool.

Generate 5-7 DISTINCT candidate projects. Each candidate must:
${CANDIDATE_REQUIREMENTS}

${DIFFICULTY_RULE}

${PLANNING_CONTRACT_RULES}

${CANDIDATE_WRITING_RULES}

${LANGUAGE_RULES}

${SCORE_RULES}

${UNTRUSTED_DATA_RULES}`;

/** Developer context, gaps and requirements as sent to the candidate stage (shared with the selected-plan stage). */
export function candidatePromptData(
  profile: Profile,
  requirements: RequirementReport[],
  analysis: ProfileAnalysisResult,
) {
  const budget = totalHourBudget(profile);
  const target = roundHours(budget * PLANNING_TARGET_FRACTION);
  const context = {
    time_budget: {
      hours_per_week: profile.available_hours_per_week,
      weeks: profile.project_duration_weeks,
      total_hours: budget,
      planning_target_core_hours: target,
    },
    self_reported_experience_band: estimateExperienceBand(profile),
    target_roles: profile.target_roles,
    interests: profile.interests,
    constraints: profile.constraints,
    skills_claimed: profile.skills,
    existing_projects: profile.existing_projects.map((p) => ({
      name: p.name,
      description: p.description,
      technologies: p.technologies,
    })),
    existing_project_themes: analysis.projectThemes,
    // Only when present, so prompts for profiles without work experience are unchanged. Kept apart from
    // existing_projects: the duplicate-project rule applies to personal projects, as before.
    ...(hasWorkExperience(profile) ? { work_experience: workExperienceData(profile) } : {}),
  };
  const gaps = analysis.gaps.map((g) => ({
    id: g.id,
    capability: g.capability,
    classification: g.classification,
    priority: g.priority,
    confidence: g.confidence,
    relevant_job_ids: g.relevant_job_ids,
    why_it_matters: g.why_it_matters,
  }));
  const reqs = requirements.map((r) => ({ id: r.id, name: r.name, coverage: r.coverage, job_ids: r.supporting_job_ids }));
  return { budget, target, context, gaps, reqs };
}

export function buildCandidatePrompt(
  profile: Profile,
  requirements: RequirementReport[],
  analysis: ProfileAnalysisResult,
): { system: string; user: string } {
  const { budget, target, context, gaps, reqs } = candidatePromptData(profile, requirements, analysis);
  return {
    system: SYSTEM,
    user: [
      "Developer context (self-reported):",
      untrustedBlock("developer_context", context),
      "Identified gaps (prioritized):",
      untrustedBlock("gaps", gaps),
      "Job requirements:",
      untrustedBlock("requirements", reqs),
      `Generate 5-7 candidates with ids "cand-1", "cand-2", ... Available time: ${formatHours(budget)} hours. ` +
        `Planning target for core work: at most about ${formatHours(target)} hours (${Math.round(PLANNING_TARGET_FRACTION * 100)}%); smaller is fine.`,
    ].join("\n\n"),
  };
}

/** Warns when a target role has no plausibly matching job description among the inputs. */
export function roleAlignmentWarnings(profile: Profile, jobs: JobsFile["jobs"]): string[] {
  const generic = new Set(["engineer", "engineering", "developer", "intern", "internship", "junior", "senior", "graduate", "software", "jr", "sr"]);
  const warnings: string[] = [];
  for (const role of profile.target_roles) {
    const roleTokens = [...significantTokens(role)].filter((t) => !generic.has(t));
    if (roleTokens.length === 0) continue;
    const matched = jobs.some((j) => {
      const titleTokens = significantTokens(j.title);
      return roleTokens.some((t) => titleTokens.has(t));
    });
    if (!matched) {
      warnings.push(
        `Target role "${role}" has no closely matching job title among the supplied job descriptions; recommendations for it cannot be grounded in job evidence.`,
      );
    }
  }
  return warnings;
}

export function buildLimitations(profile: Profile, jobs: JobsFile["jobs"], mode: "live" | "mock", synthetic: boolean): string[] {
  const out = [
    "Skills are self-assessed claims and projects are user-provided descriptions; nothing was independently verified.",
    `Job requirements come only from the ${jobs.length} supplied job description(s) and may not represent other employers or the wider market.`,
    "Scores are rubric judgements proposed by an LLM and adjusted by fixed rules. They are not objective measurements of employability and do not predict hiring outcomes.",
    `The weighted score uses fixed weights (${Object.entries(WEIGHTS).map(([k, v]) => `${k} ${v}%`).join(", ")}); candidates below ${MIN_WEIGHTED_SCORE} are not recommended.`,
    "Time estimates are approximate and assume the stated weekly availability is sustained.",
    `Core hours, buffer and first-task estimates are proposed by the model; code checks only that they are consistent (totals, references, limits), not that they match real effort. The ${Math.round(PLANNING_TARGET_FRACTION * 100)}% core-hours target is a planning aid, not a validated standard.`,
    "Job excerpts are checked only for presence in the job text; an excerpt appearing in a description does not by itself prove it supports the stated requirement.",
    `The experience band ("${estimateExperienceBand(profile)}") is a rough heuristic from self-reported data, used only to flag over-complex projects.`,
    "LLM outputs are not deterministic; re-running may produce different recommendations. Raw model outputs are saved alongside this report.",
  ];
  if (synthetic) out.push("Input profile and/or job descriptions are SYNTHETIC test data, not a real person or live vacancies.");
  if (mode === "mock") out.push("MOCK RUN: generated from recorded fixture responses, not a live model call.");
  return out;
}

export interface PipelineOptions {
  mode: "live" | "mock";
}

export async function runStructuredPipeline(
  session: LlmSession,
  profile: Profile,
  jobsFile: JobsFile,
  options: PipelineOptions,
): Promise<StructuredReport> {
  const jobs = jobsFile.jobs;
  const budgetHours = totalHourBudget(profile);
  const experienceBand = estimateExperienceBand(profile);

  // Stage A
  const jobAnalysis = await analyzeJobs(session, jobs);
  // Stages B + C
  const profileAnalysis = await analyzeProfile(session, profile, jobAnalysis.requirements);

  const warnings = [...roleAlignmentWarnings(profile, jobs), ...jobAnalysis.warnings, ...profileAnalysis.warnings];
  let recommendations: StructuredReport["recommendations"] = [];
  let rejected: StructuredReport["rejected_candidates"] = [];

  if (profileAnalysis.gaps.length === 0) {
    warnings.push("No traceable gaps were identified, so no projects were generated.");
  } else {
    // Stage D
    const { system, user } = buildCandidatePrompt(profile, jobAnalysis.requirements, profileAnalysis);
    const candidates = await session.generate(GENERATE_CANDIDATES_STAGE, CandidatesLlmSchema, system, user);
    // Stage E
    const ranking = rankCandidates(candidates.candidates, {
      profile,
      gaps: profileAnalysis.gaps,
      jobIds: jobs.map((j) => j.id),
      experienceBand,
      budgetHours,
    });
    recommendations = ranking.recommendations;
    rejected = ranking.rejected;
    warnings.push(...ranking.warnings);
  }

  const synthetic = profile.synthetic === true || jobs.some((j) => j.synthetic === true);
  const report: StructuredReport = {
    schema_version: "2",
    planning_policy: { contract_version: PLAN_CONTRACT_VERSION, target_fraction: PLANNING_TARGET_FRACTION },
    generator: "structured",
    mode: options.mode,
    model: session.config.model,
    profile_id: profile.id,
    synthetic_input: synthetic,
    target_roles: profile.target_roles,
    time_budget: {
      hours_per_week: profile.available_hours_per_week,
      weeks: profile.project_duration_weeks,
      total_hours: budgetHours,
    },
    experience_band: experienceBand,
    profile_summary: {
      strengths: profileAnalysis.strengths,
      potential_gaps: profileAnalysis.gaps.map(gapLabel),
      uncertainties: profileAnalysis.uncertainties,
    },
    job_analysis: jobAnalysis.requirements,
    capabilities: profileAnalysis.capabilities,
    gaps: profileAnalysis.gaps,
    recommendations,
    rejected_candidates: rejected,
    warnings,
    limitations: buildLimitations(profile, jobs, options.mode, synthetic),
  };

  // Stage F
  const issues = validateStructuredReport(report, { jobIds: jobs.map((j) => j.id), budgetHours });
  if (issues.length > 0) throw new ReportValidationError(issues);
  return report;
}

export function gapLabel(g: GapReport): string {
  return `${g.id}: ${g.capability} (${g.classification.replace(/_/g, " ")}; priority ${g.priority}; confidence ${g.confidence})`;
}
