/**
 * Regressions for two plan-v1 validation gaps (reviews/2026-12-02-plan-validation-fixes):
 *  1. explicitly excluding stretch work used to reject a valid core plan;
 *  2. the completed-report validator accepted an incorrect buffer percentage.
 * All offline: fixtures and the mock pipeline only. Public functions are exercised throughout.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { estimateExperienceBand, totalHourBudget } from "../src/schemas/profile.ts";
import {
  CandidatesLlmSchema,
  LlmCandidateSchema,
  type LlmCandidate,
  type StructuredReport,
} from "../src/schemas/recommendation.ts";
import { LlmSession, createMockTransport, loadLlmConfig } from "../src/services/llm.ts";
import { buildPlanSummary, checkCandidatePlan, computeBufferPercent, sumMilestoneHours } from "../src/services/plan.ts";
import { evaluateCandidate, rankCandidates, type RankingContext } from "../src/services/rank.ts";
import { runStructuredPipeline } from "../src/services/recommend.ts";
import { weightedScore } from "../src/services/rules.ts";
import { validateStructuredReport } from "../src/services/validate-recommendations.ts";
import { renderStructuredMarkdown } from "../src/utils/markdown.ts";
import { baseJobs, parsedProfile } from "./helpers.ts";

const PLAN_MOCK = "examples/mock-llm/plan-v1/student-001";
const SAVED_REPORT = "reviews/2026-12-02-ready-to-start-plans/demos/cli-mock-student-001/report.json";
const fixture = CandidatesLlmSchema.parse(JSON.parse(readFileSync(`${PLAN_MOCK}/generate-candidates.json`, "utf8"))).candidates;
const JOB_IDS = baseJobs().jobs.map((j) => j.id);

/** cand-1: 21 h core in M1–M4; stretch: stale-job reaper, metrics endpoint, priority scheduling, dead-letter replay. */
const queue = (): LlmCandidate => structuredClone(fixture[0]!);
const STALE_REAPER = "Stale-job reaper that re-queues jobs stuck in the active state";
const METRICS = "Metrics endpoint with job counts by status";

const session = () => new LlmSession(loadLlmConfig({}), createMockTransport(PLAN_MOCK), { logger: () => {}, sleep: async () => {} });
async function mockReport(profileOverrides: Record<string, unknown> = {}): Promise<StructuredReport> {
  return runStructuredPipeline(session(), parsedProfile(profileOverrides), baseJobs(), { mode: "mock" });
}
let baseReport: StructuredReport | null = null;
async function rankingCtx(): Promise<RankingContext> {
  baseReport ??= await mockReport();
  const profile = parsedProfile();
  return { profile, gaps: baseReport.gaps, jobIds: JOB_IDS, experienceBand: estimateExperienceBand(profile), budgetHours: totalHourBudget(profile) };
}

/** Appends a sentence to milestone M2's description (the edit used in the reproduction). */
function withM2(sentence: string, base = queue()): LlmCandidate {
  base.milestones[1]!.description = `${base.milestones[1]!.description} ${sentence}`;
  return base;
}

describe("stretch separation: exact reproductions", () => {
  it("the unchanged queue candidate passes checkCandidatePlan(candidate, 32) with no stretch mentions", () => {
    const check = checkCandidatePlan(queue(), 32);
    expect(check.reasons).toEqual([]);
    expect(check.warnings).toEqual([]);
    expect(check.stretchMentions).toEqual([]);
  });

  it.each([
    ["Stretch work is excluded from this milestone."],
    [`Do not implement ${STALE_REAPER}.`],
  ])("accepts %j in a core milestone (was rejected), through the plan check and the ranking path", async (sentence) => {
    const c = withM2(sentence);
    const check = checkCandidatePlan(c, 32);
    expect(check.reasons).toEqual([]);
    expect(check.warnings).toEqual([]);
    expect(check.stretchMentions.map((m) => [m.statementClass, m.outcome])).toEqual([["excluded", "accept"]]);

    const ctx = await rankingCtx();
    const before = evaluateCandidate(queue(), ctx);
    const after = evaluateCandidate(c, ctx);
    if (!before.accepted || !after.accepted) throw new Error("expected both to be accepted");
    expect(after.recommendation.scores).toEqual(before.recommendation.scores);
    expect(after.recommendation.plan).toEqual(before.recommendation.plan);
    expect(after.recommendation.feasibility_warnings).toEqual(before.recommendation.feasibility_warnings);
    // The full mock candidate set still ranks the same way.
    const ranked = rankCandidates([c, ...fixture.slice(1)], ctx).recommendations.map((r) => r.candidate_id);
    expect(ranked).toEqual(rankCandidates(fixture, ctx).recommendations.map((r) => r.candidate_id));
  });
});

describe("stretch separation: exclusions are accepted", () => {
  it.each([
    "The metrics endpoint is not required for the core.",
    "Stretch features are not required for core completion.",
    "Priority scheduling for urgent jobs is optional and not needed to finish the demo.",
    "Do not implement the stale-job reaper or the metrics endpoint.",
    "No stale-job reaper or metrics endpoint in this milestone.",
    "Only start stretch work after the core is done.",
    "README roadmap lists the stale-job reaper and the metrics endpoint as future work.",
  ])("accepts %j without rejection or warning", (sentence) => {
    const check = checkCandidatePlan(withM2(sentence), 32);
    expect(check.reasons).toEqual([]);
    expect(check.warnings).toEqual([]);
    expect(check.stretchMentions.length).toBeGreaterThan(0);
    expect(check.stretchMentions.every((m) => m.outcome === "accept")).toBe(true);
  });

  it("accepts exclusions in other authored fixtures and fields (deliverable verification, first-task prerequisite)", () => {
    const dev = LlmCandidateSchema.parse(JSON.parse(readFileSync("examples/planning/dev-002-observable-consumer.json", "utf8")).candidate);
    dev.milestones[3]!.description += " Kubernetes manifests for the consumer are out of scope for the core.";
    dev.portfolio_deliverables[0]!.how_to_verify += " No SLO burn-rate alert rules are needed.";
    const devCheck = checkCandidatePlan(dev, 48);
    expect(devCheck.reasons).toEqual([]);
    expect(devCheck.warnings.filter((w) => /stretch/i.test(w))).toEqual([]);

    const ml = LlmCandidateSchema.parse(JSON.parse(readFileSync("examples/planning/ml-003-text-classifier-api.json", "utf8")).candidate);
    ml.first_task!.prerequisites.push("Model registry with versioned releases is not required");
    const mlCheck = checkCandidatePlan(ml, 60);
    expect(mlCheck.reasons).toEqual([]);
    expect(mlCheck.stretchMentions.map((m) => m.outcome)).toEqual(["accept"]);
  });
});

describe("stretch separation: genuine violations are still rejected", () => {
  it("rejects a feature listed as both core and stretch, even when the plan also states an exclusion", () => {
    const c = withM2("Stretch work is excluded from this milestone.");
    c.core_features.push("Priority scheduling for urgent jobs");
    expect(checkCandidatePlan(c, 32).reasons).toEqual([`stretch item "Priority scheduling for urgent jobs" is also listed as core scope`]);
  });

  it.each([
    [`Implement the ${STALE_REAPER}.`, `core work requires stretch item "${STALE_REAPER}"`],
    [`Integration test for the ${METRICS}.`, `core work requires stretch item "${METRICS}"`],
    ["The worker must not start until the stretch features are implemented.", "core work requires stretch work"],
    ["Also finish the stretch features before the demo.", "core work requires stretch work"],
  ])("rejects the explicit requirement %j", (sentence, reason) => {
    expect(checkCandidatePlan(withM2(sentence), 32).reasons.join()).toContain(reason);
  });

  it("rejects a stretch item named as core work without exclusion, in any core field", () => {
    const d = queue();
    d.portfolio_deliverables[1]!.how_to_verify = "Reviewer calls the optional metrics endpoint and sees job counts.";
    expect(checkCandidatePlan(d, 32).reasons.join()).toMatch(/core work requires stretch item "Metrics endpoint with job counts by status" \(deliverable 2 verification/);
    const f = queue();
    f.first_task!.prerequisites.push(`${METRICS} deployed locally`);
    expect(checkCandidatePlan(f, 32).reasons.join()).toMatch(/first task prerequisite 3 names stretch item "Metrics endpoint with job counts by status" as core work without excluding it/);
  });

  it("does not blanket-allow a negated sentence that imposes a dependency", async () => {
    const c = withM2("Do not finish the demo until the optional metrics endpoint is implemented.");
    const check = checkCandidatePlan(c, 32);
    expect(check.reasons).toEqual([
      `core work requires stretch item "${METRICS}" (milestone M2: "Do not finish the demo until the optional metrics endpoint is implemented")`,
    ]);
    const r = evaluateCandidate(c, await rankingCtx());
    expect(r.accepted ? [] : r.rejected.reasons).toEqual(check.reasons);
  });

  it("keeps a genuine requirement when the same text also contains an exclusion", () => {
    for (const sentence of [
      `Stretch work is excluded from this milestone, but the worker must call the ${METRICS} before marking jobs completed.`,
      `Stretch work is excluded from this milestone; the worker calls the ${METRICS} after each job.`,
      `Do not implement the stale-job reaper. Integration test for the ${METRICS}.`,
    ]) {
      const check = checkCandidatePlan(withM2(sentence), 32);
      expect(check.reasons.join(), sentence).toContain(`core work requires stretch item "${METRICS}"`);
      // The exclusion is not what is rejected.
      expect(check.reasons.join(), sentence).not.toMatch(/stale-job reaper|Stale-job reaper/);
    }
  });
});

describe("stretch separation: ambiguous mentions warn honestly", () => {
  it.each([
    ["Stretch goals are listed in the README.", "does not say whether the core needs it"],
    ["Finish the core before any stretch work.", "does not say whether the core needs it"],
    ["Do not finish the demo until the metrics endpoint is implemented.", "the reference may be to a different, smaller core feature"],
    ["Stretch work is excluded from this milestone, but M3 requires it.", "excludes it, but the same sentence also states other required work"],
    ["No stretch work is needed here, but M3 requires it.", "excludes it, but the same sentence also states other required work"],
  ])("accepts %j with a warning that does not claim a dependency", async (sentence, why) => {
    const c = withM2(sentence);
    const check = checkCandidatePlan(c, 32);
    expect(check.reasons).toEqual([]);
    expect(check.warnings).toHaveLength(1);
    expect(check.warnings[0]).toContain(why);
    expect(check.warnings[0]).toContain("could not tell whether the core depends on it");
    expect(check.warnings[0]).not.toMatch(/\bdepends on stretch\b|\brequires stretch\b/);

    // Ranking keeps the candidate and surfaces the warning; scores are not changed by it.
    const ctx = await rankingCtx();
    const r = evaluateCandidate(c, ctx);
    const base = evaluateCandidate(queue(), ctx);
    if (!r.accepted || !base.accepted) throw new Error("expected acceptance");
    expect(r.recommendation.feasibility_warnings).toContain(check.warnings[0]);
    expect(r.recommendation.scores).toEqual(base.recommendation.scores);
  });

  it("matches stretch items as whole words only", () => {
    const c = queue();
    c.stretch_features.push("Auth");
    c.milestones[0]!.description += " Uses OAuth-free local authentication stubs.";
    expect(checkCandidatePlan(c, 32).stretchMentions).toEqual([]);
  });
});

describe("buffer percentage validation", () => {
  const validate = (report: unknown, budgetHours = 32) => validateStructuredReport(report, { jobIds: JOB_IDS, budgetHours });
  const saved = (): StructuredReport => JSON.parse(readFileSync(SAVED_REPORT, "utf8"));

  it("rejects the exact reproduction (buffer_percent 99 on 21 h core / 11 h buffer) and passes the unchanged report", () => {
    const report = saved();
    expect(report.recommendations[0]!.plan).toMatchObject({ core_hours: 21, buffer_hours: 11, buffer_percent: 34 });
    expect(validate(report)).toEqual([]);
    const bad = structuredClone(report);
    bad.recommendations[0]!.plan.buffer_percent = 99;
    expect(validate(bad)).toEqual([
      `recommendation #1 ("Postgres Job Queue with Retries and Dead-Letter Handling"): plan.buffer_percent 99 ≠ 34 (buffer 11h of 32h available, from the profile budget and the core milestone total)`,
    ]);
  });

  it("rejects incorrect percentages that are within the schema range", () => {
    for (const wrong of [0, 33, 35, 66, 100]) {
      const r = saved();
      r.recommendations[0]!.plan.buffer_percent = wrong;
      expect(validate(r).join(), String(wrong)).toMatch(/plan\.buffer_percent \d+ ≠ 34/);
    }
  });

  it("keeps below-target and above-target-within-budget behaviour and their percentages", async () => {
    const report = await mockReport();
    expect(validate(report)).toEqual([]);
    expect(report.recommendations.map((r) => [r.plan.core_hours, r.plan.within_target, r.plan.buffer_percent])).toEqual([
      [21, true, 34], // 11/32 = 34.4%
      [14, true, 56], // 18/32 = 56.25%
      [24, false, 25], // above the 22.4 h target, within 32 h
    ]);
    expect(report.recommendations[2]!.feasibility_warnings.join()).toMatch(/above the 70% planning target/);
  });

  it("accepts correct rounded percentages for decimal-hour budgets and rejects off-by-one values", async () => {
    const report = await mockReport({ available_hours_per_week: 7.875 }); // 31.5 h
    expect(report.time_budget.total_hours).toBe(31.5);
    expect(validate(report, 31.5)).toEqual([]);
    expect(report.recommendations[0]!.plan).toMatchObject({ core_hours: 21, buffer_hours: 10.5, buffer_percent: 33 }); // 33.33%
    const bad = structuredClone(report);
    bad.recommendations[0]!.plan.buffer_percent = 34;
    expect(validate(bad, 31.5).join()).toContain("plan.buffer_percent 34 ≠ 33 (buffer 10.5h of 31.5h available");
  });

  it("handles a zero buffer (core = available) and a plan exactly at the 70% target", async () => {
    const zero = await mockReport({ available_hours_per_week: 5.25 }); // 21 h
    const full = zero.recommendations.find((r) => r.plan.core_hours === 21)!;
    expect(full.plan).toMatchObject({ buffer_hours: 0, buffer_percent: 0, within_target: false });
    expect(validate(zero, 21)).toEqual([]);
    const bad = structuredClone(zero);
    bad.recommendations.find((r) => r.plan.core_hours === 21)!.plan.buffer_percent = 1;
    expect(validate(bad, 21).join()).toContain("plan.buffer_percent 1 ≠ 0");

    const atTarget = await mockReport({ available_hours_per_week: 7.5 }); // 30 h; 21 h = exactly 70%
    expect(atTarget.recommendations[0]!.plan).toMatchObject({ core_hours: 21, within_target: true, buffer_percent: 30 });
    expect(validate(atTarget, 30)).toEqual([]);
  });

  it("follows round-half-up on exact hundredths at .5 boundaries", async () => {
    // 24 h available, 21 h core: buffer 3 h = 12.5% exactly → 13.
    const report = await mockReport({ available_hours_per_week: 6 });
    const rec = report.recommendations.find((r) => r.plan.core_hours === 21)!;
    expect(rec.plan.buffer_percent).toBe(13);
    expect(validate(report, 24)).toEqual([]);
    const bad = structuredClone(report);
    bad.recommendations.find((r) => r.plan.core_hours === 21)!.plan.buffer_percent = 12;
    expect(validate(bad, 24).join()).toContain("plan.buffer_percent 12 ≠ 13");

    expect(computeBufferPercent(40, 39.8)).toBe(1); // 0.5% → 1
    expect(computeBufferPercent(40, 39.81)).toBe(0); // 0.475% → 0
    expect(computeBufferPercent(32, 31.84)).toBe(1); // 0.5% → 1
    expect(computeBufferPercent(4.5, 3)).toBe(33); // 33.33%
    expect(computeBufferPercent(4.5, 3.3)).toBe(27); // 26.67%
    expect(computeBufferPercent(10, 9.95)).toBe(1); // 0.5% → 1
    // 2.4 h of 6.4 h is exactly 37.5%; the previous float formula computed 37.4999… and gave 37.
    expect(computeBufferPercent(6.4, 4)).toBe(38);
    // The calculator uses the same function.
    expect(buildPlanSummary(24, 21, 21, null).buffer_percent).toBe(13);
    expect(buildPlanSummary(6.4, 4, 4, null).buffer_percent).toBe(38);
  });

  it("cannot be satisfied by corrupting the reported available, core or buffer values", () => {
    const tamper = (edit: (p: StructuredReport["recommendations"][number]["plan"]) => void) => {
      const r = saved();
      edit(r.recommendations[0]!.plan);
      return validate(r).join("\n");
    };
    // Each corruption makes 50% "consistent" with the corrupted fields; the authoritative value is still 34%.
    expect(tamper((p) => Object.assign(p, { core_hours: 16, buffer_hours: 16, buffer_percent: 50 }))).toContain("plan.buffer_percent 50 ≠ 34");
    expect(tamper((p) => Object.assign(p, { available_hours: 42, buffer_hours: 21, buffer_percent: 50 }))).toContain("plan.buffer_percent 50 ≠ 34");
    expect(tamper((p) => Object.assign(p, { buffer_hours: 16, buffer_percent: 50 }))).toContain("plan.buffer_percent 50 ≠ 34");
  });

  it("keeps over-budget reports invalid; the 0% floor never hides the hard-budget error", () => {
    const r = saved();
    const rec = r.recommendations[0]!;
    rec.milestones[0]!.estimated_hours = 20; // core 35 h > 32 h
    const core = sumMilestoneHours(rec.milestones);
    rec.estimated_hours = core;
    rec.plan = buildPlanSummary(32, core, core, rec.plan.stretch_estimated_hours);
    rec.feasibility_warnings = ["Core plan is above the 70% planning target"];
    rec.scores.feasibility = 3;
    rec.weighted_score = weightedScore(rec.scores);
    expect(rec.plan).toMatchObject({ core_hours: 35, buffer_hours: 0, buffer_percent: 0 });
    const issues = validate(r);
    expect(issues.join()).toContain("core hours 35 exceed the 32h available");
    expect(issues.join()).not.toContain("buffer_percent");
  });

  it("reports an unusable validation budget instead of letting NaN or Infinity pass", () => {
    const r = saved();
    for (const budget of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const issues = validate(r, budget);
      expect(issues.join(), String(budget)).toContain(`validation budget ${budget} is not a positive number of hours`);
      expect(issues.join(), String(budget)).not.toContain("buffer_percent");
    }
    for (const [a, c] of [[0, 1], [Number.NaN, 1], [32, Number.NaN], [Number.POSITIVE_INFINITY, 1], [0.004, 0]]) {
      expect(computeBufferPercent(a!, c!)).toBeNull();
    }
    expect(buildPlanSummary(0, 1, 1, null).buffer_percent).toBe(0);
  });

  it("the renderer shows the validated percentage", () => {
    expect(renderStructuredMarkdown(saved())).toContain("| Buffer (available − core) | 11 (34%) |");
  });
});
