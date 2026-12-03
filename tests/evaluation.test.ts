import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { BASELINE_PROMPT, buildBaselinePrompt, runBaseline } from "../src/evaluation/baseline.ts";
import { runCli } from "../src/cli.ts";
import {
  assignLabels,
  assignPair,
  preparePacket,
  prepareTreatmentControlPacket,
  renderSummaryMarkdown,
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
import { StructuredReportV1Schema } from "../src/schemas/recommendation.ts";
import { LlmSession, createMockTransport, loadLlmConfig } from "../src/services/llm.ts";
import { runStructuredPipeline } from "../src/services/recommend.ts";
import { InputError } from "../src/utils/errors.ts";
import { baseJobs, parsedProfile } from "./helpers.ts";

const MOCK_DIR = "examples/mock-llm/plan-v1/student-001";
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

  it("scrubs internal ids regardless of case (regression: 'Cand-2' leaked into a live packet)", async () => {
    expect(scrubInternalIds("A Postgres-based queue (Cand-2) avoids a broker.")).toBe("A Postgres-based queue avoids a broker.");
    expect(scrubInternalIds("Targets GAP-3 via Req-1.")).not.toMatch(/gap-\d|req-\d/i);

    // End to end: a mixed-case id in structured prose must not reach the reviewer packet.
    const { structured, baseline } = await reports();
    structured.recommendations[0]!.tradeoffs.push("A Postgres-based queue (Cand-2) avoids a RabbitMQ dependency.");
    structured.recommendations[1]!.why_recommended += " It closes GAP-3.";
    const p = preparePacket({
      structured,
      baseline,
      profile: parsedProfile(),
      jobs: baseJobs(),
      seed: "seed-1",
      sources: { structured: "s.json", baseline: "b.json" },
    });
    const outputs = p.markdown.slice(p.markdown.indexOf("## Output A"));
    expect(outputs).not.toMatch(/\b(?:gap|req|cand)-\d+\b/i);
    expect(outputs).toContain("A Postgres-based queue avoids a RabbitMQ dependency.");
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

describe("treatment vs control (two structured reports)", () => {
  // Control: the tracked schema-v1 mock report (old pipeline). Treatment: the plan-v1 pipeline on the same inputs.
  const CONTROL_V1 = "outputs/examples/mock-structured-student-001/report.json";
  const controlV1 = () => StructuredReportV1Schema.parse(JSON.parse(readFileSync(CONTROL_V1, "utf8")));

  async function tcPacket(seed = "seed-1") {
    const { structured: treatment } = await reports();
    return prepareTreatmentControlPacket({
      treatment,
      control: controlV1(),
      profile: parsedProfile(),
      jobs: baseJobs(),
      seed,
      sources: { treatment: "new.json", control: "old.json" },
    });
  }

  function tcRatings(p: Awaited<ReturnType<typeof tcPacket>>, reviewer = "rev-1"): RatingsFile {
    const t = p.key.assignment.A === "treatment" ? "A" : "B";
    const c = t === "A" ? "B" : "A";
    return {
      packet_id: p.packetId,
      reviewer_id: reviewer,
      evaluator_type: "human",
      ratings: { [t]: rating(4, { notes: "has a first task" }), [c]: rating(3, { unsupported_claims: 2 }) } as RatingsFile["ratings"],
      overall_preference: t,
      notes: "",
    };
  }

  it("pairs a v1 control with a v2 treatment in the same blind format and records the visible difference", async () => {
    const p = await tcPacket();
    expect(p.packetId).toMatch(/^pkt-student-001-tc-[0-9a-f]{8}$/);
    const outputs = p.markdown.slice(p.markdown.indexOf("## Output A"));
    // "schema" alone is allowed: project prose talks about database schemas.
    expect(outputs).not.toMatch(/\btreatment\b|\bcontrol\b|\bstructured\b|\bbaseline\b|schema[_ ]v|plan-v1|gap-\d|req-\d|cand-\d/i);
    expect(p.markdown).toContain("## Output B");
    expect(AnswerKeySchema.parse(p.key)).toEqual(p.key);
    expect(p.key.comparison).toBe("treatment_vs_control");
    expect(p.key.sources).toEqual({ treatment: "new.json", control: "old.json" });
    expect(p.key.schema_versions).toEqual({ treatment: "2", control: "1" });
    expect(p.key.caveats.join(" ")).toMatch(/Schema versions differ.*Only the treatment output shows a time plan/);
    expect(RatingsFileSchema.safeParse(p.template).success).toBe(false);
    // Exactly one side shows plan lines, which is why the caveat exists.
    expect(p.markdown.match(/First task/g)?.length ?? 0).toBeGreaterThan(0);
  });

  it("assigns treatment and control to A/B deterministically, in both orders", () => {
    expect(assignPair("x", "p", ["treatment", "control"])).toEqual(assignPair("x", "p", ["treatment", "control"]));
    const seen = new Set(Array.from({ length: 20 }, (_, i) => assignPair(`s${i}`, "p", ["treatment", "control"]).A));
    expect(seen).toEqual(new Set(["treatment", "control"]));
    // The structured/baseline assignment is unchanged, so old answer keys stay reproducible.
    for (let i = 0; i < 20; i++) {
      const a = assignLabels(`s${i}`, "p").A === "structured";
      expect(assignPair(`s${i}`, "p", ["treatment", "control"]).A === "treatment").toBe(a);
    }
  });

  it("does not collide with a structured/baseline packet id for the same seed", async () => {
    expect((await tcPacket("same")).packetId).not.toBe((await packet("same")).packetId);
  });

  it("refuses different profiles, different models and identical reports", async () => {
    const { structured } = await reports();
    const args = { profile: null, jobs: null, seed: "s", sources: { treatment: "", control: "" } };
    expect(() => prepareTreatmentControlPacket({ ...args, treatment: structured, control: { ...controlV1(), profile_id: "other" } })).toThrow(
      /different profiles \(treatment: student-001, control: other\)/,
    );
    expect(() => prepareTreatmentControlPacket({ ...args, treatment: structured, control: { ...controlV1(), model: "other-model" } })).toThrow(
      /different models/,
    );
    expect(() => prepareTreatmentControlPacket({ ...args, treatment: structured, control: structuredClone(structured) })).toThrow(
      /identical/,
    );
    expect(() =>
      prepareTreatmentControlPacket({ ...args, profile: { ...parsedProfile(), id: "x" }, treatment: structured, control: controlV1() }),
    ).toThrow(/--profile is x/);
  });

  it("compares two v2 reports without a schema caveat", async () => {
    const { structured } = await reports();
    const other = structuredClone(structured);
    other.recommendations = other.recommendations.slice(0, 2);
    const p = prepareTreatmentControlPacket({
      treatment: structured,
      control: other,
      profile: null,
      jobs: null,
      seed: "s",
      sources: { treatment: "a", control: "b" },
    });
    expect(p.key.schema_versions).toEqual({ treatment: "2", control: "2" });
    expect(p.key.caveats).toHaveLength(1);
    expect(p.key.caveats[0]).toMatch(/Recommendation counts differ \(treatment 3, control 2\)/);
  });

  it("un-blinds ratings with the key and reports treatment − control", async () => {
    const p = await tcPacket();
    const summary = scoreRatings([tcRatings(p)], [p.key]);
    expect(summary.comparison).toBe("treatment_vs_control");
    expect(summary.human!.mean_ratings.treatment.actionability).toBe(4);
    expect(summary.human!.mean_ratings.control.actionability).toBe(3);
    expect(summary.human!.mean_difference_treatment_minus_control.job_relevance).toBe(1);
    expect(summary.human!.count_totals.control.unsupported_claims).toBe(2);
    expect(summary.human!.preferences).toEqual({ treatment: 1, control: 0, tie: 0 });
    expect(summary.rows[0]!.treatment.notes).toBe("has a first task");
    expect(summary.caveats).toHaveLength(1);
    expect(summary.caveats[0]).toContain(`(packets: ${p.packetId})`);
    expect(summary.llm).toBeNull();

    const md = renderSummaryMarkdown(summary);
    expect(md).toContain("**Comparison:** treatment vs control");
    expect(md).toContain("| Criterion (mean, 1–5) | Treatment | Control | Difference |");
    expect(md).toContain("**Overall preference:** treatment 1 · control 0 · tie 0");
    expect(md).toContain("Schema versions differ");
    expect(md).not.toMatch(/baseline/i);
  });

  it("aggregates several packets and keeps the LLM judge separate", async () => {
    const p1 = await tcPacket("run-1");
    const p2 = await tcPacket("run-2");
    const judged = await runLlmJudge(session(), p1);
    const summary = scoreRatings([tcRatings(p1), tcRatings(p2), tcRatings(p2, "rev-2"), judged], [p1.key, p2.key]);
    expect(summary.human!.n_packets).toBe(2);
    expect(summary.human!.n_ratings).toBe(3);
    expect(summary.human!.n_reviewers).toBe(2);
    expect(summary.llm!.n_ratings).toBe(1);
    // The same caveat applies to both packets and is listed once.
    expect(summary.caveats).toHaveLength(1);
    expect(summary.caveats[0]).toContain(`${p1.packetId}, ${p2.packetId}`);
  });

  it("refuses to mix comparison types or to accept two different keys for one packet", async () => {
    const tc = await tcPacket();
    const sb = await packet();
    expect(() => scoreRatings([tcRatings(tc)], [tc.key, sb.key])).toThrow(/mix comparison types/);
    const tampered = { ...tc.key, assignment: { A: tc.key.assignment.B, B: tc.key.assignment.A } };
    expect(() => scoreRatings([tcRatings(tc)], [tc.key, tampered])).toThrow(/Two different answer keys/);
    // The same key supplied twice is harmless.
    expect(scoreRatings([tcRatings(tc)], [tc.key, { ...tc.key }]).human!.n_ratings).toBe(1);
  });

  it("still reads structured/baseline keys written before this change and renders their summary as before", async () => {
    const p = await packet();
    expect("comparison" in p.key).toBe(false);
    const legacyKey = AnswerKeySchema.parse(JSON.parse(JSON.stringify(p.key)));
    const r: RatingsFile = {
      packet_id: p.packetId,
      reviewer_id: "rev-1",
      evaluator_type: "human",
      ratings: { A: rating(3), B: rating(3) },
      overall_preference: "tie",
      notes: "",
    };
    const summary = scoreRatings([r], [legacyKey]);
    expect(summary.comparison).toBe("structured_vs_baseline");
    expect(summary.caveats).toEqual([]);
    const md = renderSummaryMarkdown(summary);
    expect(md.startsWith("# Evaluation Summary\n\n> Descriptive statistics")).toBe(true);
    expect(md).toContain("| Criterion (mean, 1–5) | Structured | Baseline | Difference |");
    expect(md).toContain("**Overall preference:** structured 0 · baseline 0 · tie 1");
    expect(md).not.toContain("**Comparison:**");
    // A key that mixes system names from both comparisons is rejected.
    expect(AnswerKeySchema.safeParse({ ...p.key, assignment: { A: "structured", B: "control" } }).success).toBe(false);
  });

  it("CLI: --treatment/--control writes a packet; mixing with --structured/--baseline is refused", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "cps-tc-"));
    const { structured, baseline } = await reports();
    writeFileSync(path.join(dir, "new.json"), JSON.stringify(structured));
    writeFileSync(path.join(dir, "baseline.json"), JSON.stringify(baseline));
    const out = path.join(dir, "packet");
    const code = await runCli([
      "evaluate",
      "--treatment", path.join(dir, "new.json"),
      "--control", CONTROL_V1,
      "--profile", "examples/profiles/student-001.json",
      "--jobs", "examples/jobs/backend-internships.json",
      "--seed", "cli-seed",
      "--output", out,
    ]);
    expect(code).toBe(0);
    const key = AnswerKeySchema.parse(JSON.parse(readFileSync(path.join(out, "coordinator", "answer-key.json"), "utf8")));
    expect(key.comparison).toBe("treatment_vs_control");
    expect(readFileSync(path.join(out, "reviewer", "blind-packet.md"), "utf8")).toContain(`# Blind Review Packet — ${key.packet_id}`);

    const mixed = await runCli([
      "evaluate",
      "--treatment", path.join(dir, "new.json"),
      "--baseline", path.join(dir, "baseline.json"),
      "--output", path.join(dir, "mixed"),
    ]);
    expect(mixed).toBe(2);
    const missing = await runCli(["evaluate", "--treatment", path.join(dir, "new.json"), "--output", path.join(dir, "missing")]);
    expect(missing).toBe(2);
  });
});
