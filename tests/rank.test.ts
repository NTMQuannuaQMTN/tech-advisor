import { describe, expect, it } from "vitest";
import { evaluateCandidate, rankCandidates, type RankingContext } from "../src/services/rank.ts";
import { WEIGHTS, findHiringProbabilityClaims, findUnsupportedSkillClaims, weightedScore } from "../src/services/rules.ts";
import { postProcessJobAnalysis } from "../src/services/analyze-jobs.ts";
import { postProcessProfileAnalysis } from "../src/services/analyze-profile.ts";
import {
  CandidatesLlmSchema,
  JobAnalysisLlmSchema,
  ProfileAnalysisLlmSchema,
  type LlmCandidate,
} from "../src/schemas/recommendation.ts";
import { estimateExperienceBand, totalHourBudget } from "../src/schemas/profile.ts";
import { baseJobs, mockResponse, parsedProfile } from "./helpers.ts";

const jobs = baseJobs().jobs;
const { requirements } = postProcessJobAnalysis(JobAnalysisLlmSchema.parse(mockResponse("analyze-jobs")), jobs);
const fixtureCandidates = CandidatesLlmSchema.parse(mockResponse("generate-candidates")).candidates;

function ctx(profileOverrides: Record<string, unknown> = {}): RankingContext {
  const profile = parsedProfile(profileOverrides);
  const { gaps } = postProcessProfileAnalysis(
    ProfileAnalysisLlmSchema.parse(mockResponse("analyze-profile")),
    profile,
    requirements,
  );
  return {
    profile,
    gaps,
    jobIds: jobs.map((j) => j.id),
    experienceBand: estimateExperienceBand(profile),
    budgetHours: totalHourBudget(profile),
  };
}

function candidate(overrides: Partial<LlmCandidate> = {}): LlmCandidate {
  return { ...structuredClone(fixtureCandidates[0]!), ...overrides };
}

/** Replaces the core plan with one milestone of `hours` that covers every kind of work. */
function withCoreHours(hours: number, overrides: Partial<LlmCandidate> = {}): LlmCandidate {
  const c = candidate(overrides);
  c.milestones = [{ id: "M1", title: "Core work", description: "All core work", estimated_hours: hours, work_types: ["setup", "implementation", "testing", "documentation", "demo"] }];
  c.estimated_hours = hours;
  c.first_task = { ...c.first_task!, milestone_id: "M1", estimated_hours: Math.min(1, hours) };
  return c;
}

function rejectionReasons(c: LlmCandidate, context = ctx()): string[] {
  const r = evaluateCandidate(c, context);
  return r.accepted ? [] : r.rejected.reasons;
}

describe("weightedScore", () => {
  it("weights sum to 100%", () => {
    expect(Object.values(WEIGHTS).reduce((a, b) => a + b, 0)).toBe(100);
  });
  it("computes the documented example deterministically", () => {
    expect(weightedScore({ job_relevance: 5, personalization: 5, feasibility: 4, technical_depth: 5, actionability: 4 })).toBe(4.7);
    expect(weightedScore({ job_relevance: 5, personalization: 5, feasibility: 5, technical_depth: 5, actionability: 5 })).toBe(5);
    expect(weightedScore({ job_relevance: 1, personalization: 1, feasibility: 1, technical_depth: 1, actionability: 1 })).toBe(1);
    expect(weightedScore({ job_relevance: 4, personalization: 3, feasibility: 5, technical_depth: 2, actionability: 4 })).toBe(3.65);
  });
});

describe("candidate rejection rules", () => {
  it("accepts a well-formed candidate", () => {
    expect(evaluateCandidate(candidate(), ctx()).accepted).toBe(true);
  });

  it("rejects candidates that exceed the time budget", () => {
    expect(rejectionReasons(withCoreHours(40)).join()).toMatch(/exceeds time budget \(40h/);
  });

  // plan-v1: a milestone total that disagrees with the core estimate is rejected (it used to be silently adopted).
  it("rejects a core estimate that disagrees with the milestone total", () => {
    const c = candidate({ estimated_hours: 15 });
    expect(rejectionReasons(c).join()).toMatch(/disagrees with the core milestone total 21h/);
  });

  // plan-v1: the 85% "tight budget" cap became the 70% planning target.
  it("flags plans above the 70% planning target and caps feasibility", () => {
    const r = evaluateCandidate(withCoreHours(26), ctx());
    expect(r.accepted).toBe(true);
    if (r.accepted) {
      expect(r.recommendation.scores.feasibility).toBe(3);
      expect(r.recommendation.feasibility_warnings.join()).toMatch(/planning target/);
    }
  });

  it("rejects non-positive time estimates", () => {
    expect(rejectionReasons(withCoreHours(0)).join()).toMatch(/non-positive/);
  });

  it("rejects unrealistic scope and penalises crowded scope", () => {
    const many = Array.from({ length: 12 }, (_, i) => `feature ${i}`);
    expect(rejectionReasons(candidate({ core_features: many })).join()).toMatch(/unrealistic scope/);
    const r = evaluateCandidate(withCoreHours(12, { core_features: many.slice(0, 8) }), ctx());
    expect(r.accepted && r.recommendation.scores.feasibility).toBe(2);
  });

  it("rejects duplicates of an existing project without meaningful additional scope", () => {
    const declared = candidate({ overlap_with_existing_project: { project_name: "Task Management API", additional_scope: "tags" } });
    expect(rejectionReasons(declared).join()).toMatch(/duplicates existing project/);
    const undeclared = candidate({ title: "Task Management API with Auth" });
    expect(rejectionReasons(undeclared).join()).toMatch(/duplicates existing project/);
  });

  it("allows extending an existing project with substantial new scope", () => {
    const c = candidate({
      overlap_with_existing_project: {
        project_name: "Task Management API",
        additional_scope: "Adds automated tests, a CI pipeline and containerization, none of which exist today.",
      },
    });
    expect(evaluateCandidate(c, ctx()).accepted).toBe(true);
  });

  it("rejects unsupported job relevance and unknown references", () => {
    expect(rejectionReasons(candidate({ targeted_gap_ids: ["gap-404"] })).join()).toMatch(/does not address any identified gap/);
    // gap-3 is only linked to job-002, so citing job-001 alone is not traceable.
    expect(rejectionReasons(candidate({ targeted_gap_ids: ["gap-3"], supporting_job_ids: ["job-001"] })).join()).toMatch(
      /unsupported job relevance/,
    );
    expect(rejectionReasons(candidate({ supporting_job_ids: ["job-777"] })).join()).toMatch(/unsupported job relevance/);
  });

  it("drops partially untraceable job ids and lowers job relevance", () => {
    const r = evaluateCandidate(candidate({ targeted_gap_ids: ["gap-3"], supporting_job_ids: ["job-001", "job-002"] }), ctx());
    expect(r.accepted).toBe(true);
    if (r.accepted) {
      expect(r.recommendation.supporting_job_ids).toEqual(["job-002"]);
      expect(r.recommendation.scores.job_relevance).toBe(4);
      expect(r.recommendation.score_adjustments[0]).toMatchObject({ criterion: "job_relevance", from: 5, to: 4 });
    }
  });

  it("rejects excessive complexity for a beginner and penalises one-level stretch", () => {
    const beginner = ctx({ skills: [], existing_projects: [] });
    expect(beginner.experienceBand).toBe("beginner");
    expect(rejectionReasons(candidate({ difficulty: "advanced" }), beginner).join()).toMatch(/excessive complexity/);
    const r = evaluateCandidate(candidate({ difficulty: "intermediate" }), beginner);
    expect(r.accepted && r.recommendation.scores.feasibility).toBe(3);
  });

  it("rejects candidates without observable deliverables", () => {
    expect(rejectionReasons(candidate({ portfolio_deliverables: [] })).join()).toMatch(/observable/);
    expect(rejectionReasons(candidate({ portfolio_deliverables: [{ deliverable: "Repo", how_to_verify: " " }] })).join()).toMatch(
      /observable/,
    );
  });

  it("penalises paid services when the profile has a budget constraint", () => {
    const r = evaluateCandidate(candidate({ requires_paid_services: true }), ctx());
    expect(r.accepted && r.recommendation.scores.feasibility).toBe(3);
  });

  it("rejects verified-skill claims and hiring probabilities", () => {
    expect(rejectionReasons(candidate({ why_recommended: "Builds on your proven expertise in PostgreSQL." })).join()).toMatch(/verified/);
    expect(rejectionReasons(candidate({ summary: "This guarantees you an interview at job-001." })).join()).toMatch(/hiring/);
  });

  it("rejects candidates below the minimum weighted score", () => {
    const low = { job_relevance: 2, personalization: 2, feasibility: 2, technical_depth: 2, actionability: 2 };
    expect(rejectionReasons(candidate({ proposed_scores: low })).join()).toMatch(/below minimum/);
  });
});

describe("claim detectors", () => {
  it("ignores negated phrases", () => {
    expect(findUnsupportedSkillClaims("These are not verified skills; they are self-reported.")).toEqual([]);
    expect(findHiringProbabilityClaims("No project can guarantee an interview.")).toEqual([]);
  });
  it("detects positive claims", () => {
    expect(findUnsupportedSkillClaims("You have mastered Redis")).toHaveLength(1);
    expect(findHiringProbabilityClaims("a 3x more likely outcome")).toHaveLength(1);
    expect(findHiringProbabilityClaims("increases your probability of getting hired")).toHaveLength(1);
  });
});

describe("rankCandidates", () => {
  it("returns three distinct recommendations from the fixture, ranked deterministically", () => {
    const result = rankCandidates(fixtureCandidates, ctx());
    expect(result.recommendations.map((r) => r.candidate_id)).toEqual(["cand-1", "cand-3", "cand-2"]);
    expect(result.recommendations.map((r) => r.rank)).toEqual([1, 2, 3]);
    const rejected = Object.fromEntries(result.rejected.map((r) => [r.candidate_id, r.reasons.join("; ")]));
    expect(rejected["cand-4"]).toMatch(/exceeds time budget/);
    expect(rejected["cand-5"]).toMatch(/duplicates existing project/);
    expect(rejected["cand-6"]).toMatch(/near-duplicate/);
    expect(rejected["cand-7"]).toMatch(/hiring/);
  });

  it("is order-independent", () => {
    const a = rankCandidates(fixtureCandidates, ctx()).recommendations.map((r) => r.candidate_id);
    const b = rankCandidates([...fixtureCandidates].reverse(), ctx()).recommendations.map((r) => r.candidate_id);
    expect(b).toEqual(a);
  });

  it("returns fewer than three when fewer are valid, without padding", () => {
    const onlyOne = [fixtureCandidates[0]!, fixtureCandidates[3]!, fixtureCandidates[4]!];
    const result = rankCandidates(onlyOne, ctx());
    expect(result.recommendations).toHaveLength(1);
    expect(result.warnings.join()).toMatch(/Only 1 candidate/);
  });

  it("rejects duplicate candidate ids", () => {
    const result = rankCandidates([fixtureCandidates[0]!, fixtureCandidates[0]!], ctx());
    expect(result.recommendations).toHaveLength(1);
    expect(result.rejected[0]!.reasons).toEqual(["duplicate candidate id"]);
  });
});
