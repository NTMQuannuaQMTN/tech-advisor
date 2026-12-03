import type { JobsFile } from "../schemas/job.ts";
import type { Profile } from "../schemas/profile.ts";
import { BaselineLlmSchema, type BaselineReport } from "../schemas/recommendation.ts";
import { UNTRUSTED_DATA_RULES, untrustedBlock, type LlmSession } from "../services/llm.ts";

export const BASELINE_STAGE = "baseline";
/** Recorded in run metadata. The baseline prompt itself is unchanged by the planning contract. */
export const BASELINE_PROMPT_VERSION = "baseline-v1";

/**
 * The generic prompt the structured pipeline is compared against. Deliberately simple:
 * no gap analysis, no ranking rubric, no feasibility rules.
 */
export const BASELINE_PROMPT =
  "Based on this student's profile and target jobs, recommend three technical projects that would improve their portfolio.";

// Only the data-handling safety rules are shared with the structured pipeline.
const SYSTEM = `You are a helpful assistant.\n\n${UNTRUSTED_DATA_RULES}`;

/** Same profile and job information the structured pipeline receives (ids/flags removed). */
export function buildBaselinePrompt(profile: Profile, jobsFile: JobsFile): { system: string; user: string } {
  const { id: _id, synthetic: _s, ...profileData } = profile;
  const jobs = jobsFile.jobs.map((j) => ({ id: j.id, title: j.title, company: j.company, description: j.description }));
  return {
    system: SYSTEM,
    user: [
      BASELINE_PROMPT,
      "Student profile:",
      untrustedBlock("profile", profileData),
      "Target jobs:",
      untrustedBlock("jobs", jobs),
    ].join("\n\n"),
  };
}

export async function runBaseline(
  session: LlmSession,
  profile: Profile,
  jobsFile: JobsFile,
  mode: "live" | "mock",
): Promise<BaselineReport> {
  const { system, user } = buildBaselinePrompt(profile, jobsFile);
  const out = await session.generate(BASELINE_STAGE, BaselineLlmSchema, system, user);
  return {
    schema_version: "1",
    generator: "baseline",
    mode,
    model: session.config.model,
    profile_id: profile.id,
    synthetic_input: profile.synthetic === true || jobsFile.jobs.some((j) => j.synthetic === true),
    prompt_template: BASELINE_PROMPT,
    recommendations: out.recommendations,
  };
}
