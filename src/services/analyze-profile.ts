import type { Profile } from "../schemas/profile.ts";
import {
  ProfileAnalysisLlmSchema,
  type CapabilityReport,
  type CapabilityStatus,
  type GapReport,
  type ProfileAnalysisLlm,
  type ProfileEvidence,
  type RequirementReport,
} from "../schemas/recommendation.ts";
import { containsExcerpt, unique } from "../utils/text.ts";
import { UNTRUSTED_DATA_RULES, untrustedBlock, type LlmSession } from "./llm.ts";

export const ANALYZE_PROFILE_STAGE = "analyze-profile";

const SYSTEM = `You compare a developer's self-reported profile against requirements extracted from target job descriptions, for a career project-planning tool.

Epistemic rules (critical):
- Self-assessed skill levels are CLAIMS, not verified ability.
- Project descriptions and evidence are USER-PROVIDED descriptions, not independently verified implementations.
- Never describe anything as verified, proven or mastered. Do not infer mastery from the mere presence of a technology in a list.

Part 1 - capabilities. For each requirement the profile relates to (and each notable claimed skill), give a status:
- "demonstrated_from_user_description": a user-described project explicitly describes doing it. Cite the project with a VERBATIM excerpt from its name, description, technologies or evidence.
- "claimed_only": listed as a skill, no project describes using it. Cite the skill (excerpt = the skill name).
- "not_evidenced": nothing in the profile mentions it.
- "unknown": the profile is too ambiguous to tell.

Part 2 - gaps. Prioritized potential gaps between the profile and the requirements (at most 15):
- Reference requirement ids ("req-N") from the supplied list only.
- classification: not_evidenced | claimed_only | partially_demonstrated | unknown.
- existing_profile_evidence: short notes on related profile content (may be empty).
- why_it_matters: tie it to the specific job text, not to the industry in general.
- confidence (low/medium/high) reflects how sure you are this is a real gap given sparse self-reported data. No percentages, no hiring probabilities.
- priority reflects how many supplied jobs ask for it and how central it is to the target roles.

Part 3 - existing_project_themes: for each existing project, its themes, so new projects avoid duplicating it.
Part 4 - uncertainties: what the profile does not let you judge.

${UNTRUSTED_DATA_RULES}`;

/**
 * The profile and requirement data sent to the profile-analysis stage. Shared by the original and the compact
 * prompt so both receive exactly the same (complete, untruncated) profile.
 */
export function profileAnalysisData(profile: Profile, requirements: RequirementReport[]) {
  const profileData = {
    education_level: profile.education_level,
    target_roles: profile.target_roles,
    skills: profile.skills,
    existing_projects: profile.existing_projects.map((p) => ({
      name: p.name,
      description: p.description,
      technologies: p.technologies,
      evidence: p.evidence,
    })),
    interests: profile.interests,
  };
  const reqData = requirements.map((r) => ({
    id: r.id,
    name: r.name,
    category: r.category,
    requirement_type: r.requirement_type,
    coverage: r.coverage,
  }));
  return { profileData, reqData };
}

export function buildProfileAnalysisPrompt(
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
      'Analyze capabilities and gaps. Use gap ids "gap-1", "gap-2", ...',
    ].join("\n\n"),
  };
}

export interface ProfileAnalysisResult {
  capabilities: CapabilityReport[];
  gaps: GapReport[];
  strengths: string[];
  projectThemes: { project_name: string; themes: string[] }[];
  uncertainties: string[];
  warnings: string[];
}

function projectText(p: Profile["existing_projects"][number]): string {
  return [p.name, p.description, p.technologies.join(", "), ...p.evidence].join("\n");
}

/** True when the cited excerpt really appears in the named skill or project of the profile. */
export function verifyProfileEvidence(ev: ProfileEvidence, profile: Profile): boolean {
  const name = ev.source_name.trim().toLowerCase();
  if (ev.source === "skill") {
    const skill = profile.skills.find((s) => s.name.toLowerCase() === name);
    return !!skill && containsExcerpt(`${skill.name} ${skill.self_assessed_level}`, ev.excerpt);
  }
  const project = profile.existing_projects.find((p) => p.name.toLowerCase() === name);
  return !!project && containsExcerpt(projectText(project), ev.excerpt);
}

const PRIORITY_ORDER = { high: 0, medium: 1, low: 2 } as const;
const CONFIDENCE_ORDER = { high: 0, medium: 1, low: 2 } as const;

/**
 * Deterministic post-processing of the profile analysis:
 * - verifies cited profile excerpts exist in the profile,
 * - downgrades capability statuses that are not backed by verified excerpts,
 * - keeps only gaps that reference known requirements and derives their job evidence,
 * - orders gaps deterministically.
 */
export function postProcessProfileAnalysis(
  llm: ProfileAnalysisLlm,
  profile: Profile,
  requirements: RequirementReport[],
): ProfileAnalysisResult {
  const warnings: string[] = [];
  const reqById = new Map(requirements.map((r) => [r.id, r]));

  const capabilities: CapabilityReport[] = llm.capabilities.map((cap) => {
    const unknownReqs = cap.requirement_ids.filter((id) => !reqById.has(id));
    if (unknownReqs.length > 0) {
      warnings.push(`Capability "${cap.name}": ignored unknown requirement id(s) ${unknownReqs.join(", ")}.`);
    }
    const evidence = cap.profile_evidence.filter((ev) => verifyProfileEvidence(ev, profile));
    if (evidence.length < cap.profile_evidence.length) {
      warnings.push(`Capability "${cap.name}": removed profile evidence not found in the profile.`);
    }
    const hasProject = evidence.some((e) => e.source === "project");
    const hasSkill = evidence.some((e) => e.source === "skill");
    let status: CapabilityStatus = cap.status;
    if (status === "demonstrated_from_user_description" && !hasProject) {
      status = hasSkill ? "claimed_only" : "not_evidenced";
    } else if (status === "claimed_only" && !hasSkill && !hasProject) {
      status = "not_evidenced";
    }
    if (status !== cap.status) {
      warnings.push(`Capability "${cap.name}": status downgraded from ${cap.status} to ${status} (no supporting excerpt).`);
    }
    return {
      name: cap.name,
      requirement_ids: cap.requirement_ids.filter((id) => reqById.has(id)),
      status,
      profile_evidence: evidence,
      note: cap.note,
    };
  });

  const seenGapIds = new Set<string>();
  const gaps: GapReport[] = [];
  for (const gap of llm.gaps) {
    const id = gap.id.trim();
    if (!id || seenGapIds.has(id)) {
      warnings.push(`Dropped gap "${gap.capability}": missing or duplicate id "${gap.id}".`);
      continue;
    }
    const reqIds = gap.requirement_ids.filter((r) => reqById.has(r));
    if (reqIds.length === 0) {
      warnings.push(`Dropped gap ${id} ("${gap.capability}"): it references no known requirement.`);
      continue;
    }
    seenGapIds.add(id);
    const reqs = reqIds.map((r) => reqById.get(r)!);
    gaps.push({
      id,
      capability: gap.capability,
      classification: gap.classification,
      confidence: gap.confidence,
      priority: gap.priority,
      requirement_ids: reqIds,
      relevant_job_ids: unique(reqs.flatMap((r) => r.supporting_job_ids)),
      job_evidence: reqs.flatMap((r) => r.evidence),
      existing_profile_evidence: gap.existing_profile_evidence,
      why_it_matters: gap.why_it_matters,
    });
  }
  gaps.sort(
    (a, b) =>
      PRIORITY_ORDER[a.priority] - PRIORITY_ORDER[b.priority] ||
      CONFIDENCE_ORDER[a.confidence] - CONFIDENCE_ORDER[b.confidence] ||
      b.relevant_job_ids.length - a.relevant_job_ids.length ||
      a.id.localeCompare(b.id, "en", { numeric: true }),
  );

  const strengths = capabilities
    .filter((c) => c.status === "demonstrated_from_user_description")
    .map((c) => {
      const projects = unique(c.profile_evidence.filter((e) => e.source === "project").map((e) => e.source_name));
      return `${c.name} (described in user-provided project${projects.length > 1 ? "s" : ""}: ${projects.join(", ")}; not independently verified)`;
    });

  // Every existing project must have themes so candidate generation can avoid duplicates.
  const knownProjects = new Map(profile.existing_projects.map((p) => [p.name.toLowerCase(), p]));
  const projectThemes = llm.existing_project_themes.filter((t) => knownProjects.has(t.project_name.toLowerCase()));
  for (const p of profile.existing_projects) {
    if (!projectThemes.some((t) => t.project_name.toLowerCase() === p.name.toLowerCase())) {
      projectThemes.push({ project_name: p.name, themes: p.technologies });
    }
  }

  return { capabilities, gaps, strengths, projectThemes, uncertainties: llm.uncertainties, warnings };
}

export async function analyzeProfile(
  session: LlmSession,
  profile: Profile,
  requirements: RequirementReport[],
): Promise<ProfileAnalysisResult> {
  const { system, user } = buildProfileAnalysisPrompt(profile, requirements);
  const llm = await session.generate(ANALYZE_PROFILE_STAGE, ProfileAnalysisLlmSchema, system, user);
  return postProcessProfileAnalysis(llm, profile, requirements);
}
