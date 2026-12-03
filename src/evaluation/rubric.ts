import { z } from "zod";

/**
 * Human evaluation rubric. The same definitions are rendered into the blind review packet
 * and documented in docs/evaluation-rubric.md.
 */
export const RATED_CRITERIA = [
  {
    key: "job_relevance",
    question: "Do the projects exercise capabilities that the supplied job descriptions actually ask for?",
    anchors: { 1: "Unrelated or generic to the jobs", 3: "Partly related; some requirements addressed", 5: "Directly exercises several requirements stated in the jobs" },
  },
  {
    key: "personalization",
    question: "Do the projects build on this person's described experience, interests and gaps, rather than being generic?",
    anchors: { 1: "Could be given to anyone", 3: "Some reference to the profile", 5: "Clearly tailored to this profile's specific gaps and interests" },
  },
  {
    key: "feasibility",
    question: "Could this person realistically finish the MVP within their stated hours, weeks and constraints?",
    anchors: { 1: "Clearly unrealistic", 3: "Possible but risky", 5: "Comfortably achievable" },
  },
  {
    key: "technical_depth",
    question: "Do the projects involve substantive engineering (testing, failure handling, data design, etc.) with portfolio value?",
    anchors: { 1: "Trivial or superficial", 3: "Moderate", 5: "Substantive and appropriately challenging" },
  },
  {
    key: "actionability",
    question: "Could the person start tomorrow? Are scope, milestones and deliverables concrete?",
    anchors: { 1: "Vague", 3: "Partly concrete", 5: "Clear milestones, scope and verifiable deliverables" },
  },
  {
    key: "evidence_traceability",
    question: "Are the reasons tied to specific job text and profile facts you can check, rather than generic claims?",
    anchors: { 1: "No checkable reasoning", 3: "Some claims traceable", 5: "Reasons consistently traceable to the inputs" },
  },
] as const;

export const COUNT_CRITERIA = [
  {
    key: "duplicate_recommendations",
    question: "How many recommendations duplicate another recommendation in the same output, or an existing project without meaningful new scope?",
  },
  {
    key: "unsupported_claims",
    question:
      "How many statements are unsupported by the inputs (e.g. treating self-reported skills as verified, invented job requirements, hiring probabilities, market statistics)?",
  },
] as const;

export type RatedCriterion = (typeof RATED_CRITERIA)[number]["key"];
export type CountCriterion = (typeof COUNT_CRITERIA)[number]["key"];

const Rating = z.number({ error: "rating is required (integer 1-5)" }).int().min(1).max(5);
const Count = z.number({ error: "count is required (integer >= 0)" }).int().min(0).max(50);

export const SystemRatingSchema = z
  .object({
    job_relevance: Rating,
    personalization: Rating,
    feasibility: Rating,
    technical_depth: Rating,
    actionability: Rating,
    evidence_traceability: Rating,
    duplicate_recommendations: Count,
    unsupported_claims: Count,
    notes: z.string(),
  })
  .strict();
export type SystemRating = z.infer<typeof SystemRatingSchema>;

export const RatingsFileSchema = z
  .object({
    packet_id: z.string().min(1),
    reviewer_id: z.string().trim().min(1, "reviewer_id is required (use a pseudonym)"),
    evaluator_type: z.enum(["human", "llm"]),
    ratings: z.object({ A: SystemRatingSchema, B: SystemRatingSchema }).strict(),
    overall_preference: z.enum(["A", "B", "tie"], { error: 'overall_preference must be "A", "B" or "tie"' }),
    notes: z.string(),
  })
  .strict();
export type RatingsFile = z.infer<typeof RatingsFileSchema>;

export const SystemNameSchema = z.enum(["structured", "baseline", "treatment", "control"]);
export type SystemName = z.infer<typeof SystemNameSchema>;

/**
 * Supported comparisons. Differences are always reported as primary − reference.
 * - structured_vs_baseline: structured pipeline vs the generic single-prompt baseline.
 * - treatment_vs_control: two structured reports, e.g. a new pipeline version (treatment) vs the old one (control).
 */
export const COMPARISONS = {
  structured_vs_baseline: { primary: "structured", reference: "baseline" },
  treatment_vs_control: { primary: "treatment", reference: "control" },
} as const satisfies Record<string, { primary: SystemName; reference: SystemName }>;
export type ComparisonName = keyof typeof COMPARISONS;
export type PrimaryOf<C extends ComparisonName> = (typeof COMPARISONS)[C]["primary"];
export type ReferenceOf<C extends ComparisonName> = (typeof COMPARISONS)[C]["reference"];

const KEY_COMMON = {
  warning: z.string(),
  packet_id: z.string(),
  profile_id: z.string(),
  seed: z.string(),
};

/** Structured vs baseline. Keys written before treatment/control support have no `comparison` field. */
const StructuredBaselineKeySchema = z
  .object({
    ...KEY_COMMON,
    comparison: z.literal("structured_vs_baseline").optional(),
    assignment: z.object({ A: z.enum(["structured", "baseline"]), B: z.enum(["structured", "baseline"]) }).strict(),
    sources: z.object({ structured: z.string(), baseline: z.string() }).strict(),
  })
  .strict();

/** Two structured reports. `caveats` records differences reviewers can see (coordinator only). */
const TreatmentControlKeySchema = z
  .object({
    ...KEY_COMMON,
    comparison: z.literal("treatment_vs_control"),
    assignment: z.object({ A: z.enum(["treatment", "control"]), B: z.enum(["treatment", "control"]) }).strict(),
    sources: z.object({ treatment: z.string(), control: z.string() }).strict(),
    schema_versions: z.object({ treatment: z.string(), control: z.string() }).strict(),
    caveats: z.array(z.string()),
  })
  .strict();

export const AnswerKeySchema = z
  .union([StructuredBaselineKeySchema, TreatmentControlKeySchema])
  .refine((k) => k.assignment.A !== k.assignment.B, "assignment must map A and B to different systems");
export type AnswerKey = z.infer<typeof AnswerKeySchema>;
export type StructuredBaselineKey = z.infer<typeof StructuredBaselineKeySchema>;
export type TreatmentControlKey = z.infer<typeof TreatmentControlKeySchema>;

export function comparisonOf(key: AnswerKey): ComparisonName {
  return key.comparison ?? "structured_vs_baseline";
}

/** Blank template: every rating is null so nothing can be mistaken for a real score. */
export function blankRatingsTemplate(packetId: string): Record<string, unknown> {
  const blank = Object.fromEntries([
    ...RATED_CRITERIA.map((c) => [c.key, null]),
    ...COUNT_CRITERIA.map((c) => [c.key, null]),
    ["notes", ""],
  ]);
  return {
    packet_id: packetId,
    reviewer_id: "",
    evaluator_type: "human",
    ratings: { A: { ...blank }, B: { ...blank } },
    overall_preference: null,
    notes: "",
  };
}

export function renderRubricMarkdown(): string {
  const rated = RATED_CRITERIA.map(
    (c) => `| \`${c.key}\` | ${c.question} | ${c.anchors[1]} | ${c.anchors[3]} | ${c.anchors[5]} |`,
  ).join("\n");
  const counts = COUNT_CRITERIA.map((c) => `- \`${c.key}\` (count): ${c.question}`).join("\n");
  return `### Rating scale (integers 1–5; use 2 and 4 for in-between)

| Criterion | Question | 1 | 3 | 5 |
|---|---|---|---|---|
${rated}

### Counts (integers ≥ 0)

${counts}

### Overall preference

\`overall_preference\`: "A", "B" or "tie" — which output would you rather hand to this person?`;
}
