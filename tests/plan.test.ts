/**
 * Ready-to-start plan contract (plan-v1). All fixtures here are hand-written; these tests check
 * structure and arithmetic, not whether any estimate is realistic.
 */
import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { preparePacket, structuredToBlind } from "../src/evaluation/compare.ts";
import { runBaseline } from "../src/evaluation/baseline.ts";
import { JobsFileSchema } from "../src/schemas/job.ts";
import { ProfileSchema, estimateExperienceBand, totalHourBudget } from "../src/schemas/profile.ts";
import {
  AnyStructuredReportSchema,
  CandidatesLlmSchema,
  GapReportSchema,
  LlmCandidateSchema,
  StructuredReportSchema,
  type GapReport,
  type LlmCandidate,
} from "../src/schemas/recommendation.ts";
import { LlmSession, createMockTransport, loadLlmConfig } from "../src/services/llm.ts";
import { HOURS_TOLERANCE, buildPlanSummary, checkCandidatePlan, formatHours, sumMilestoneHours } from "../src/services/plan.ts";
import { evaluateCandidate, rankCandidates, type RankingContext } from "../src/services/rank.ts";
import { runStructuredPipeline } from "../src/services/recommend.ts";
import { validateStructuredReport } from "../src/services/validate-recommendations.ts";
import { containsExcerpt } from "../src/utils/text.ts";
import { renderStructuredMarkdown } from "../src/utils/markdown.ts";
import { baseJobs, parsedProfile } from "./helpers.ts";

const PLAN_MOCK = "examples/mock-llm/plan-v1/student-001";
const LEGACY_MOCK = "examples/mock-llm/student-001";
const LEGACY_REPORT = "outputs/examples/mock-structured-student-001/report.json";

const fixture = CandidatesLlmSchema.parse(JSON.parse(readFileSync(`${PLAN_MOCK}/generate-candidates.json`, "utf8"))).candidates;
const session = (dir = PLAN_MOCK) => new LlmSession(loadLlmConfig({}), createMockTransport(dir), { logger: () => {}, sleep: async () => {} });

// Context from the plan-v1 mock pipeline (student-001, 32 h available, target 22.4 h).
const studentGaps: GapReport[] = (
  JSON.parse(readFileSync("examples/planning/student-001-core-queue.json", "utf8")).gaps as unknown[]
).map((g) => GapReportSchema.parse(g));
function ctx(profileOverrides: Record<string, unknown> = {}, gaps = studentGaps): RankingContext {
  const profile = parsedProfile(profileOverrides);
  return { profile, gaps, jobIds: ["job-001", "job-002"], experienceBand: estimateExperienceBand(profile), budgetHours: totalHourBudget(profile) };
}
/** The smaller core queue plan (21 h core, first task 1.5 h in M1). */
const queue = (): LlmCandidate => structuredClone(fixture[0]!);
const reasons = (c: LlmCandidate, context = ctx()) => {
  const r = evaluateCandidate(c, context);
  return r.accepted ? [] : r.rejected.reasons;
};
const accepted = (c: LlmCandidate, context = ctx()) => {
  const r = evaluateCandidate(c, context);
  if (!r.accepted) throw new Error(`expected acceptance, got: ${r.rejected.reasons.join("; ")}`);
  return r.recommendation;
};

describe("valid core plan", () => {
  it("separates core, buffer and stretch, with hours computed by code", () => {
    const rec = accepted(queue());
    expect(rec.plan).toEqual({
      available_hours: 32,
      target_fraction: 0.7,
      target_core_hours: 22.4,
      core_hours: 21,
      buffer_hours: 11,
      buffer_percent: 34,
      within_target: true,
      model_estimated_core_hours: 21,
      stretch_estimated_hours: 9,
    });
    expect(rec.estimated_hours).toBe(21);
    expect(sumMilestoneHours(rec.milestones)).toBe(21); // stretch's 9 h is not in any milestone
    expect(rec.first_task.milestone_id).toBe("M1");
    expect(rec.feasibility_warnings.join()).not.toMatch(/planning target/);
  });

  it("keeps a plan below the target as proposed instead of inflating it", () => {
    const rec = accepted(structuredClone(fixture[2]!)); // 14 h core
    expect(rec.plan.core_hours).toBe(14);
    expect(rec.estimated_hours).toBe(14);
    expect(rec.plan.buffer_hours).toBe(18);
    expect(rec.plan.within_target).toBe(true);
    expect(rec.score_adjustments.filter((a) => a.criterion === "feasibility")).toEqual([]);
  });
});

describe("hours and budget", () => {
  it("rejects milestone totals that disagree with core hours", () => {
    expect(reasons({ ...queue(), estimated_hours: 25 }).join()).toMatch(/core estimate 25h disagrees with the core milestone total 21h/);
  });

  it("tolerates rounding within the documented tolerance", () => {
    expect(reasons({ ...queue(), estimated_hours: 21 + HOURS_TOLERANCE }).join()).not.toMatch(/disagrees/);
    expect(reasons({ ...queue(), estimated_hours: 21 + HOURS_TOLERANCE + 0.01 }).join()).toMatch(/disagrees/);
  });

  it("rejects core work above the available hours", () => {
    const c = queue();
    c.milestones[2]!.estimated_hours = 7; // milestones 6 + 5 + 7 + 16 = 34 h > 32 h available
    c.milestones[3]!.estimated_hours = 16;
    c.estimated_hours = sumMilestoneHours(c.milestones);
    expect(c.estimated_hours).toBe(34);
    expect(reasons(c).join()).toMatch(/exceeds time budget \(34h core work vs 32h available\)/);
  });

  it("warns and caps feasibility when core work is above the 70% target but within budget", () => {
    const rec = accepted(structuredClone(fixture[1]!)); // 24 h core vs 22.4 h target
    expect(rec.plan.within_target).toBe(false);
    expect(rec.plan.buffer_hours).toBe(8);
    expect(rec.feasibility_warnings.join()).toMatch(/above the 70% planning target \(22.4h\); only 8h of buffer/);
    expect(rec.scores.feasibility).toBe(3);
    expect(rec.score_adjustments).toContainEqual(expect.objectContaining({ criterion: "feasibility", from: 4, to: 3 }));
  });

  it("handles small budgets, decimal hours and float rounding", () => {
    const small = ctx({ available_hours_per_week: 1.5, project_duration_weeks: 3 });
    expect(small.budgetHours).toBe(4.5);
    const c = queue();
    c.core_features = ["Integration tests for the login endpoint"];
    c.milestones = [1, 2, 3].map((i) => ({ id: `M${i}`, title: `Part ${i}`, description: "d", estimated_hours: 1.1, work_types: ["setup", "testing", "documentation", "demo"] as const }));
    c.estimated_hours = 3.3;
    c.first_task = { ...c.first_task!, milestone_id: "M1", estimated_hours: 0.75 };
    const rec = accepted(c, small);
    expect(0.1 + 0.1 + 0.1).not.toBe(0.3); // float noise exists...
    expect(rec.plan.core_hours).toBe(3.3); // ...but plan numbers are rounded to 2 decimals
    expect(rec.plan.target_core_hours).toBe(3.15);
    expect(rec.plan.within_target).toBe(false);
    expect(rec.plan.buffer_hours).toBe(1.2);
    expect(formatHours(1.1 + 1.1 + 1.1)).toBe("3.3");
    expect(buildPlanSummary(4.5, 3, 3, null).buffer_percent).toBe(33);
  });

  it("rejects non-positive milestone hours", () => {
    const c = queue();
    c.milestones[1]!.estimated_hours = 0;
    c.estimated_hours = sumMilestoneHours(c.milestones);
    expect(reasons(c).join()).toMatch(/without a positive hour estimate: M2/);
  });
});

describe("first task", () => {
  const withTask = (patch: Partial<NonNullable<LlmCandidate["first_task"]>> | null) => {
    const c = queue();
    c.first_task = patch === null ? null : { ...c.first_task!, ...patch };
    return c;
  };

  it("is required and never fabricated", () => {
    expect(reasons(withTask(null))).toContain("missing first task");
  });

  it("rejects structurally incomplete tasks", () => {
    expect(reasons(withTask({ done_when: " " })).join()).toMatch(/first task is incomplete/);
    expect(reasons(withTask({ title: "" })).join()).toMatch(/first task is incomplete/);
    expect(reasons(withTask({ milestone_id: "" })).join()).toMatch(/first task is incomplete/);
  });

  it("rejects vague tasks without a concrete output", () => {
    expect(reasons(withTask({ title: "Learn backend development", done_when: "When you feel comfortable with it" })).join()).toMatch(
      /study-only|not observable/,
    );
    expect(reasons(withTask({ title: "Set up everything for the project" })).join()).toMatch(/not a single concrete action/);
    expect(reasons(withTask({ done_when: "It is done" })).join()).toMatch(/not observable/);
    // A study task that produces a checkable artifact is acceptable.
    expect(reasons(withTask({ title: "Read the SKIP LOCKED docs and write a one-page note", done_when: "notes/skip-locked.md is committed with an example query" }))).toEqual([]);
  });

  it("rejects estimates above 2 hours, above the linked milestone or above the core plan", () => {
    expect(reasons(withTask({ estimated_hours: 2.5 })).join()).toMatch(/exceeds the 2-hour limit/);
    expect(reasons(withTask({ estimated_hours: 0 })).join()).toMatch(/positive hour estimate/);
    const c = queue();
    c.milestones[0]!.estimated_hours = 1;
    c.estimated_hours = sumMilestoneHours(c.milestones);
    expect(reasons(c).join()).toMatch(/first task \(1.5h\) is longer than its milestone M1 \(1h\)/);
    const tiny = queue();
    tiny.milestones = [{ id: "M1", title: "All", description: "All core work", estimated_hours: 1, work_types: ["setup", "implementation", "testing", "documentation", "demo"] }];
    tiny.estimated_hours = 1;
    expect(reasons(tiny).join()).toMatch(/longer than the whole core plan \(1h\)/);
  });

  it("rejects first-task hours counted on top of the milestones", () => {
    expect(reasons({ ...queue(), estimated_hours: 22.5 }).join()).toMatch(/counted twice: core estimate 22.5h = milestone total 21h \+ first task 1.5h/);
  });

  it("normalises whitespace in milestone ids so the report's references match exactly", () => {
    const c = queue();
    c.milestones[0]!.id = " M1 ";
    const rec = accepted(c); // first task references "M1"
    expect(rec.milestones[0]!.id).toBe("M1");
    expect(rec.first_task.milestone_id).toBe("M1");
  });

  it("rejects broken and duplicate milestone references", () => {
    expect(reasons(withTask({ milestone_id: "M9" })).join()).toMatch(/unknown milestone "M9"/);
    const dup = queue();
    dup.milestones[1]!.id = "M1";
    expect(reasons(dup).join()).toMatch(/duplicate milestone id\(s\): M1/);
  });

  it("applies the existing language safeguards to first-task text", () => {
    expect(reasons(withTask({ done_when: "The test passes, giving you a 50% higher chance of getting hired" })).join()).toMatch(/hiring/);
  });
});

describe("stretch stays optional", () => {
  it("rejects a stretch item that is also core scope", () => {
    const c = queue();
    c.core_features.push("Priority scheduling for urgent jobs");
    expect(reasons(c).join()).toMatch(/stretch item "Priority scheduling for urgent jobs" is also listed as core scope/);
  });

  it("rejects core deliverables, milestones or first tasks that need stretch work", () => {
    const c = queue();
    c.portfolio_deliverables.push({ deliverable: "Metrics endpoint with job counts by status", how_to_verify: "curl /metrics" });
    expect(reasons(c).join()).toMatch(/deliverable 3 names stretch item "Metrics endpoint with job counts by status" as core work without excluding it/);
    const m = queue();
    m.milestones[3]!.description += " Also finish the stretch features before the demo.";
    expect(reasons(m).join()).toMatch(/core work requires stretch work \(milestone M4: "Also finish the stretch features before the demo"\)/);
  });

  it("rejects missing scope boundaries and invalid stretch estimates", () => {
    expect(reasons({ ...queue(), scope_boundaries: [] }).join()).toMatch(/no stated boundaries/);
    expect(reasons({ ...queue(), stretch_estimated_hours: 0 }).join()).toMatch(/stretch estimate must be a positive number/);
    expect(accepted({ ...queue(), stretch_estimated_hours: null }).plan.stretch_estimated_hours).toBeNull();
  });

  it("warns when core milestones leave out testing/documentation/demo work", () => {
    const c = queue();
    c.milestones = c.milestones.map((m) => ({ ...m, work_types: ["implementation"] as const }));
    const rec = accepted(c);
    expect(rec.feasibility_warnings.join()).toMatch(/no setup\/testing\/documentation\/demo work/);
    expect(rec.scores.feasibility).toBe(3);
  });
});

describe("planning examples for the five synthetic profiles (hand-written)", () => {
  const files = readdirSync("examples/planning").filter((f) => f.endsWith(".json"));
  it("covers all five profiles plus a small-budget case", () => {
    const profiles = new Set(files.map((f) => JSON.parse(readFileSync(`examples/planning/${f}`, "utf8")).profile));
    expect(profiles.size).toBe(5);
    expect(files.length).toBe(6);
  });

  for (const f of files) {
    it(`${f}: is labelled, grounded in its job text and satisfies the contract`, () => {
      const ex = JSON.parse(readFileSync(`examples/planning/${f}`, "utf8"));
      expect(ex.label).toMatch(/MANUALLY AUTHORED/);
      const profile = ProfileSchema.parse({ ...JSON.parse(readFileSync(ex.profile, "utf8")), ...ex.profile_overrides });
      const jobs = JobsFileSchema.parse(JSON.parse(readFileSync(ex.jobs, "utf8")));
      const gaps = (ex.gaps as unknown[]).map((g) => GapReportSchema.parse(g));
      for (const g of gaps) for (const e of g.job_evidence) {
        expect(containsExcerpt(jobs.jobs.find((j) => j.id === e.job_id)!.description, e.excerpt), `${f}: "${e.excerpt}"`).toBe(true);
      }
      const context: RankingContext = { profile, gaps, jobIds: jobs.jobs.map((j) => j.id), experienceBand: estimateExperienceBand(profile), budgetHours: totalHourBudget(profile) };
      const rec = accepted(LlmCandidateSchema.parse(ex.candidate), context);
      expect(rec.plan.available_hours).toBe(ex.expect.available_hours);
      expect(rec.plan.core_hours).toBe(ex.expect.core_hours);
      expect(rec.plan.buffer_hours).toBe(ex.expect.buffer_hours);
      expect(rec.plan.within_target).toBe(ex.expect.within_target);
      expect(rec.feasibility_warnings.some((w) => /planning target/.test(w))).toBe(!ex.expect.within_target);
    });
  }
});

describe("full pipeline with plan-v1 fixtures", () => {
  it("produces a valid schema-v2 report and renders a start-here plan", async () => {
    const report = await runStructuredPipeline(session(), parsedProfile(), baseJobs(), { mode: "mock" });
    expect(StructuredReportSchema.safeParse(report).success).toBe(true);
    expect(report.schema_version).toBe("2");
    expect(report.recommendations.map((r) => r.candidate_id)).toEqual(["cand-1", "cand-3", "cand-2"]);
    expect(validateStructuredReport(report, { jobIds: ["job-001", "job-002"], budgetHours: 32 })).toEqual([]);
    const md = renderStructuredMarkdown(report);
    expect(md).toContain("**Start with #1, “Postgres Job Queue with Retries and Dead-Letter Handling”.**");
    expect(md).toContain("| Buffer (available − core) | 11 (34%) |");
    expect(md).toContain("| Optional stretch (outside core and buffer) | ~9 |");
    expect(md).toContain("← first task is part of this milestone");
    expect(md).toMatch(/above\*\* the 70% planning target/); // cand-2 is above target
    expect(md).toContain("an excerpt appearing in a description does not by itself prove it supports the stated requirement");
  });

  it("validator catches tampered plan arithmetic and references", async () => {
    const report = await runStructuredPipeline(session(), parsedProfile(), baseJobs(), { mode: "mock" });
    const ctxV = { jobIds: ["job-001", "job-002"], budgetHours: 32 };
    const r1 = structuredClone(report);
    r1.recommendations[0]!.plan.buffer_hours = 20;
    expect(validateStructuredReport(r1, ctxV).join()).toMatch(/buffer_hours 20 ≠ available − core \(11\)/);
    const r2 = structuredClone(report);
    r2.recommendations[0]!.first_task.milestone_id = "M7";
    expect(validateStructuredReport(r2, ctxV).join()).toMatch(/unknown milestone "M7"/);
    const r3 = structuredClone(report);
    r3.recommendations[2]!.feasibility_warnings = [];
    expect(validateStructuredReport(r3, ctxV).join()).toMatch(/above the planning target without a buffer warning/);
    const r4 = structuredClone(report);
    r4.recommendations[0]!.stretch_features.push(r4.recommendations[0]!.core_features[0]!);
    expect(validateStructuredReport(r4, ctxV).join()).toMatch(/is also a core feature/);
  });

  it("returns fewer recommendations honestly when only one plan fits", async () => {
    const result = rankCandidates([fixture[0]!, fixture[3]!, fixture[4]!], ctx());
    expect(result.recommendations).toHaveLength(1);
    expect(result.warnings.join()).toMatch(/Only 1 candidate\(s\) passed validation.*No recommendations were fabricated/);
  });
});

describe("historical outputs", () => {
  const legacy = JSON.parse(readFileSync(LEGACY_REPORT, "utf8"));

  it("keep legacy schema-v1 reports readable without inventing plan data", () => {
    expect(StructuredReportSchema.safeParse(legacy).success).toBe(false);
    const parsed = AnyStructuredReportSchema.parse(legacy);
    expect(parsed.schema_version).toBe("1");
    expect(validateStructuredReport(legacy, { jobIds: ["job-001", "job-002"], budgetHours: 32 })).toEqual([]);
    const md = renderStructuredMarkdown(parsed);
    expect(md).toContain("Legacy report (schema v1)");
    expect(md).not.toMatch(/First task|Buffer \(available|Start with #1/);
    const blind = structuredToBlind(parsed);
    expect(blind.every((b) => b.first_task === undefined && b.time_plan === undefined && b.scope_boundaries === undefined)).toBe(true);
  });

  it("refuse to replay legacy candidate fixtures through the plan-v1 pipeline", async () => {
    await expect(runStructuredPipeline(session(LEGACY_MOCK), parsedProfile(), baseJobs(), { mode: "mock" })).rejects.toThrow(
      /generate-candidates.*malformed/,
    );
  });

  it("leave the baseline unchanged and without plan fields in the blind packet", async () => {
    const structured = await runStructuredPipeline(session(), parsedProfile(), baseJobs(), { mode: "mock" });
    const baseline = await runBaseline(session(), parsedProfile(), baseJobs(), "mock");
    expect(Object.keys(baseline.recommendations[0]!)).not.toContain("first_task");
    const p = preparePacket({ structured, baseline, profile: parsedProfile(), jobs: baseJobs(), seed: "s", sources: { structured: "", baseline: "" } });
    const sections = p.markdown.split("## Output ").slice(1);
    const withPlan = sections.filter((s) => s.includes("**First task:**"));
    expect(withPlan).toHaveLength(1); // only the structured output has a first task
    expect(p.markdown).not.toMatch(/\b(?:gap|req|cand)-\d+\b|weighted|\bstructured\b|\bbaseline\b/i);
  });
});
