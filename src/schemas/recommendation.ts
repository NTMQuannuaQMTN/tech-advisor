import { z } from "zod";
import { SkillLevelSchema } from "./profile.ts";

/* ------------------------------------------------------------------------------------------
 * Shared enums
 * ---------------------------------------------------------------------------------------- */

export const ConfidenceSchema = z.enum(["low", "medium", "high"]);
export const PrioritySchema = z.enum(["high", "medium", "low"]);

export const CapabilityStatusSchema = z.enum([
  "demonstrated_from_user_description",
  "claimed_only",
  "not_evidenced",
  "unknown",
]);
export type CapabilityStatus = z.infer<typeof CapabilityStatusSchema>;

export const GapClassificationSchema = z.enum([
  "not_evidenced", // nothing in the profile speaks to it
  "claimed_only", // listed as a skill but no project evidence
  "partially_demonstrated", // some project evidence, but not at the depth the jobs describe
  "unknown", // profile is too sparse to tell
]);

export const RequirementCategorySchema = z.enum([
  "technical_skill",
  "engineering_concept",
  "tool_or_framework",
  "practical_capability",
]);

export const CRITERIA = [
  "job_relevance",
  "personalization",
  "feasibility",
  "technical_depth",
  "actionability",
] as const;
export type Criterion = (typeof CRITERIA)[number];

const Score = z.number().int().min(1).max(5);
export const ScoresSchema = z
  .object({
    job_relevance: Score,
    personalization: Score,
    feasibility: Score,
    technical_depth: Score,
    actionability: Score,
  })
  .strict();
export type Scores = z.infer<typeof ScoresSchema>;

/* ------------------------------------------------------------------------------------------
 * LLM output schemas (what the model must return at each stage).
 * Kept free of regexes so they translate cleanly to structured-output JSON Schema.
 * Deterministic code validates references, excerpts and ranges afterwards.
 * ---------------------------------------------------------------------------------------- */

const JobEvidenceSchema = z
  .object({
    job_id: z.string(),
    excerpt: z.string().describe("Verbatim quote copied from that job's description."),
  })
  .strict();
export type JobEvidence = z.infer<typeof JobEvidenceSchema>;

// Stage A
export const LlmRequirementSchema = z
  .object({
    id: z.string().describe('Sequential id: "req-1", "req-2", ...'),
    name: z.string(),
    category: RequirementCategorySchema,
    requirement_type: z.enum(["explicit", "inferred"]),
    evidence: z.array(JobEvidenceSchema).min(1),
    normalization_note: z.string().nullable(),
  })
  .strict();
export const JobAnalysisLlmSchema = z
  .object({ requirements: z.array(LlmRequirementSchema).min(1).max(40) })
  .strict();
export type JobAnalysisLlm = z.infer<typeof JobAnalysisLlmSchema>;

// Stage B + C
const ProfileEvidenceSchema = z
  .object({
    source: z.enum(["skill", "project", "employment"]),
    source_name: z.string().describe('Exact skill name or project name from the profile; for employment, the work entry ref ("work-1", ...).'),
    excerpt: z.string().describe("Verbatim text copied from the profile (skill name, project description/evidence, or work experience text)."),
  })
  .strict();
export type ProfileEvidence = z.infer<typeof ProfileEvidenceSchema>;

/**
 * Processed (stored) profile evidence. Skill and project evidence is exactly ProfileEvidence. Employment evidence also
 * records which work entry it came from and how the source passage qualifies it; all of these are optional so
 * reports written before they existed still validate (their limitation is stated when they are rendered).
 * - source_name: the citation identity, the entry ref ("work-2") within the submitted profile snapshot.
 * - work_ref / work_entry_sha256: that entry's ref and a fingerprint of the entry as analysed, binding the citation to
 *   the workflow's profile snapshot (reordering or editing entries changes the profile hash and the fingerprints).
 * - source_label: display wording only ("Developer at Example Labs (Jan 2024 – Jun 2024)").
 * - passage: the enclosing sentence of the résumé text the excerpt came from (null when it cannot be told apart).
 * - qualifier: "performed" (completed or ongoing), "planned" (future-only or intended), or "uncertain". Only
 *   "performed" employment evidence can support a demonstrated status. qualifier_note explains why.
 * - shows_capability: false when a performed passage does not report doing what the capability names (completed
 *   "deployment training" cited for "Kubernetes deployment"); capability_note explains why. Absent means it does.
 */
export const ProfileEvidenceReportSchema = z
  .object({
    source: z.enum(["skill", "project", "employment"]),
    source_name: z.string(),
    excerpt: z.string(),
    work_ref: z.string().optional(),
    work_entry_sha256: z.string().optional(),
    source_label: z.string().optional(),
    passage: z.string().nullable().optional(),
    qualifier: z.enum(["performed", "planned", "uncertain"]).optional(),
    qualifier_note: z.string().nullable().optional(),
    shows_capability: z.literal(false).optional(),
    capability_note: z.string().optional(),
  })
  .strict();
export type ProfileEvidenceReport = z.infer<typeof ProfileEvidenceReportSchema>;

export const LlmCapabilitySchema = z
  .object({
    name: z.string(),
    requirement_ids: z.array(z.string()),
    status: CapabilityStatusSchema,
    profile_evidence: z.array(ProfileEvidenceSchema),
    note: z.string().nullable(),
  })
  .strict();

export const LlmGapSchema = z
  .object({
    id: z.string().describe('Sequential id: "gap-1", "gap-2", ...'),
    capability: z.string(),
    requirement_ids: z.array(z.string()).min(1),
    classification: GapClassificationSchema,
    existing_profile_evidence: z.array(z.string()),
    why_it_matters: z.string(),
    confidence: ConfidenceSchema,
    priority: PrioritySchema,
  })
  .strict();

export const ProfileAnalysisLlmSchema = z
  .object({
    capabilities: z.array(LlmCapabilitySchema).max(40),
    gaps: z.array(LlmGapSchema).max(15),
    existing_project_themes: z.array(
      z.object({ project_name: z.string(), themes: z.array(z.string()) }).strict(),
    ),
    uncertainties: z.array(z.string()),
  })
  .strict();
export type ProfileAnalysisLlm = z.infer<typeof ProfileAnalysisLlmSchema>;

// Stage D (+ proposed criterion scores for Stage E)

/** Schema-v1 milestone (historical reports only). Its hours were never split into core/stretch. */
export const LegacyMilestoneSchema = z
  .object({ title: z.string(), description: z.string(), estimated_hours: z.number() })
  .strict();

/** Kinds of work a core milestone covers. Setup, testing, documentation and demo belong in the core estimate. */
export const WORK_TYPES = ["setup", "implementation", "testing", "documentation", "demo"] as const;
export type WorkType = (typeof WORK_TYPES)[number];

/** Plan-v1 core milestone. Milestones are core work only; stretch work never appears here. */
export const CoreMilestoneSchema = z
  .object({
    id: z.string().describe('Milestone id: "M1", "M2", ...'),
    title: z.string(),
    description: z.string(),
    estimated_hours: z
      .number()
      .describe("Core hours for this milestone. Includes the first task if it belongs to this milestone."),
    work_types: z.array(z.enum(WORK_TYPES)).min(1),
  })
  .strict();
export type CoreMilestone = z.infer<typeof CoreMilestoneSchema>;

/** The first concrete action. Its hours are part of its milestone's hours, never added on top. */
export const FirstTaskSchema = z
  .object({
    title: z.string().describe("One specific action the student can start immediately, with a concrete output."),
    milestone_id: z.string().describe("Id of the core milestone this task belongs to."),
    estimated_hours: z.number().describe("Positive and at most 2 hours; counted inside the linked milestone."),
    done_when: z.string().describe("Observable completion condition (a file, passing test, command output...)."),
    prerequisites: z.array(z.string()).describe("Things needed before starting; empty if none."),
  })
  .strict();
export type FirstTask = z.infer<typeof FirstTaskSchema>;

export const DeliverableSchema = z
  .object({
    deliverable: z.string(),
    how_to_verify: z.string().describe("How a reviewer can observe or test this deliverable."),
  })
  .strict();

export const LlmCandidateSchema = z
  .object({
    id: z.string().describe('Sequential id: "cand-1", "cand-2", ...'),
    title: z.string(),
    summary: z.string(),
    why_recommended: z.string(),
    targeted_gap_ids: z.array(z.string()).min(1),
    supporting_job_ids: z.array(z.string()).min(1),
    matched_interests: z.array(z.string()),
    technologies: z.array(z.string()).min(1),
    difficulty: SkillLevelSchema,
    // Declared order matters for generation: milestones and the first task come before the core
    // total, so the total is written after the parts it must equal.
    core_features: z.array(z.string()).min(1).describe("Features included in the core project."),
    scope_boundaries: z.array(z.string()).describe("What the core deliberately does NOT include."),
    milestones: z.array(CoreMilestoneSchema).min(1),
    first_task: FirstTaskSchema.nullable(),
    estimated_hours: z
      .number()
      .describe("Core hours only: the sum of the core milestone hours above. Excludes stretch work and buffer."),
    stretch_features: z.array(z.string()).describe("Optional additions beyond the core; not needed to finish it."),
    stretch_estimated_hours: z
      .number()
      .nullable()
      .describe("Estimate for all stretch features combined, or null. Never part of core hours."),
    portfolio_deliverables: z.array(DeliverableSchema),
    tradeoffs: z.array(z.string()),
    overlap_with_existing_project: z
      .object({ project_name: z.string().nullable(), additional_scope: z.string().nullable() })
      .strict(),
    requires_paid_services: z.boolean(),
    proposed_scores: ScoresSchema,
    score_rationale: z.string(),
  })
  .strict();
export type LlmCandidate = z.infer<typeof LlmCandidateSchema>;

export const CandidatesLlmSchema = z
  .object({ candidates: z.array(LlmCandidateSchema).min(1).max(7), notes: z.string().nullable() })
  .strict();
export type CandidatesLlm = z.infer<typeof CandidatesLlmSchema>;

// Baseline (single generic prompt). Uses the same display fields as the structured report so
// the blind evaluation packet can render both systems identically.
export const BaselineRecommendationSchema = z
  .object({
    title: z.string(),
    summary: z.string(),
    why_recommended: z.string(),
    supporting_job_ids: z.array(z.string()),
    technologies: z.array(z.string()),
    estimated_hours: z.number(),
    difficulty: SkillLevelSchema,
    core_features: z.array(z.string()),
    stretch_features: z.array(z.string()),
    milestones: z.array(z.string()),
    portfolio_deliverables: z.array(z.string()),
    tradeoffs: z.array(z.string()),
  })
  .strict();
export const BaselineLlmSchema = z
  .object({ recommendations: z.array(BaselineRecommendationSchema).min(1).max(3) })
  .strict();
export type BaselineLlm = z.infer<typeof BaselineLlmSchema>;

/* ------------------------------------------------------------------------------------------
 * Report schemas (what we write to disk)
 * ---------------------------------------------------------------------------------------- */

export const RequirementReportSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    category: RequirementCategorySchema,
    requirement_type: z.enum(["explicit", "inferred"]),
    supporting_job_ids: z.array(z.string()).min(1),
    coverage: z.string(),
    evidence: z.array(JobEvidenceSchema).min(1),
    normalization_note: z.string().nullable(),
  })
  .strict();
export type RequirementReport = z.infer<typeof RequirementReportSchema>;

export const CapabilityReportSchema = z
  .object({
    name: z.string(),
    requirement_ids: z.array(z.string()),
    status: CapabilityStatusSchema,
    profile_evidence: z.array(ProfileEvidenceReportSchema),
    note: z.string().nullable(),
  })
  .strict();
export type CapabilityReport = z.infer<typeof CapabilityReportSchema>;

export const GapReportSchema = z
  .object({
    id: z.string(),
    capability: z.string(),
    classification: GapClassificationSchema,
    confidence: ConfidenceSchema,
    priority: PrioritySchema,
    requirement_ids: z.array(z.string()).min(1),
    relevant_job_ids: z.array(z.string()).min(1),
    job_evidence: z.array(JobEvidenceSchema).min(1),
    existing_profile_evidence: z.array(z.string()),
    why_it_matters: z.string(),
  })
  .strict();
export type GapReport = z.infer<typeof GapReportSchema>;

export const ScoreAdjustmentSchema = z
  .object({
    criterion: z.enum(CRITERIA),
    from: Score,
    to: Score,
    reason: z.string(),
  })
  .strict();
export type ScoreAdjustment = z.infer<typeof ScoreAdjustmentSchema>;

/** Schema-v1 recommendation (historical reports). */
export const RecommendationV1Schema = z
  .object({
    rank: z.number().int().min(1),
    candidate_id: z.string(),
    title: z.string(),
    summary: z.string(),
    why_recommended: z.string(),
    targeted_gap_ids: z.array(z.string()).min(1),
    supporting_job_ids: z.array(z.string()).min(1),
    matched_interests: z.array(z.string()),
    technologies: z.array(z.string()).min(1),
    estimated_hours: z.number().positive(),
    difficulty: SkillLevelSchema,
    core_features: z.array(z.string()).min(1),
    stretch_features: z.array(z.string()),
    milestones: z.array(LegacyMilestoneSchema).min(1),
    portfolio_deliverables: z.array(DeliverableSchema).min(1),
    tradeoffs: z.array(z.string()),
    proposed_scores: ScoresSchema,
    score_adjustments: z.array(ScoreAdjustmentSchema),
    scores: ScoresSchema,
    weighted_score: z.number(),
    score_rationale: z.string(),
    feasibility_warnings: z.array(z.string()),
  })
  .strict();
export type RecommendationV1 = z.infer<typeof RecommendationV1Schema>;

/**
 * Time plan computed by code (never by the model) from the profile's availability and the
 * core milestone hours. See docs/planning-contract.md.
 */
export const PlanSummarySchema = z
  .object({
    available_hours: z.number().positive(),
    target_fraction: z.number().positive().max(1),
    target_core_hours: z.number().positive(),
    core_hours: z.number().positive(),
    buffer_hours: z.number().min(0),
    buffer_percent: z.number().int().min(0).max(100),
    within_target: z.boolean(),
    model_estimated_core_hours: z.number(),
    stretch_estimated_hours: z.number().positive().nullable(),
  })
  .strict();
export type PlanSummary = z.infer<typeof PlanSummarySchema>;

/**
 * Schema-v2 recommendation (plan-v1 contract):
 * - estimated_hours = plan.core_hours = sum of core milestone hours (first task included, stretch excluded)
 * - milestones are core-only; first_task belongs to one of them
 */
export const RecommendationSchema = RecommendationV1Schema.extend({
  milestones: z.array(CoreMilestoneSchema).min(1),
  scope_boundaries: z.array(z.string()).min(1),
  first_task: FirstTaskSchema,
  plan: PlanSummarySchema,
}).strict();
export type Recommendation = z.infer<typeof RecommendationSchema>;

export const RejectedCandidateSchema = z
  .object({ candidate_id: z.string(), title: z.string(), reasons: z.array(z.string()).min(1) })
  .strict();
export type RejectedCandidate = z.infer<typeof RejectedCandidateSchema>;

export const RunModeSchema = z.enum(["live", "mock"]);

/** Schema-v1 structured report (before ready-to-start plans). Kept so historical reports stay readable. */
export const StructuredReportV1Schema = z
  .object({
    schema_version: z.literal("1"),
    generator: z.literal("structured"),
    mode: RunModeSchema,
    model: z.string(),
    profile_id: z.string(),
    synthetic_input: z.boolean(),
    target_roles: z.array(z.string()).min(1),
    time_budget: z
      .object({ hours_per_week: z.number(), weeks: z.number(), total_hours: z.number() })
      .strict(),
    experience_band: SkillLevelSchema,
    profile_summary: z
      .object({
        strengths: z.array(z.string()),
        potential_gaps: z.array(z.string()),
        uncertainties: z.array(z.string()),
      })
      .strict(),
    job_analysis: z.array(RequirementReportSchema),
    capabilities: z.array(CapabilityReportSchema),
    gaps: z.array(GapReportSchema),
    recommendations: z.array(RecommendationV1Schema).max(3),
    rejected_candidates: z.array(RejectedCandidateSchema),
    warnings: z.array(z.string()),
    limitations: z.array(z.string()),
  })
  .strict();
export type StructuredReportV1 = z.infer<typeof StructuredReportV1Schema>;

/**
 * Present only on a report produced by planning ONE concept the user selected from a provisional shortlist.
 * Such a report holds at most that one plan; it was not ranked against the other concepts, which were never planned.
 */
export const SelectionSchema = z
  .object({
    basis: z.literal("user_selected_concept"),
    workflow_id: z.string(),
    concept_id: z.string(),
    concept_title: z.string(),
    shortlist_concept_count: z.number().int().min(1),
    shortlist_generated_at: z.string(),
  })
  .strict();
export type Selection = z.infer<typeof SelectionSchema>;

/** Schema-v2 structured report: every recommendation carries a ready-to-start plan. */
export const StructuredReportSchema = StructuredReportV1Schema.extend({
  schema_version: z.literal("2"),
  planning_policy: z
    .object({ contract_version: z.string(), target_fraction: z.number().positive().max(1) })
    .strict(),
  recommendations: z.array(RecommendationSchema).max(3),
  selection: SelectionSchema.optional(),
}).strict();
export type StructuredReport = z.infer<typeof StructuredReportSchema>;

/** Any readable structured report, dispatched on schema_version. */
export const AnyStructuredReportSchema = z.discriminatedUnion("schema_version", [
  StructuredReportV1Schema,
  StructuredReportSchema,
]);
export type AnyStructuredReport = z.infer<typeof AnyStructuredReportSchema>;

export const BaselineReportSchema = z
  .object({
    schema_version: z.literal("1"),
    generator: z.literal("baseline"),
    mode: RunModeSchema,
    model: z.string(),
    profile_id: z.string(),
    synthetic_input: z.boolean(),
    prompt_template: z.string(),
    recommendations: z.array(BaselineRecommendationSchema),
  })
  .strict();
export type BaselineReport = z.infer<typeof BaselineReportSchema>;
