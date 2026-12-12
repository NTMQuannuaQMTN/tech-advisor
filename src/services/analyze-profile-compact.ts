/**
 * Compact profile analysis (stages B + C) for the shortlist workflow.
 *
 * Same input as the original stage (the complete, untruncated profile and the processed requirements) and the same
 * processed output (ProfileAnalysisResult), but a shorter model response:
 * - each supporting profile passage is written once in a `quotes` table and referenced by id;
 * - gaps reference quotes instead of free-text "existing evidence" notes;
 * - notes and explanations are asked to be short, and JSON compact.
 *
 * `adaptCompactProfileAnalysis` is the explicit adapter. It never invents content: quote ids that do not resolve are
 * reported and ignored, and every quote still goes through the original verification (it must appear verbatim in
 * the named skill or project). Unsupported statuses are downgraded by the unchanged `postProcessProfileAnalysis`.
 */
import type { Profile } from "../schemas/profile.ts";
import type { ProfileAnalysisLlm, ProfileEvidence, RequirementReport } from "../schemas/recommendation.ts";
import { ProfileAnalysisCompactLlmSchema, type ProfileAnalysisCompactLlm } from "../schemas/shortlist.ts";
import {
  postProcessProfileAnalysis,
  profileAnalysisData,
  verifyProfileEvidence,
  type ProfileAnalysisResult,
} from "./analyze-profile.ts";
import { UNTRUSTED_DATA_RULES, untrustedBlock, type LlmSession } from "./llm.ts";

export const ANALYZE_PROFILE_COMPACT_STAGE = "analyze-profile-compact";

const SYSTEM = `You compare a developer's self-reported profile with requirements extracted from target job descriptions, for a career project-planning tool. Be concise: use short notes and id references; do not repeat explanations.

Epistemic rules (critical):
- Self-assessed skill levels are CLAIMS, not verified ability.
- Project descriptions and evidence are USER-PROVIDED descriptions, not independently verified implementations.
- Never describe anything as verified, proven or mastered. Do not infer mastery from the mere presence of a technology in a list.

quotes - every profile passage you rely on, each listed ONCE with an id ("q1", "q2", ...):
- source "skill": source_name and text = the exact skill name.
- source "project": source_name = the exact project name; text = the shortest passage copied VERBATIM from that project's name, description, technologies or evidence that supports the point. Never paraphrase, shorten inside, or join separate passages.
- Refer to quotes only by id elsewhere.

capabilities - for each requirement the profile relates to (and each notable claimed skill):
- "demonstrated_from_user_description": a user-described project explicitly describes doing it; cite at least one project quote.
- "claimed_only": listed as a skill, no project describes using it; cite the skill quote.
- "not_evidenced": nothing in the profile mentions it; no quotes.
- "unknown": the profile is too ambiguous to tell.
- note: null unless a short clause adds something the status and quotes do not.

gaps - prioritized potential gaps between the profile and the requirements (at most 15). Do not leave out a relevant gap to save space:
- requirement_ids: "req-N" ids from the supplied list only.
- classification: not_evidenced | claimed_only | partially_demonstrated | unknown.
- quote_ids: related profile quotes (may be empty).
- why: one sentence tying it to the specific job text (job ids such as "job-001" are fine), not to the industry in general.
- confidence (low/medium/high): how sure you are this is a real gap given sparse self-reported data. No percentages, no hiring probabilities.
- priority: how many supplied jobs ask for it and how central it is to the target roles.

project_themes: for each existing project, a few short themes, so new projects avoid duplicating it.
uncertainties: short items on what the profile does not let you judge; do not restate the gaps.

Return compact JSON without indentation or line breaks.

${UNTRUSTED_DATA_RULES}`;

export function buildCompactProfileAnalysisPrompt(
  profile: Profile,
  requirements: RequirementReport[],
): { system: string; user: string } {
  const { profileData, reqData } = profileAnalysisData(profile, requirements);
  return {
    system: SYSTEM,
    user: [
      "Requirements extracted from the target job descriptions:",
      untrustedBlock("requirements", reqData),
      "Developer profile (self-reported):",
      untrustedBlock("profile", profileData),
      'Analyze capabilities and gaps. Use quote ids "q1", "q2", ... and gap ids "gap-1", "gap-2", ...',
    ].join("\n\n"),
  };
}

/** How a verified profile quote is listed in a gap's `existing_profile_evidence`: source plus the verbatim text. */
export function formatProfileQuote(ev: ProfileEvidence): string {
  return `${ev.source === "project" ? "Project" : "Skill"} “${ev.source_name}”: “${ev.excerpt}”`;
}

/**
 * Explicit adapter: compact model output → the unchanged processed analysis.
 * Capabilities and gaps keep their names, requirement references, statuses/classifications, confidence and priority.
 * Quote references become `profile_evidence` entries; the original post-processing then verifies every excerpt and
 * downgrades unsupported statuses. A gap's `existing_profile_evidence` lists only quotes that pass the same check.
 */
export function adaptCompactProfileAnalysis(
  compact: ProfileAnalysisCompactLlm,
  profile: Profile,
  requirements: RequirementReport[],
): ProfileAnalysisResult {
  const warnings: string[] = [];
  const quotes = new Map<string, ProfileEvidence>();
  for (const q of compact.quotes) {
    const id = q.id.trim();
    if (!id || quotes.has(id)) {
      warnings.push(`Ignored a profile quote with a missing or duplicate id "${q.id}".`);
      continue;
    }
    quotes.set(id, { source: q.source, source_name: q.source_name, excerpt: q.text });
  }
  const resolve = (owner: string, ids: string[]): ProfileEvidence[] => {
    const found: ProfileEvidence[] = [];
    const unknown: string[] = [];
    for (const raw of ids) {
      const ev = quotes.get(raw.trim());
      if (ev) found.push({ ...ev });
      else unknown.push(raw);
    }
    if (unknown.length > 0) warnings.push(`${owner}: ignored unknown quote id(s) ${unknown.join(", ")}.`);
    return found;
  };

  const v1Shape: ProfileAnalysisLlm = {
    capabilities: compact.capabilities.map((c) => ({
      name: c.name,
      requirement_ids: [...c.requirement_ids],
      status: c.status,
      profile_evidence: resolve(`Capability "${c.name}"`, c.quote_ids),
      note: c.note,
    })),
    gaps: compact.gaps.map((g) => ({
      id: g.id,
      capability: g.capability,
      requirement_ids: [...g.requirement_ids],
      classification: g.classification,
      existing_profile_evidence: [],
      why_it_matters: g.why,
      confidence: g.confidence,
      priority: g.priority,
    })),
    existing_project_themes: compact.project_themes.map((t) => ({ project_name: t.project_name, themes: [...t.themes] })),
    uncertainties: [...compact.uncertainties],
  };
  const processed = postProcessProfileAnalysis(v1Shape, profile, requirements);

  // The first gap with a given id is the one post-processing keeps.
  const gapQuoteIds = new Map<string, string[]>();
  for (const g of compact.gaps) if (!gapQuoteIds.has(g.id.trim())) gapQuoteIds.set(g.id.trim(), g.quote_ids);
  const gaps = processed.gaps.map((gap) => {
    const resolved = resolve(`Gap ${gap.id}`, gapQuoteIds.get(gap.id) ?? []);
    const verified = resolved.filter((ev) => verifyProfileEvidence(ev, profile));
    if (verified.length < resolved.length) warnings.push(`Gap ${gap.id}: removed profile quote(s) not found in the profile.`);
    return { ...gap, existing_profile_evidence: verified.map(formatProfileQuote) };
  });

  return { ...processed, gaps, warnings: [...warnings, ...processed.warnings] };
}

export async function analyzeProfileCompact(
  session: LlmSession,
  profile: Profile,
  requirements: RequirementReport[],
): Promise<ProfileAnalysisResult> {
  const { system, user } = buildCompactProfileAnalysisPrompt(profile, requirements);
  const llm = await session.generate(ANALYZE_PROFILE_COMPACT_STAGE, ProfileAnalysisCompactLlmSchema, system, user);
  return adaptCompactProfileAnalysis(llm, profile, requirements);
}
