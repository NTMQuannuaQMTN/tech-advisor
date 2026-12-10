import { z } from "zod";
import { MAX_PROJECT_DESCRIPTION_CHARS, MAX_PROJECT_TEXT_CHARS, projectTextSize } from "../shared/input-limits.mjs";
export { MAX_PROJECT_DESCRIPTION_CHARS, MAX_PROJECT_TEXT_CHARS } from "../shared/input-limits.mjs";

/**
 * Developer profile input.
 *
 * Design notes:
 * - `.strict()` rejects unknown keys so we never silently ingest extra personal data
 *   (names, emails, addresses). Only fields needed for recommendations are allowed.
 * - Self-assessed skill levels are CLAIMS. Project descriptions are USER-PROVIDED EVIDENCE.
 *   Nothing in this schema is independently verified.
 */

export const IdSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9_-]+$/, "ids may only contain letters, digits, '_' and '-'");

const ShortText = z.string().trim().min(1).max(120);
const LongText = z.string().trim().min(1).max(MAX_PROJECT_DESCRIPTION_CHARS);

export const SkillLevelSchema = z.enum(["beginner", "intermediate", "advanced"]);
export type SkillLevel = z.infer<typeof SkillLevelSchema>;

export const SkillSchema = z
  .object({
    name: ShortText,
    self_assessed_level: SkillLevelSchema,
  })
  .strict();

export const ExistingProjectSchema = z
  .object({
    name: ShortText,
    description: LongText,
    technologies: z.array(ShortText).max(30),
    evidence: z.array(z.string().trim().min(1).max(400)).max(20),
    repository_url: z.url().nullable(),
  })
  .strict();

export const MAX_HOURS_PER_WEEK = 60;
export const MAX_DURATION_WEEKS = 26;

export const ProfileSchema = z
  .object({
    id: IdSchema,
    /** Marks fabricated example profiles so they are never mistaken for real people. */
    synthetic: z.boolean().optional(),
    education_level: ShortText,
    target_roles: z.array(ShortText).min(1, "at least one target role is required").max(5),
    skills: z.array(SkillSchema).max(50),
    existing_projects: z.array(ExistingProjectSchema).max(20),
    interests: z.array(ShortText).max(20),
    available_hours_per_week: z
      .number()
      .positive("available_hours_per_week must be greater than 0")
      .max(MAX_HOURS_PER_WEEK, `available_hours_per_week must be at most ${MAX_HOURS_PER_WEEK}`),
    project_duration_weeks: z
      .number()
      .int("project_duration_weeks must be a whole number")
      .min(1, "project_duration_weeks must be at least 1")
      .max(MAX_DURATION_WEEKS, `project_duration_weeks must be at most ${MAX_DURATION_WEEKS}`),
    constraints: z.array(z.string().trim().min(1).max(300)).max(20),
  })
  .strict()
  .superRefine((profile, ctx) => {
    if (projectTextSize(profile.existing_projects) > MAX_PROJECT_TEXT_CHARS) {
      ctx.addIssue({ code: "custom", path: ["existing_projects"], message: `Combined project text must be at most ${MAX_PROJECT_TEXT_CHARS} characters; no content was truncated.` });
    }
    const seen = new Set<string>();
    for (const role of profile.target_roles) {
      const key = role.toLowerCase();
      if (seen.has(key)) {
        ctx.addIssue({ code: "custom", path: ["target_roles"], message: `duplicate target role: "${role}"` });
      }
      seen.add(key);
    }
    const projectNames = new Set<string>();
    for (const p of profile.existing_projects) {
      const key = p.name.toLowerCase();
      if (projectNames.has(key)) {
        ctx.addIssue({ code: "custom", path: ["existing_projects"], message: `duplicate project name: "${p.name}"` });
      }
      projectNames.add(key);
    }
    const total = profile.available_hours_per_week * profile.project_duration_weeks;
    if (total < 4) {
      ctx.addIssue({
        code: "custom",
        path: ["available_hours_per_week"],
        message: `total time budget (${total}h) is too small for a portfolio project (minimum 4h)`,
      });
    }
  });

export type Profile = z.infer<typeof ProfileSchema>;

export function totalHourBudget(profile: Profile): number {
  return profile.available_hours_per_week * profile.project_duration_weeks;
}

/**
 * Rough experience band used only for complexity guardrails.
 * Derived from user-provided claims and evidence; it is NOT a verified assessment.
 */
export function estimateExperienceBand(profile: Profile): SkillLevel {
  const projectsWithEvidence = profile.existing_projects.filter((p) => p.evidence.length > 0).length;
  const levels = profile.skills.map((s) => s.self_assessed_level);
  const hasAdvanced = levels.includes("advanced");
  const hasIntermediate = hasAdvanced || levels.includes("intermediate");
  if (projectsWithEvidence >= 3 && hasAdvanced) return "advanced";
  if (projectsWithEvidence >= 1 && hasIntermediate) return "intermediate";
  return "beginner";
}
