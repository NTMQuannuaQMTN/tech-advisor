import { workRef, type Profile, type WorkExperience } from "../schemas/profile.ts";
import {
  ProfileAnalysisLlmSchema,
  type CapabilityReport,
  type CapabilityStatus,
  type GapReport,
  type ProfileAnalysisLlm,
  type ProfileEvidence,
  type ProfileEvidenceReport,
  type RequirementReport,
} from "../schemas/recommendation.ts";
import { containsExcerpt, unique } from "../utils/text.ts";
import { UNTRUSTED_DATA_RULES, untrustedBlock, type LlmSession } from "./llm.ts";
import { resolveEmploymentEvidence, withCapabilityFit } from "./work-evidence.ts";
export { classifyWorkExcerpt, resolveWorkCitation, workDisplayLabel, workEntryFingerprint } from "./work-evidence.ts";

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
 * Extra instructions, added to a profile-analysis system prompt ONLY when the profile has work experience, so the
 * prompts for profiles without it stay exactly as before.
 */
export const WORK_EXPERIENCE_RULES = `Work experience (this profile has work_experience entries):
- Each entry (ref "work-1", "work-2", ...) is a USER-PROVIDED description of a job, internship or organizational role. It is separate from personal projects and is not verified employment or ability.
- It can support "demonstrated_from_user_description" exactly like a project passage. Cite it with source "employment", source_name = the entry's ref (e.g. "work-2"), and a passage copied VERBATIM from its employer, role or description.
- Keep the distinctions the text makes. Work described as ongoing, planned or intended ("currently", "will", "planning to") is not completed work. Work done within or with a team ("collaborating", "as part of a team", "contributed to") is team participation, not sole ownership, unless the text says the developer did it alone.
- Do not raise a skill level or infer competence the text does not describe. A skill that is not mentioned is "not_evidenced" or "unknown"; never treat the absence of a mention as proof that the developer lacks it.`;

export function hasWorkExperience(profile: Profile): profile is Profile & { work_experience: WorkExperience[] } {
  return (profile.work_experience?.length ?? 0) > 0;
}

/** Appends WORK_EXPERIENCE_RULES to a system prompt when (and only when) the profile has work experience. */
export function withWorkExperienceRules(system: string, profile: Profile): string {
  return hasWorkExperience(profile) ? `${system}

${WORK_EXPERIENCE_RULES}` : system;
}

/** Work entries as sent to the model: complete text with a stable ref, kept apart from projects. */
export function workExperienceData(profile: Profile) {
  return (profile.work_experience ?? []).map((w, i) => ({
    ref: workRef(i),
    employer: w.employer,
    role: w.role,
    period: w.period,
    description: w.description,
  }));
}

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
    // Present only when the profile has work experience (older profiles produce exactly the same data as before).
    ...(hasWorkExperience(profile) ? { work_experience: workExperienceData(profile) } : {}),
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
    system: withWorkExperienceRules(SYSTEM, profile),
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

export type EvidenceResolution = { ok: true; evidence: ProfileEvidenceReport; warning: string | null } | { ok: false; warning: string | null };

/**
 * Verifies one cited excerpt against the named skill, project or work entry of the profile and returns the evidence as
 * stored. Skill and project evidence is returned unchanged. Employment evidence must name exactly one entry (see
 * resolveEmploymentEvidence) and is stored with its entry ref, fingerprint, display label, source passage and qualifier.
 */
export function resolveProfileEvidence(ev: ProfileEvidence, profile: Profile): EvidenceResolution {
  if (ev.source === "employment") return resolveEmploymentEvidence(ev, profile);
  const name = ev.source_name.trim().toLowerCase();
  let found: boolean;
  if (ev.source === "skill") {
    const skill = profile.skills.find((s) => s.name.toLowerCase() === name);
    found = !!skill && containsExcerpt(`${skill.name} ${skill.self_assessed_level}`, ev.excerpt);
  } else {
    const project = profile.existing_projects.find((p) => p.name.toLowerCase() === name);
    found = !!project && containsExcerpt(projectText(project), ev.excerpt);
  }
  return found ? { ok: true, evidence: ev, warning: null } : { ok: false, warning: null };
}

/** True when the cited excerpt really appears in the named skill, project or (uniquely named) work entry of the profile. */
export function verifyProfileEvidence(ev: ProfileEvidence, profile: Profile): boolean {
  return resolveProfileEvidence(ev, profile).ok;
}

/** Résumé-described experience: a project passage, or a work passage describing performed (not planned) work. */
export function isDescribedExperience(e: ProfileEvidenceReport): boolean {
  return (
    e.source === "project" ||
    (e.source === "employment" && (e.qualifier === undefined || e.qualifier === "performed") && e.shows_capability !== false)
  );
}
const isQualifiedWork = (e: ProfileEvidenceReport) =>
  e.source === "employment" && ((e.qualifier !== undefined && e.qualifier !== "performed") || e.shows_capability === false);
/** How evidence names its source for people: the display label for work entries, else the skill or project name. */
export const evidenceLabel = (e: ProfileEvidenceReport) => (e.source === "employment" ? (e.source_label ?? e.source_name) : e.source_name);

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
    const resolved = cap.profile_evidence.map((ev) => resolveProfileEvidence(ev, profile));
    for (const r of resolved) if (r.warning) warnings.push(`Capability "${cap.name}": ${r.warning}`);
    // A performed work passage counts for this capability only if it reports doing what the capability names.
    const evidence = resolved.flatMap((r) => (r.ok ? [withCapabilityFit(r.evidence, cap.name)] : []));
    if (evidence.length < cap.profile_evidence.length) {
      warnings.push(`Capability "${cap.name}": removed profile evidence not found in the profile.`);
    }
    // A described project or a described, performed work passage count as résumé-described (still not verified)
    // experience. Planned or uncertain work passages are kept, with their limitation, but establish neither.
    const hasProject = evidence.some(isDescribedExperience);
    const qualifiedOnly = !hasProject && evidence.some(isQualifiedWork);
    const hasSkill = evidence.some((e) => e.source === "skill");
    let status: CapabilityStatus = cap.status;
    if (status === "demonstrated_from_user_description" && !hasProject) {
      // Planned work is not evidence that the developer lacks the skill: "unknown", never "not_evidenced".
      status = hasSkill ? "claimed_only" : qualifiedOnly ? "unknown" : "not_evidenced";
    } else if (status === "claimed_only" && !hasSkill && !hasProject) {
      status = qualifiedOnly ? "unknown" : "not_evidenced";
    }
    if (status !== cap.status) {
      const q = qualifiedOnly ? evidence.filter(isQualifiedWork) : [];
      const notShown = q.filter((e) => e.shows_capability === false && (e.qualifier ?? "performed") === "performed");
      warnings.push(
        q.length && notShown.length === q.length
          ? `Capability "${cap.name}": its work evidence does not show this capability being carried out (${notShown
              .map((e) => `${e.work_ref ?? e.source_name}: “${e.excerpt}”`)
              .join("; ")}), so it does not establish demonstrated experience; status downgraded from ${cap.status} to ${status}.`
          : q.length
          ? `Capability "${cap.name}": its work evidence describes ${q.some((e) => e.qualifier === "planned") ? "planned or intended work" : "work whose completion is uncertain"} (${q
              .map((e) => `${e.work_ref ?? e.source_name}: “${e.passage ?? e.excerpt}”`)
              .join("; ")}), not completed work, so it does not establish demonstrated experience; status downgraded from ${cap.status} to ${status}.`
          : `Capability "${cap.name}": status downgraded from ${cap.status} to ${status} (no supporting excerpt).`,
      );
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
      // Only performed work passages are listed: planned or uncertain ones never present as demonstrated experience.
      const work = unique(c.profile_evidence.filter((e) => e.source === "employment" && isDescribedExperience(e)).map(evidenceLabel));
      const where = [
        ...(projects.length ? [`user-provided project${projects.length > 1 ? "s" : ""}: ${projects.join(", ")}`] : []),
        ...(work.length ? [`user-provided work experience: ${work.join(", ")}`] : []),
      ];
      return `${c.name} (described in ${where.join("; ")}; not independently verified)`;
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
