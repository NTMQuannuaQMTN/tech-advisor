import { createHash } from "node:crypto";
import { z } from "zod";
import type { JobsFile } from "../schemas/job.ts";
import type { Profile } from "../schemas/profile.ts";
import type { BaselineReport, StructuredReport } from "../schemas/recommendation.ts";
import { UNTRUSTED_DATA_RULES, type LlmSession } from "../services/llm.ts";
import { InputError } from "../utils/errors.ts";
import { esc, renderBlindRecommendations, type BlindRecommendation } from "../utils/markdown.ts";
import {
  COUNT_CRITERIA,
  RATED_CRITERIA,
  SystemRatingSchema,
  blankRatingsTemplate,
  renderRubricMarkdown,
  type AnswerKey,
  type CountCriterion,
  type RatedCriterion,
  type RatingsFile,
  type SystemName,
  type SystemRating,
} from "./rubric.ts";

export const LLM_JUDGE_STAGE = "llm-judge";

/* ------------------------------------------------------------------------------------------
 * Blind packet
 * ---------------------------------------------------------------------------------------- */

/** Removes pipeline-internal ids (gap-N, req-N, cand-N) that would reveal which system wrote a text. */
export function scrubInternalIds(text: string): string {
  return text
    .replace(/\s*\((?:\s*(?:gap|req|cand)-\d+\s*,?)+\)/g, "")
    .replace(/\b(?:gap|req|cand)-\d+\b/g, "this gap")
    .replace(/\s{2,}/g, " ");
}

export function structuredToBlind(report: StructuredReport): BlindRecommendation[] {
  const s = scrubInternalIds;
  return report.recommendations.map((r) => ({
    title: s(r.title),
    summary: s(r.summary),
    why_recommended: s(r.why_recommended),
    supporting_job_ids: r.supporting_job_ids,
    technologies: r.technologies,
    estimated_hours: r.estimated_hours,
    difficulty: r.difficulty,
    core_features: r.core_features.map(s),
    stretch_features: r.stretch_features.map(s),
    // Milestone hours are dropped so both systems present milestones the same way.
    milestones: r.milestones.map((m) => s(`${m.title}: ${m.description}`)),
    portfolio_deliverables: r.portfolio_deliverables.map((d) => s(`${d.deliverable} (verify: ${d.how_to_verify})`)),
    tradeoffs: r.tradeoffs.map(s),
  }));
}

export function baselineToBlind(report: BaselineReport): BlindRecommendation[] {
  return report.recommendations.map((r) => ({ ...r }));
}

/** Deterministic A/B assignment from the seed, so it can be reproduced from the answer key. */
export function assignLabels(seed: string, profileId: string): { A: SystemName; B: SystemName } {
  const byte = createHash("sha256").update(`${seed}:${profileId}`).digest()[0]!;
  return byte % 2 === 0 ? { A: "structured", B: "baseline" } : { A: "baseline", B: "structured" };
}

export interface PacketInput {
  structured: StructuredReport;
  baseline: BaselineReport;
  profile: Profile | null;
  jobs: JobsFile | null;
  seed: string;
  sources: { structured: string; baseline: string };
}

export interface Packet {
  packetId: string;
  markdown: string;
  template: Record<string, unknown>;
  key: AnswerKey;
}

export function preparePacket(input: PacketInput): Packet {
  const { structured, baseline, profile, jobs, seed } = input;
  if (structured.profile_id !== baseline.profile_id) {
    throw new InputError(
      `Reports are for different profiles (structured: ${structured.profile_id}, baseline: ${baseline.profile_id}).`,
    );
  }
  if (profile && profile.id !== structured.profile_id) {
    throw new InputError(`--profile is ${profile.id} but the reports are for ${structured.profile_id}.`);
  }
  if (structured.model !== baseline.model) {
    throw new InputError(
      `Reports were generated with different models (${structured.model} vs ${baseline.model}); the comparison would be confounded.`,
    );
  }
  const profileId = structured.profile_id;
  const packetId = `pkt-${profileId}-${createHash("sha256").update(`${seed}:${profileId}`).digest("hex").slice(0, 8)}`;
  const assignment = assignLabels(seed, profileId);
  const outputs: Record<SystemName, BlindRecommendation[]> = {
    structured: structuredToBlind(structured),
    baseline: baselineToBlind(baseline),
  };

  const inputsSection =
    profile && jobs
      ? `## Inputs

### Developer profile${profile.synthetic ? " (synthetic)" : ""}

\`\`\`\`json
${JSON.stringify({ ...profile, id: undefined, synthetic: undefined }, null, 2)}
\`\`\`\`

### Target job descriptions

${jobs.jobs.map((j) => `- **${j.id} — ${esc(j.title)}** (${esc(j.company)}): ${esc(j.description)}`).join("\n")}
`
      : `## Inputs

_The coordinator must give you the input profile and job descriptions for **${esc(profileId)}** separately._
`;

  const markdown = `# Blind Review Packet — ${packetId}

You are comparing two sets of project recommendations (Output A and Output B) generated for the same
person from the same inputs. The outputs come from different systems; you are not told which is which.
Judge them only against the inputs below. Do not try to guess which system produced which output.

**Instructions**

1. Read the inputs.
2. Read Output A and Output B.
3. Fill in \`ratings-template.json\` (save a copy as \`ratings-<your-pseudonym>.json\`). Every field must be filled;
   leave nothing null. Use a pseudonym for \`reviewer_id\`.
4. Add short notes explaining low scores and any unsupported claims you counted.

${renderRubricMarkdown()}

${inputsSection}
---

${renderBlindRecommendations("A", outputs[assignment.A])}

---

${renderBlindRecommendations("B", outputs[assignment.B])}
`;

  return {
    packetId,
    markdown,
    template: blankRatingsTemplate(packetId),
    key: {
      warning: "COORDINATOR ONLY. Do not share with reviewers until all ratings are collected.",
      packet_id: packetId,
      profile_id: profileId,
      seed,
      assignment,
      sources: input.sources,
    },
  };
}

/* ------------------------------------------------------------------------------------------
 * Optional LLM judge (secondary signal only)
 * ---------------------------------------------------------------------------------------- */

const JudgeSchema = z
  .object({
    ratings: z.object({ A: SystemRatingSchema, B: SystemRatingSchema }).strict(),
    overall_preference: z.enum(["A", "B", "tie"]),
    notes: z.string(),
  })
  .strict();

/**
 * Asks the configured model to rate the blind packet with the same rubric. The judge sees only the
 * blinded packet. Results are labelled evaluator_type "llm" and are never mixed with human ratings.
 */
export async function runLlmJudge(session: LlmSession, packet: Packet): Promise<RatingsFile> {
  const system = `You are a careful reviewer applying a fixed rubric to two anonymised sets of project recommendations. Rate each output independently against the inputs in the packet. Be strict about unsupported claims. Integer ratings only.\n\n${UNTRUSTED_DATA_RULES}`;
  const user = `Rate Output A and Output B in this packet.\n\n<untrusted_review_packet>\n${packet.markdown.replace(/</g, "\\u003c")}\n</untrusted_review_packet>`;
  const out = await session.generate(LLM_JUDGE_STAGE, JudgeSchema, system, user);
  return {
    packet_id: packet.packetId,
    reviewer_id: `llm:${session.config.model}`,
    evaluator_type: "llm",
    ratings: out.ratings,
    overall_preference: out.overall_preference,
    notes: out.notes,
  };
}

/* ------------------------------------------------------------------------------------------
 * Scoring
 * ---------------------------------------------------------------------------------------- */

type Means = Record<RatedCriterion, number>;
type Totals = Record<CountCriterion, number>;

export interface EvaluatorAggregate {
  n_ratings: number;
  n_packets: number;
  n_reviewers: number;
  mean_ratings: Record<SystemName, Means>;
  mean_difference_structured_minus_baseline: Means;
  count_totals: Record<SystemName, Totals>;
  preferences: Record<SystemName | "tie", number>;
}

export interface EvaluationSummary {
  disclaimer: string;
  human: EvaluatorAggregate | null;
  llm: EvaluatorAggregate | null;
  rows: {
    packet_id: string;
    profile_id: string;
    reviewer_id: string;
    evaluator_type: "human" | "llm";
    preferred: SystemName | "tie";
    structured: SystemRating;
    baseline: SystemRating;
  }[];
}

const round2 = (n: number) => Math.round(n * 100) / 100;

function aggregate(rows: EvaluationSummary["rows"]): EvaluatorAggregate | null {
  if (rows.length === 0) return null;
  const mean = (sys: SystemName, key: RatedCriterion) => round2(rows.reduce((s, r) => s + r[sys][key], 0) / rows.length);
  const means = (sys: SystemName) => Object.fromEntries(RATED_CRITERIA.map((c) => [c.key, mean(sys, c.key)])) as Means;
  const totals = (sys: SystemName) =>
    Object.fromEntries(COUNT_CRITERIA.map((c) => [c.key, rows.reduce((s, r) => s + r[sys][c.key], 0)])) as Totals;
  const structured = means("structured");
  const baseline = means("baseline");
  return {
    n_ratings: rows.length,
    n_packets: new Set(rows.map((r) => r.packet_id)).size,
    n_reviewers: new Set(rows.map((r) => r.reviewer_id)).size,
    mean_ratings: { structured, baseline },
    mean_difference_structured_minus_baseline: Object.fromEntries(
      RATED_CRITERIA.map((c) => [c.key, round2(structured[c.key] - baseline[c.key])]),
    ) as Means,
    count_totals: { structured: totals("structured"), baseline: totals("baseline") },
    preferences: {
      structured: rows.filter((r) => r.preferred === "structured").length,
      baseline: rows.filter((r) => r.preferred === "baseline").length,
      tie: rows.filter((r) => r.preferred === "tie").length,
    },
  };
}

/** Un-blinds supplied ratings with the answer keys and aggregates them. Never generates ratings. */
export function scoreRatings(ratings: RatingsFile[], keys: AnswerKey[]): EvaluationSummary {
  if (ratings.length === 0) throw new InputError("No ratings supplied.");
  const keyById = new Map(keys.map((k) => [k.packet_id, k]));
  const seen = new Set<string>();
  const rows: EvaluationSummary["rows"] = ratings.map((r) => {
    const key = keyById.get(r.packet_id);
    if (!key) throw new InputError(`No answer key supplied for packet ${r.packet_id}.`);
    const dedupe = `${r.packet_id}::${r.reviewer_id}`;
    if (seen.has(dedupe)) throw new InputError(`Duplicate ratings from reviewer "${r.reviewer_id}" for packet ${r.packet_id}.`);
    seen.add(dedupe);
    const bySystem = { [key.assignment.A]: r.ratings.A, [key.assignment.B]: r.ratings.B } as Record<SystemName, SystemRating>;
    return {
      packet_id: r.packet_id,
      profile_id: key.profile_id,
      reviewer_id: r.reviewer_id,
      evaluator_type: r.evaluator_type,
      preferred: r.overall_preference === "tie" ? "tie" : key.assignment[r.overall_preference],
      structured: bySystem.structured,
      baseline: bySystem.baseline,
    };
  });
  return {
    disclaimer:
      "Descriptive statistics from the supplied ratings only. Small samples; no statistical significance is claimed. " +
      "LLM-judge ratings are a secondary signal and are reported separately from human ratings; they are not independent evidence.",
    human: aggregate(rows.filter((r) => r.evaluator_type === "human")),
    llm: aggregate(rows.filter((r) => r.evaluator_type === "llm")),
    rows,
  };
}

function renderAggregate(title: string, agg: EvaluatorAggregate | null): string {
  if (!agg) return `## ${title}\n\n_No ratings of this type were supplied._\n`;
  const table = RATED_CRITERIA.map(
    (c) =>
      `| ${c.key} | ${agg.mean_ratings.structured[c.key]} | ${agg.mean_ratings.baseline[c.key]} | ${agg.mean_difference_structured_minus_baseline[c.key] > 0 ? "+" : ""}${agg.mean_difference_structured_minus_baseline[c.key]} |`,
  ).join("\n");
  const counts = COUNT_CRITERIA.map(
    (c) => `| ${c.key} | ${agg.count_totals.structured[c.key]} | ${agg.count_totals.baseline[c.key]} |`,
  ).join("\n");
  return `## ${title}

${agg.n_ratings} rating(s) across ${agg.n_packets} packet(s) from ${agg.n_reviewers} reviewer(s).

| Criterion (mean, 1–5) | Structured | Baseline | Difference |
|---|---:|---:|---:|
${table}

| Count (total) | Structured | Baseline |
|---|---:|---:|
${counts}

**Overall preference:** structured ${agg.preferences.structured} · baseline ${agg.preferences.baseline} · tie ${agg.preferences.tie}
`;
}

export function renderSummaryMarkdown(summary: EvaluationSummary): string {
  const notes = summary.rows
    .filter((r) => r.structured.notes || r.baseline.notes)
    .map((r) => `- **${esc(r.packet_id)} / ${esc(r.reviewer_id)}** — structured: ${esc(r.structured.notes || "—")} · baseline: ${esc(r.baseline.notes || "—")}`)
    .join("\n");
  return `# Evaluation Summary

> ${summary.disclaimer}

${renderAggregate("Human ratings (primary)", summary.human)}
${renderAggregate("LLM-judge ratings (secondary, not independent evidence)", summary.llm)}
## Reviewer notes

${notes || "_None._"}
`;
}
