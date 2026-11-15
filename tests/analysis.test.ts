import { describe, expect, it } from "vitest";
import { postProcessJobAnalysis } from "../src/services/analyze-jobs.ts";
import { postProcessProfileAnalysis } from "../src/services/analyze-profile.ts";
import { JobAnalysisLlmSchema, ProfileAnalysisLlmSchema } from "../src/schemas/recommendation.ts";
import { LlmOutputError } from "../src/utils/errors.ts";
import { baseJobs, mockResponse, parsedProfile } from "./helpers.ts";

const jobs = baseJobs().jobs;

describe("postProcessJobAnalysis", () => {
  const llm = JobAnalysisLlmSchema.parse(mockResponse("analyze-jobs"));

  it("keeps requirements whose excerpts appear in the job text and derives coverage", () => {
    const { requirements } = postProcessJobAnalysis(llm, jobs);
    const req2 = requirements.find((r) => r.id === "req-2")!;
    expect(req2.supporting_job_ids).toEqual(["job-001", "job-002"]);
    expect(req2.coverage).toBe("2 of 2 supplied job description(s)");
    expect(requirements.find((r) => r.id === "req-3")!.coverage).toBe("1 of 2 supplied job description(s)");
  });

  it("drops requirements with invented excerpts (no requirements beyond the input)", () => {
    const { requirements, warnings } = postProcessJobAnalysis(llm, jobs);
    expect(requirements.some((r) => r.id === "req-11")).toBe(false);
    expect(warnings.join("\n")).toMatch(/req-11/);
  });

  it("removes evidence citing unknown job ids", () => {
    const { requirements } = postProcessJobAnalysis(
      {
        requirements: [
          {
            id: "req-1",
            name: "Redis",
            category: "tool_or_framework",
            requirement_type: "explicit",
            evidence: [
              { job_id: "job-999", excerpt: "Redis" },
              { job_id: "job-002", excerpt: "Redis" },
            ],
            normalization_note: null,
          },
        ],
      },
      jobs,
    );
    expect(requirements[0]!.evidence).toEqual([{ job_id: "job-002", excerpt: "Redis" }]);
  });

  it("fails when nothing is traceable", () => {
    expect(() =>
      postProcessJobAnalysis(
        {
          requirements: [
            {
              id: "req-1",
              name: "Rust",
              category: "technical_skill",
              requirement_type: "explicit",
              evidence: [{ job_id: "job-001", excerpt: "expert Rust developer" }],
              normalization_note: null,
            },
          ],
        },
        jobs,
      ),
    ).toThrow(LlmOutputError);
  });
});

describe("postProcessProfileAnalysis", () => {
  const { requirements } = postProcessJobAnalysis(JobAnalysisLlmSchema.parse(mockResponse("analyze-jobs")), jobs);
  const llm = ProfileAnalysisLlmSchema.parse(mockResponse("analyze-profile"));
  const profile = parsedProfile();

  it("downgrades 'demonstrated' claims that lack a verifiable project excerpt", () => {
    const result = postProcessProfileAnalysis(llm, profile, requirements);
    expect(result.capabilities.find((c) => c.name === "Docker")!.status).toBe("not_evidenced");
    expect(result.capabilities.find((c) => c.name === "REST API development")!.status).toBe(
      "demonstrated_from_user_description",
    );
  });

  it("downgrades demonstrated -> claimed_only when only a skill is cited", () => {
    const result = postProcessProfileAnalysis(
      {
        ...llm,
        capabilities: [
          {
            name: "TypeScript",
            requirement_ids: ["req-7"],
            status: "demonstrated_from_user_description",
            profile_evidence: [{ source: "skill", source_name: "TypeScript", excerpt: "TypeScript" }],
            note: null,
          },
        ],
      },
      profile,
      requirements,
    );
    expect(result.capabilities[0]!.status).toBe("claimed_only");
  });

  it("drops gaps with unknown requirement ids and derives job evidence for the rest", () => {
    const result = postProcessProfileAnalysis(llm, profile, requirements);
    expect(result.gaps.some((g) => g.id === "gap-6")).toBe(false);
    const gap2 = result.gaps.find((g) => g.id === "gap-2")!;
    expect(gap2.relevant_job_ids.sort()).toEqual(["job-001", "job-002"]);
    expect(gap2.job_evidence.length).toBeGreaterThan(0);
  });

  it("orders gaps deterministically by priority then confidence", () => {
    const result = postProcessProfileAnalysis(llm, profile, requirements);
    expect(result.gaps.map((g) => g.priority)).toEqual(["high", "high", "medium", "medium", "medium"]);
    expect(result.gaps[result.gaps.length - 1]!.confidence).toBe("low");
  });

  it("labels strengths as user-provided and unverified", () => {
    const result = postProcessProfileAnalysis(llm, profile, requirements);
    expect(result.strengths.length).toBeGreaterThan(0);
    for (const s of result.strengths) expect(s).toMatch(/not independently verified/);
  });

  it("handles an empty project history", () => {
    const empty = parsedProfile({ existing_projects: [], skills: [] });
    const result = postProcessProfileAnalysis(llm, empty, requirements);
    expect(result.strengths).toEqual([]);
    expect(result.capabilities.every((c) => c.status !== "demonstrated_from_user_description")).toBe(true);
    expect(result.projectThemes).toEqual([]);
  });
});
