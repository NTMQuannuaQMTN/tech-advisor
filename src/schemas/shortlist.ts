import { z } from "zod";
import { SkillLevelSchema } from "./profile.ts";
import {
  CapabilityReportSchema,
  CapabilityStatusSchema,
  ConfidenceSchema,
  GapClassificationSchema,
  GapReportSchema,
  LlmCandidateSchema,
  PrioritySchema,
  RequirementReportSchema,
  RunModeSchema,
} from "./recommendation.ts";
import { capabilityLabelProblem } from "./analysis-labels.ts";

/* ------------------------------------------------------------------------------------------
 * Compact profile analysis (internal LLM contract, stage "analyze-profile-compact").
 *
 * Each supporting profile passage is written once in `quotes` and referenced by id, instead of being repeated
 * inside every capability, and gaps reference quotes instead of carrying free-text "existing evidence" notes.
 * Enum vocabularies (capability status, gap classification, confidence, priority) are unchanged.
 * The explicit adapter in src/services/analyze-profile-compact.ts converts this into the unchanged processed
 * analysis (CapabilityReport / GapReport), applying the same verification as the original stage.
 * ---------------------------------------------------------------------------------------- */

export const CompactQuoteSchema = z
  .object({
    id: z.string().describe('Quote id: "q1", "q2", ...'),
    source: z.enum(["skill", "project", "employment"]),
    source_name: z.string().describe('Exact skill name or project name from the profile; for employment, the work entry ref ("work-1", ...).'),
    text: z.string().describe("Copied VERBATIM from that skill name, project (name, description, technologies, evidence) or work entry (employer, role, description)."),
  })
  .strict();
export type CompactQuote = z.infer<typeof CompactQuoteSchema>;

export const ProfileAnalysisCompactLlmSchema = z
  .object({
    quotes: z.array(CompactQuoteSchema).max(80),
    capabilities: z
      .array(
        z
          .object({
            name: z.string(),
            requirement_ids: z.array(z.string()),
            status: CapabilityStatusSchema,
            quote_ids: z.array(z.string()),
            note: z.string().nullable(),
          })
          .strict(),
      )
      .max(40),
    gaps: z
      .array(
        z
          .object({
            id: z.string().describe('Sequential id: "gap-1", "gap-2", ...'),
            capability: z.string(),
            requirement_ids: z.array(z.string()).min(1),
            classification: GapClassificationSchema,
            quote_ids: z.array(z.string()),
            why: z.string(),
            confidence: ConfidenceSchema,
            priority: PrioritySchema,
          })
          .strict(),
      )
      .max(15),
    project_themes: z.array(z.object({ project_name: z.string(), themes: z.array(z.string()) }).strict()),
    uncertainties: z.array(z.string()),
  })
  .strict()
  // Labels must be names, not status tokens (statuses are validated in their own fields). A failure here is a schema
  // mismatch, so it goes through the session's existing bounded parse attempts, then surfaces as an output error.
  .superRefine((a, ctx) => {
    a.capabilities.forEach((c, i) => {
      const problem = capabilityLabelProblem(c.name);
      if (problem) ctx.addIssue({ code: "custom", path: ["capabilities", i, "name"], message: `capability name ${problem}` });
    });
    a.gaps.forEach((g, i) => {
      const problem = capabilityLabelProblem(g.capability);
      if (problem) ctx.addIssue({ code: "custom", path: ["gaps", i, "capability"], message: `gap capability ${problem}` });
    });
  });
export type ProfileAnalysisCompactLlm = z.infer<typeof ProfileAnalysisCompactLlmSchema>;

/* ------------------------------------------------------------------------------------------
 * Provisional shortlist (stage "generate-concepts").
 *
 * A concept is NOT a plan: it has no milestones, hours, buffer, deliverables, stretch plan, first task or scores.
 * The schema is strict, so a response that smuggles plan fields in fails validation.
 * ---------------------------------------------------------------------------------------- */

export const ConceptLlmSchema = z
  .object({
    id: z.string().describe('Concept id: "concept-1", "concept-2", ...'),
    title: z.string(),
    description: z.string().describe("At most two sentences."),
    outcome: z.string().describe("One sentence: what the developer would be able to show at the end."),
    targeted_gap_ids: z.array(z.string()).min(1),
    supporting_job_ids: z.array(z.string()).min(1),
    technologies: z.array(z.string()).min(1).describe("Likely technologies."),
    difficulty: SkillLevelSchema,
    extends_existing_project: z
      .object({ project_name: z.string().nullable(), additional_scope: z.string().nullable() })
      .strict(),
    requires_paid_services: z.boolean(),
    fit: z.string().describe("One or two sentences on why it fits this developer and the target jobs."),
    key_tradeoff: z.string(),
    key_uncertainty: z.string(),
  })
  .strict();
export type ConceptLlm = z.infer<typeof ConceptLlmSchema>;

export const ConceptsLlmSchema = z
  .object({ concepts: z.array(ConceptLlmSchema).min(1).max(7), notes: z.string().nullable() })
  .strict();
export type ConceptsLlm = z.infer<typeof ConceptsLlmSchema>;

/** Stage "generate-plan": exactly one full candidate, using the unchanged plan-v1 candidate contract. */
export const SelectedPlanLlmSchema = z.object({ candidate: LlmCandidateSchema }).strict();
export type SelectedPlanLlm = z.infer<typeof SelectedPlanLlmSchema>;

export const SHORTLIST_CONTRACT_VERSION = "shortlist-v1";

export const ShortlistConceptSchema = z
  .object({
    concept_id: z.string(),
    /** Position in the model's response. Not a ranking. */
    model_order: z.number().int().min(1),
    provisional: z.literal(true),
    title: z.string(),
    description: z.string(),
    outcome: z.string(),
    technologies: z.array(z.string()),
    difficulty: SkillLevelSchema,
    targeted_gap_ids: z.array(z.string()),
    supporting_job_ids: z.array(z.string()),
    extends_existing_project: z
      .object({ project_name: z.string().nullable(), additional_scope: z.string().nullable() })
      .strict(),
    requires_paid_services: z.boolean(),
    fit: z.string(),
    key_tradeoff: z.string(),
    key_uncertainty: z.string(),
    /** False when the concept cannot be grounded (no known gap, or no cited job traceable through its gaps). */
    selectable: z.boolean(),
    blocking_reasons: z.array(z.string()),
    /** Signs that the full plan may fail existing planning checks. Advisory only; the full checks decide. */
    advisories: z.array(z.string()),
  })
  .strict();
export type ShortlistConcept = z.infer<typeof ShortlistConceptSchema>;

export const ShortlistSchema = z
  .object({
    contract_version: z.literal(SHORTLIST_CONTRACT_VERSION),
    stage: z.literal("shortlist"),
    status: z.literal("provisional"),
    generated_at: z.string(),
    mode: RunModeSchema,
    model: z.string(),
    profile_id: z.string(),
    synthetic_input: z.boolean(),
    target_roles: z.array(z.string()).min(1),
    time_budget: z.object({ hours_per_week: z.number(), weeks: z.number(), total_hours: z.number() }).strict(),
    experience_band: SkillLevelSchema,
    /** Labels of the jobs in this workflow's snapshot. Results are labelled from these, never from an editable form. */
    jobs: z.array(z.object({ id: z.string(), title: z.string(), company: z.string() }).strict()).min(1),
    profile_summary: z
      .object({ strengths: z.array(z.string()), potential_gaps: z.array(z.string()), uncertainties: z.array(z.string()) })
      .strict(),
    job_analysis: z.array(RequirementReportSchema),
    capabilities: z.array(CapabilityReportSchema),
    gaps: z.array(GapReportSchema),
    concepts: z.array(ShortlistConceptSchema),
    ordering_note: z.string(),
    warnings: z.array(z.string()),
    limitations: z.array(z.string()),
  })
  .strict();
export type Shortlist = z.infer<typeof ShortlistSchema>;
