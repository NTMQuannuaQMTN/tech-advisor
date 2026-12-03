import { createHash } from "node:crypto";
import { z } from "zod";
import type { JobsFile } from "../schemas/job.ts";
import type { Profile } from "../schemas/profile.ts";
import type { AnyStructuredReport, BaselineReport } from "../schemas/recommendation.ts";
import { formatHours } from "../services/plan.ts";
import { UNTRUSTED_DATA_RULES, type LlmSession } from "../services/llm.ts";
import { InputError } from "../utils/errors.ts";
import { esc, renderBlindRecommendations, type BlindRecommendation } from "../utils/markdown.ts";
import {
  COMPARISONS,
  COUNT_CRITERIA,
  RATED_CRITERIA,
  SystemRatingSchema,
  blankRatingsTemplate,
  comparisonOf,
  renderRubricMarkdown,
  type AnswerKey,
  type ComparisonName,
  type CountCriterion,
  type PrimaryOf,
  type RatedCriterion,
  type RatingsFile,
  type ReferenceOf,
  type StructuredBaselineKey,
  type SystemName,
  type SystemRating,
  type TreatmentControlKey,
} from "./rubric.ts";

export const LLM_JUDGE_STAGE = "llm-judge";

/* ------------------------------------------------------------------------------------------
 * Blind packet
 * ---------------------------------------------------------------------------------------- */

/**
 * Removes pipeline-internal ids (gap-N, req-N, cand-N) that would reveal which system wrote a text.
 * Case-insensitive: models also write "Cand-2" or "GAP-3".
 */
export function scrubInternalIds(text: string): string {
  return text
    .replace(/\s*\((?:\s*(?:gap|req|cand)-\d+\s*,?)+\)/gi, "")
    .replace(/\b(?:gap|req|cand)-\d+\b/gi, "this gap")
    .replace(/\s{2,}/g, " ");
}

/**
 * Blind view of a structured report (schema v1 or v2). Plan fields (time plan, first task, scope
 * boundaries) appear only when the report actually contains them; nothing is inferred for v1.
 */
export function structuredToBlind(report: AnyStructuredReport): BlindRecommendation[] {
  const s = scrubInternalIds;
  if (report.schema_version === "2") {
    return report.recommendations.map((r) => ({
      title: s(r.title),
      summary: s(r.summary),
      why_recommended: s(r.why_recommended),
      supporting_job_ids: r.supporting_job_ids,
      technologies: r.technologies,
      estimated_hours: r.plan.core_hours,
      difficulty: r.difficulty,
      core_features: r.core_features.map(s),
      stretch_features: r.stretch_features.map(s),
      milestones: r.milestones.map((m) => s(`${m.title}: ${m.description}`)),
      portfolio_deliverables: r.portfolio_deliverables.map((d) => s(`${d.deliverable} (verify: ${d.how_to_verify})`)),
      tradeoffs: r.tradeoffs.map(s),
      time_plan:
        `core ~${formatHours(r.plan.core_hours)} h of ${formatHours(r.plan.available_hours)} h available; ` +
        `buffer ${formatHours(r.plan.buffer_hours)} h; optional stretch ` +
        (r.plan.stretch_estimated_hours === null ? "not estimated" : `~${formatHours(r.plan.stretch_estimated_hours)} h`),
      first_task: s(`${r.first_task.title} (~${formatHours(r.first_task.estimated_hours)} h). Done when: ${r.first_task.done_when}`),
      scope_boundaries: r.scope_boundaries.map(s),
    }));
  }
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

/** Deterministic A/B assignment of a pair of systems from the seed, reproducible from the answer key. */
export function assignPair<S extends SystemName>(seed: string, profileId: string, pair: readonly [S, S]): { A: S; B: S } {
  const byte = createHash("sha256").update(`${seed}:${profileId}`).digest()[0]!;
  return byte % 2 === 0 ? { A: pair[0], B: pair[1] } : { A: pair[1], B: pair[0] };
}

/** Structured vs baseline assignment (unchanged since the first packets, so old keys stay reproducible). */
export function assignLabels(seed: string, profileId: string): { A: "structured" | "baseline"; B: "structured" | "baseline" } {
  return assignPair(seed, profileId, ["structured", "baseline"]);
}

export interface PacketInput {
  structured: AnyStructuredReport;
  baseline: BaselineReport;
  profile: Profile | null;
  jobs: JobsFile | null;
  seed: string;
  sources: { structured: string; baseline: string };
}

export interface TreatmentControlPacketInput {
  treatment: AnyStructuredReport;
  control: AnyStructuredReport;
  profile: Profile | null;
  jobs: JobsFile | null;
  seed: string;
  sources: { treatment: string; control: string };
}

export interface Packet<K extends AnswerKey = AnswerKey> {
  packetId: string;
  markdown: string;
  template: Record<string, unknown>;
  key: K;
}

const KEY_WARNING = "COORDINATOR ONLY. Do not share with reviewers until all ratings are collected.";

interface PairableReport {
  profile_id: string;
  model: string;
}

/** Both reports must describe the same person and come from the same model, or the comparison is confounded. */
function checkPairable(
  names: [string, string],
  a: PairableReport,
  b: PairableReport,
  profile: Profile | null,
): void {
  if (a.profile_id !== b.profile_id) {
    throw new InputError(`Reports are for different profiles (${names[0]}: ${a.profile_id}, ${names[1]}: ${b.profile_id}).`);
  }
  if (profile && profile.id !== a.profile_id) {
    throw new InputError(`--profile is ${profile.id} but the reports are for ${a.profile_id}.`);
  }
  if (a.model !== b.model) {
    throw new InputError(
      `Reports were generated with different models (${a.model} vs ${b.model}); the comparison would be confounded.`,
    );
  }
}

function renderPacketMarkdown(
  packetId: string,
  profileId: string,
  profile: Profile | null,
  jobs: JobsFile | null,
  outputA: BlindRecommendation[],
  outputB: BlindRecommendation[],
): string {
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

  return `# Blind Review Packet — ${packetId}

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

${renderBlindRecommendations("A", outputA)}

---

${renderBlindRecommendations("B", outputB)}
`;
}

/** Structured pipeline vs generic baseline. */
export function preparePacket(input: PacketInput): Packet<StructuredBaselineKey> {
  const { structured, baseline, profile, jobs, seed } = input;
  checkPairable(["structured", "baseline"], structured, baseline, profile);
  const profileId = structured.profile_id;
  const packetId = `pkt-${profileId}-${createHash("sha256").update(`${seed}:${profileId}`).digest("hex").slice(0, 8)}`;
  const assignment = assignLabels(seed, profileId);
  const outputs = { structured: structuredToBlind(structured), baseline: baselineToBlind(baseline) };
  return {
    packetId,
    markdown: renderPacketMarkdown(packetId, profileId, profile, jobs, outputs[assignment.A], outputs[assignment.B]),
    template: blankRatingsTemplate(packetId),
    key: {
      warning: KEY_WARNING,
      packet_id: packetId,
      profile_id: profileId,
      seed,
      assignment,
      sources: input.sources,
    },
  };
}

/**
 * Differences between two structured reports that reviewers can see in the packet. These are not
 * hidden (hiding them would change what is being evaluated), so they are recorded for the coordinator.
 */
export function treatmentControlCaveats(treatment: AnyStructuredReport, control: AnyStructuredReport): string[] {
  const caveats: string[] = [];
  if (treatment.schema_version !== control.schema_version) {
    const planSide = treatment.schema_version === "2" ? "treatment" : "control";
    caveats.push(
      `Schema versions differ (treatment v${treatment.schema_version}, control v${control.schema_version}). ` +
        `Only the ${planSide} output shows a time plan, first task and scope boundaries, so reviewers can probably tell ` +
        `the outputs apart, and actionability/feasibility ratings may reflect the presence of these fields as well as their quality.`,
    );
  }
  const tn = treatment.recommendations.length;
  const cn = control.recommendations.length;
  if (tn !== cn) {
    caveats.push(
      `Recommendation counts differ (treatment ${tn}, control ${cn}). Reviewers rate each output as a whole, so a shorter list ` +
        `may be judged on fewer projects.`,
    );
  }
  if (tn === 0 || cn === 0) {
    caveats.push(`At least one output has no recommendations (treatment ${tn}, control ${cn}).`);
  }
  return caveats;
}

/**
 * Two structured reports (schema v1 or v2), e.g. the new pipeline (treatment) vs the old one (control).
 * Same blind format, rubric and template as the baseline comparison; the key records the comparison type.
 */
export function prepareTreatmentControlPacket(input: TreatmentControlPacketInput): Packet<TreatmentControlKey> {
  const { treatment, control, profile, jobs, seed } = input;
  checkPairable(["treatment", "control"], treatment, control, profile);
  if (JSON.stringify(treatment) === JSON.stringify(control)) {
    throw new InputError("Treatment and control reports are identical; there is nothing to compare.");
  }
  const profileId = treatment.profile_id;
  const comparison = "treatment_vs_control";
  const packetId = `pkt-${profileId}-tc-${createHash("sha256").update(`${seed}:${profileId}:${comparison}`).digest("hex").slice(0, 8)}`;
  const assignment = assignPair(seed, profileId, ["treatment", "control"] as const);
  const outputs = { treatment: structuredToBlind(treatment), control: structuredToBlind(control) };
  return {
    packetId,
    markdown: renderPacketMarkdown(packetId, profileId, profile, jobs, outputs[assignment.A], outputs[assignment.B]),
    template: blankRatingsTemplate(packetId),
    key: {
      warning: KEY_WARNING,
      packet_id: packetId,
      profile_id: profileId,
      seed,
      comparison,
      assignment,
      sources: input.sources,
      schema_versions: { treatment: treatment.schema_version, control: control.schema_version },
      caveats: treatmentControlCaveats(treatment, control),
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
type Systems<C extends ComparisonName> = PrimaryOf<C> | ReferenceOf<C>;

/** Aggregate for one evaluator type. The difference key names its direction, e.g. `mean_difference_treatment_minus_control`. */
export type EvaluatorAggregate<C extends ComparisonName> = {
  n_ratings: number;
  n_packets: number;
  n_reviewers: number;
  mean_ratings: Record<Systems<C>, Means>;
} & { [K in `mean_difference_${PrimaryOf<C>}_minus_${ReferenceOf<C>}`]: Means } & {
  count_totals: Record<Systems<C>, Totals>;
  preferences: Record<Systems<C> | "tie", number>;
};

export type EvaluationRow<C extends ComparisonName> = {
  packet_id: string;
  profile_id: string;
  reviewer_id: string;
  evaluator_type: "human" | "llm";
  preferred: Systems<C> | "tie";
} & Record<Systems<C>, SystemRating>;

export interface EvaluationSummary<C extends ComparisonName> {
  comparison: C;
  disclaimer: string;
  /** Visible differences recorded in the answer keys when the packets were prepared (treatment/control only). */
  caveats: string[];
  human: EvaluatorAggregate<C> | null;
  llm: EvaluatorAggregate<C> | null;
  rows: EvaluationRow<C>[];
}

export type AnyEvaluationSummary = EvaluationSummary<"structured_vs_baseline"> | EvaluationSummary<"treatment_vs_control">;

/** Internal, comparison-neutral row. */
interface ScoredRow {
  packet_id: string;
  profile_id: string;
  reviewer_id: string;
  evaluator_type: "human" | "llm";
  preferred: SystemName | "tie";
  primary: SystemRating;
  reference: SystemRating;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

function aggregate(rows: ScoredRow[], primary: SystemName, reference: SystemName): Record<string, unknown> | null {
  if (rows.length === 0) return null;
  const side = (r: ScoredRow, which: "primary" | "reference") => r[which];
  const means = (which: "primary" | "reference") =>
    Object.fromEntries(
      RATED_CRITERIA.map((c) => [c.key, round2(rows.reduce((s, r) => s + side(r, which)[c.key], 0) / rows.length)]),
    ) as Means;
  const totals = (which: "primary" | "reference") =>
    Object.fromEntries(COUNT_CRITERIA.map((c) => [c.key, rows.reduce((s, r) => s + side(r, which)[c.key], 0)])) as Totals;
  const p = means("primary");
  const ref = means("reference");
  return {
    n_ratings: rows.length,
    n_packets: new Set(rows.map((r) => r.packet_id)).size,
    n_reviewers: new Set(rows.map((r) => r.reviewer_id)).size,
    mean_ratings: { [primary]: p, [reference]: ref },
    [`mean_difference_${primary}_minus_${reference}`]: Object.fromEntries(
      RATED_CRITERIA.map((c) => [c.key, round2(p[c.key] - ref[c.key])]),
    ),
    count_totals: { [primary]: totals("primary"), [reference]: totals("reference") },
    preferences: {
      [primary]: rows.filter((r) => r.preferred === primary).length,
      [reference]: rows.filter((r) => r.preferred === reference).length,
      tie: rows.filter((r) => r.preferred === "tie").length,
    },
  };
}

/**
 * Un-blinds supplied ratings with the answer keys and aggregates them. Never generates ratings.
 * All keys must belong to one comparison type (structured vs baseline, or treatment vs control).
 */
export function scoreRatings(ratings: RatingsFile[], keys: StructuredBaselineKey[]): EvaluationSummary<"structured_vs_baseline">;
export function scoreRatings(ratings: RatingsFile[], keys: TreatmentControlKey[]): EvaluationSummary<"treatment_vs_control">;
export function scoreRatings(ratings: RatingsFile[], keys: AnswerKey[]): AnyEvaluationSummary;
export function scoreRatings(ratings: RatingsFile[], keys: AnswerKey[]): AnyEvaluationSummary {
  if (ratings.length === 0) throw new InputError("No ratings supplied.");
  const comparisons = [...new Set(keys.map(comparisonOf))];
  if (comparisons.length > 1) {
    throw new InputError(
      `Answer keys mix comparison types (${comparisons.join(", ")}). Score each comparison separately.`,
    );
  }
  const comparison: ComparisonName = comparisons[0] ?? "structured_vs_baseline";
  const { primary, reference } = COMPARISONS[comparison];

  const keyById = new Map<string, AnswerKey>();
  for (const k of keys) {
    const existing = keyById.get(k.packet_id);
    if (existing && JSON.stringify(existing) !== JSON.stringify(k)) {
      throw new InputError(`Two different answer keys were supplied for packet ${k.packet_id}.`);
    }
    keyById.set(k.packet_id, k);
  }

  const seen = new Set<string>();
  const usedKeys = new Map<string, AnswerKey>();
  const rows: ScoredRow[] = ratings.map((r) => {
    const key = keyById.get(r.packet_id);
    if (!key) throw new InputError(`No answer key supplied for packet ${r.packet_id}.`);
    const dedupe = `${r.packet_id}::${r.reviewer_id}`;
    if (seen.has(dedupe)) throw new InputError(`Duplicate ratings from reviewer "${r.reviewer_id}" for packet ${r.packet_id}.`);
    seen.add(dedupe);
    usedKeys.set(key.packet_id, key);
    const assignment = key.assignment as { A: SystemName; B: SystemName };
    const bySystem = { [assignment.A]: r.ratings.A, [assignment.B]: r.ratings.B } as Record<string, SystemRating>;
    return {
      packet_id: r.packet_id,
      profile_id: key.profile_id,
      reviewer_id: r.reviewer_id,
      evaluator_type: r.evaluator_type,
      preferred: r.overall_preference === "tie" ? "tie" : assignment[r.overall_preference],
      primary: bySystem[primary]!,
      reference: bySystem[reference]!,
    };
  });

  // Caveats from the keys actually used, each listed once with the packets it applies to.
  const caveatPackets = new Map<string, string[]>();
  for (const key of usedKeys.values()) {
    if (key.comparison !== "treatment_vs_control") continue;
    for (const c of key.caveats) caveatPackets.set(c, [...(caveatPackets.get(c) ?? []), key.packet_id]);
  }
  const caveats = [...caveatPackets].map(([c, ids]) => `${c} (packets: ${ids.join(", ")})`);

  const publicRow = (r: ScoredRow) => ({
    packet_id: r.packet_id,
    profile_id: r.profile_id,
    reviewer_id: r.reviewer_id,
    evaluator_type: r.evaluator_type,
    preferred: r.preferred,
    [primary]: r.primary,
    [reference]: r.reference,
  });
  return {
    comparison,
    disclaimer:
      "Descriptive statistics from the supplied ratings only. Small samples; no statistical significance is claimed. " +
      "LLM-judge ratings are a secondary signal and are reported separately from human ratings; they are not independent evidence.",
    caveats,
    human: aggregate(rows.filter((r) => r.evaluator_type === "human"), primary, reference),
    llm: aggregate(rows.filter((r) => r.evaluator_type === "llm"), primary, reference),
    rows: rows.map(publicRow),
  } as AnyEvaluationSummary;
}

const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** Comparison-neutral view of an aggregate, for rendering. */
function sides(agg: Record<string, unknown>, primary: SystemName, reference: SystemName) {
  const a = agg as {
    mean_ratings: Record<string, Means>;
    count_totals: Record<string, Totals>;
    preferences: Record<string, number>;
  } & Record<string, unknown>;
  return {
    meanP: a.mean_ratings[primary]!,
    meanR: a.mean_ratings[reference]!,
    diff: a[`mean_difference_${primary}_minus_${reference}`] as Means,
    totalsP: a.count_totals[primary]!,
    totalsR: a.count_totals[reference]!,
    prefs: a.preferences,
  };
}

function renderAggregate(
  title: string,
  aggregateValue: { n_ratings: number; n_packets: number; n_reviewers: number } | null,
  primary: SystemName,
  reference: SystemName,
): string {
  if (!aggregateValue) return `## ${title}\n\n_No ratings of this type were supplied._\n`;
  const agg = aggregateValue;
  const s = sides(agg as unknown as Record<string, unknown>, primary, reference);
  const table = RATED_CRITERIA.map(
    (c) => `| ${c.key} | ${s.meanP[c.key]} | ${s.meanR[c.key]} | ${s.diff[c.key] > 0 ? "+" : ""}${s.diff[c.key]} |`,
  ).join("\n");
  const counts = COUNT_CRITERIA.map((c) => `| ${c.key} | ${s.totalsP[c.key]} | ${s.totalsR[c.key]} |`).join("\n");
  return `## ${title}

${agg.n_ratings} rating(s) across ${agg.n_packets} packet(s) from ${agg.n_reviewers} reviewer(s).

| Criterion (mean, 1–5) | ${capitalize(primary)} | ${capitalize(reference)} | Difference |
|---|---:|---:|---:|
${table}

| Count (total) | ${capitalize(primary)} | ${capitalize(reference)} |
|---|---:|---:|
${counts}

**Overall preference:** ${primary} ${s.prefs[primary]} · ${reference} ${s.prefs[reference]} · tie ${s.prefs.tie}
`;
}

export function renderSummaryMarkdown(summary: AnyEvaluationSummary): string {
  const { primary, reference } = COMPARISONS[summary.comparison];
  const rows = summary.rows as unknown as (ScoredRow & Record<string, SystemRating>)[];
  const notes = rows
    .filter((r) => r[primary]!.notes || r[reference]!.notes)
    .map(
      (r) =>
        `- **${esc(r.packet_id)} / ${esc(r.reviewer_id)}** — ${primary}: ${esc(r[primary]!.notes || "—")} · ${reference}: ${esc(r[reference]!.notes || "—")}`,
    )
    .join("\n");
  // Structured vs baseline output is unchanged from earlier versions; treatment/control adds a header.
  const comparisonHeader =
    summary.comparison === "treatment_vs_control"
      ? `**Comparison:** treatment vs control (two structured reports). Differences are treatment − control.

**Caveats recorded when the packets were prepared:**

${summary.caveats.length > 0 ? summary.caveats.map((c) => `- ${esc(c)}`).join("\n") : "_None._"}

`
      : "";
  return `# Evaluation Summary

> ${summary.disclaimer}

${comparisonHeader}${renderAggregate("Human ratings (primary)", summary.human, primary, reference)}
${renderAggregate("LLM-judge ratings (secondary, not independent evidence)", summary.llm, primary, reference)}
## Reviewer notes

${notes || "_None._"}
`;
}
