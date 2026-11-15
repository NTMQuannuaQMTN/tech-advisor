import type { Job } from "../schemas/job.ts";
import {
  JobAnalysisLlmSchema,
  type JobAnalysisLlm,
  type RequirementReport,
} from "../schemas/recommendation.ts";
import { LlmOutputError } from "../utils/errors.ts";
import { containsExcerpt, unique } from "../utils/text.ts";
import { UNTRUSTED_DATA_RULES, untrustedBlock, type LlmSession } from "./llm.ts";

export const ANALYZE_JOBS_STAGE = "analyze-jobs";

const SYSTEM = `You analyze software job descriptions for a career project-planning tool.

Extract the capabilities the supplied job descriptions ask for:
- technical skills, engineering concepts, tools/frameworks, and expected practical capabilities.
- Mark "explicit" when the text states it directly; "inferred" only when it is a direct, conservative implication of specific text (and cite that text).
- Every requirement needs at least one evidence entry: a job_id and an excerpt copied VERBATIM from that job's description. Do not paraphrase excerpts.
- List every supplied job that mentions the requirement, each with its own excerpt.
- Normalize obvious synonyms conservatively (e.g. "Postgres" -> "PostgreSQL") and explain merges in normalization_note; otherwise null. Do not merge distinct concepts.
- Use only the supplied text. Do not add requirements from general industry knowledge, do not generalize one posting to "the industry", and do not state market-demand statistics or employer preferences.
- Prefer specific requirements over vague ones. At most 40.

${UNTRUSTED_DATA_RULES}`;

export function buildJobAnalysisPrompt(jobs: Job[]): { system: string; user: string } {
  const data = jobs.map((j) => ({ id: j.id, title: j.title, company: j.company, description: j.description }));
  return {
    system: SYSTEM,
    user: `Extract requirements from these job descriptions. Return ids "req-1", "req-2", ...\n\n${untrustedBlock("job_descriptions", data)}`,
  };
}

export interface JobAnalysisResult {
  requirements: RequirementReport[];
  warnings: string[];
}

/**
 * Deterministic post-processing: keeps only evidence whose excerpt really appears in the cited
 * job description, derives supporting jobs and coverage from that evidence, and drops
 * requirements that cannot be traced to the input.
 */
export function postProcessJobAnalysis(llm: JobAnalysisLlm, jobs: Job[]): JobAnalysisResult {
  const warnings: string[] = [];
  const byId = new Map(jobs.map((j) => [j.id, j]));
  const seenIds = new Set<string>();
  const requirements: RequirementReport[] = [];

  for (const req of llm.requirements) {
    const id = req.id.trim();
    if (!id || seenIds.has(id)) {
      warnings.push(`Dropped requirement "${req.name}": missing or duplicate id "${req.id}".`);
      continue;
    }
    const evidence = req.evidence.filter((ev) => {
      const job = byId.get(ev.job_id);
      if (!job) {
        warnings.push(`Requirement ${id}: removed evidence citing unknown job id "${ev.job_id}".`);
        return false;
      }
      if (!containsExcerpt(job.description, ev.excerpt)) {
        warnings.push(`Requirement ${id}: removed evidence whose excerpt is not found in ${ev.job_id}.`);
        return false;
      }
      return true;
    });
    if (evidence.length === 0) {
      warnings.push(`Dropped requirement ${id} ("${req.name}"): no verifiable evidence in the supplied job descriptions.`);
      continue;
    }
    seenIds.add(id);
    const supporting = jobs.map((j) => j.id).filter((jid) => evidence.some((e) => e.job_id === jid));
    requirements.push({
      id,
      name: req.name,
      category: req.category,
      requirement_type: req.requirement_type,
      supporting_job_ids: unique(supporting),
      coverage: `${supporting.length} of ${jobs.length} supplied job description(s)`,
      evidence,
      normalization_note: req.normalization_note,
    });
  }

  if (requirements.length === 0) {
    throw new LlmOutputError("Job analysis produced no requirements traceable to the supplied job descriptions.");
  }
  return { requirements, warnings };
}

export async function analyzeJobs(session: LlmSession, jobs: Job[]): Promise<JobAnalysisResult> {
  const { system, user } = buildJobAnalysisPrompt(jobs);
  const llm = await session.generate(ANALYZE_JOBS_STAGE, JobAnalysisLlmSchema, system, user);
  return postProcessJobAnalysis(llm, jobs);
}
