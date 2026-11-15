import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { BASELINE_PROMPT, buildBaselinePrompt, runBaseline } from "../src/evaluation/baseline.ts";
import {
  assignLabels,
  preparePacket,
  runLlmJudge,
  scoreRatings,
  scrubInternalIds,
} from "../src/evaluation/compare.ts";
import {
  AnswerKeySchema,
  COUNT_CRITERIA,
  RATED_CRITERIA,
  RatingsFileSchema,
  type RatingsFile,
  type SystemRating,
} from "../src/evaluation/rubric.ts";
import { LlmSession, createMockTransport, loadLlmConfig } from "../src/services/llm.ts";
import { runStructuredPipeline } from "../src/services/recommend.ts";
import { InputError } from "../src/utils/errors.ts";
import { baseJobs, parsedProfile } from "./helpers.ts";

const MOCK_DIR = "examples/mock-llm/student-001";
const session = () => new LlmSession(loadLlmConfig({}), createMockTransport(MOCK_DIR), { logger: () => {} });

async function reports() {
  const structured = await runStructuredPipeline(session(), parsedProfile(), baseJobs(), { mode: "mock" });
  const baseline = await runBaseline(session(), parsedProfile(), baseJobs(), "mock");
  return { structured, baseline };
}

async function packet(seed = "seed-1") {
  const { structured, baseline } = await reports();
  return preparePacket({
    structured,
    baseline,
    profile: parsedProfile(),
    jobs: baseJobs(),
    seed,
    sources: { structured: "s.json", baseline: "b.json" },
  });
}

function rating(score: number, overrides: Partial<SystemRating> = {}): SystemRating {
  return {
    job_relevance: score,
    personalization: score,
    feasibility: score,
    technical_depth: score,
    actionability: score,
    evidence_traceability: score,
    duplicate_recommendations: 0,
    unsupported_claims: 0,
    notes: "",
    ...overrides,
  };
}

describe("baseline", () => {
  it("uses the simple prompt with the same profile and job information", () => {
    const { user, system } = buildBaselinePrompt(parsedProfile(), baseJobs());
    expect(user.startsWith(BASELINE_PROMPT)).toBe(true);
    expect(user).toContain("Task Management API");
    expect(user).toContain("available_hours_per_week");
    for (const job of baseJobs().jobs) expect(user).toContain(job.description);
    // No gap analysis or rubric in the baseline.
    expect(system + user).not.toMatch(/gap|rubric|weighted|feasibility/i);
  });

  it("produces a baseline report using the same model setting", async () => {
    const { structured, baseline } = await reports();
    expect(baseline.generator).toBe("baseline");
    expect(baseline.model).toBe(structured.model);
    expect(baseline.recommendations).toHaveLength(3);
  });
});

describe("blind packet", () => {
  it("assigns labels deterministically from the seed, and both orders occur", () => {
    expect(assignLabels("x", "p")).toEqual(assignLabels("x", "p"));
    const seen = new Set(Array.from({ length: 20 }, (_, i) => assignLabels(`s${i}`, "p").A));
    expect(seen).toEqual(new Set(["structured", "baseline"]));
  });

  it("does not reveal which system produced which output", async () => {
    const p = await packet();
    const outputs = p.markdown.slice(p.markdown.indexOf("## Output A"));
    expect(outputs).not.toMatch(/\bstructured\b|\bbaseline\b|weighted|gap-\d|req-\d|cand-\d/i);
    expect(p.markdown).toContain("## Output A");
    expect(p.markdown).toContain("## Output B");
    expect(AnswerKeySchema.safeParse(p.key).success).toBe(true);
  });

  it("produces a ratings template that cannot be scored until filled in", async () => {
    const p = await packet();
    expect(RatingsFileSchema.safeParse(p.template).success).toBe(false);
    expect(JSON.stringify(p.template)).not.toMatch(/[1-5][,}]/);
  });

  it("refuses to pair reports from different profiles or models", async () => {
    const { structured, baseline } = await reports();
    const args = { profile: null, jobs: null, seed: "s", sources: { structured: "", baseline: "" } };
    expect(() => preparePacket({ ...args, structured, baseline: { ...baseline, profile_id: "other" } })).toThrow(InputError);
    expect(() => preparePacket({ ...args, structured, baseline: { ...baseline, model: "other-model" } })).toThrow(/different models/);
  });

  it("scrubs internal ids from structured prose", () => {
    expect(scrubInternalIds("Closes the testing gap (gap-1, gap-3) for job-001.")).toBe("Closes the testing gap for job-001.");
    expect(scrubInternalIds("See gap-2.")).toBe("See this gap.");
  });
});

describe("scoring", () => {
  it("un-blinds ratings using the answer key", async () => {
    const p = await packet();
    const structuredLabel = p.key.assignment.A === "structured" ? "A" : "B";
    const baselineLabel = structuredLabel === "A" ? "B" : "A";
    const r: RatingsFile = {
      packet_id: p.packetId,
      reviewer_id: "rev-1",
      evaluator_type: "human",
      ratings: { [structuredLabel]: rating(5), [baselineLabel]: rating(2, { unsupported_claims: 3 }) } as RatingsFile["ratings"],
      overall_preference: structuredLabel,
      notes: "",
    };
    const summary = scoreRatings([r], [p.key]);
    expect(summary.human!.mean_ratings.structured.job_relevance).toBe(5);
    expect(summary.human!.mean_ratings.baseline.job_relevance).toBe(2);
    expect(summary.human!.mean_difference_structured_minus_baseline.feasibility).toBe(3);
    expect(summary.human!.count_totals.baseline.unsupported_claims).toBe(3);
    expect(summary.human!.preferences).toEqual({ structured: 1, baseline: 0, tie: 0 });
    expect(summary.llm).toBeNull();
  });

  it("keeps LLM-judge ratings separate from human ratings", async () => {
    const p = await packet();
    const judged = await runLlmJudge(session(), p);
    expect(judged.evaluator_type).toBe("llm");
    const human: RatingsFile = { ...judged, reviewer_id: "rev-1", evaluator_type: "human" };
    const summary = scoreRatings([human, judged], [p.key]);
    expect(summary.human!.n_ratings).toBe(1);
    expect(summary.llm!.n_ratings).toBe(1);
  });

  it("rejects missing answer keys, duplicate reviewer submissions and empty input", async () => {
    const p = await packet();
    const r: RatingsFile = {
      packet_id: p.packetId,
      reviewer_id: "rev-1",
      evaluator_type: "human",
      ratings: { A: rating(3), B: rating(3) },
      overall_preference: "tie",
      notes: "",
    };
    expect(() => scoreRatings([r], [])).toThrow(/No answer key/);
    expect(() => scoreRatings([r, r], [p.key])).toThrow(/Duplicate ratings/);
    expect(() => scoreRatings([], [p.key])).toThrow(/No ratings/);
  });

  it("rejects out-of-range or missing ratings", () => {
    const base = { packet_id: "p", reviewer_id: "r", evaluator_type: "human", overall_preference: "A", notes: "" };
    expect(RatingsFileSchema.safeParse({ ...base, ratings: { A: rating(6), B: rating(3) } }).success).toBe(false);
    expect(RatingsFileSchema.safeParse({ ...base, ratings: { A: { ...rating(3), feasibility: null }, B: rating(3) } }).success).toBe(false);
    expect(RatingsFileSchema.safeParse({ ...base, ratings: { A: rating(3), B: rating(3) } }).success).toBe(true);
  });
});

describe("rubric documentation", () => {
  it("documents every criterion used by the scoring code", () => {
    const doc = readFileSync("docs/evaluation-rubric.md", "utf8");
    for (const c of [...RATED_CRITERIA, ...COUNT_CRITERIA]) expect(doc).toContain(`\`${c.key}\``);
  });
});
