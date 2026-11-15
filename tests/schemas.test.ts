import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ProfileSchema, estimateExperienceBand, totalHourBudget } from "../src/schemas/profile.ts";
import { JobsFileSchema } from "../src/schemas/job.ts";
import { parseWithSchema } from "../src/utils/files.ts";
import { InputError } from "../src/utils/errors.ts";
import { baseProfile, baseJobs } from "./helpers.ts";

describe("ProfileSchema", () => {
  it("accepts every synthetic example profile", () => {
    for (const file of readdirSync("examples/profiles")) {
      const data: unknown = JSON.parse(readFileSync(`examples/profiles/${file}`, "utf8"));
      const result = ProfileSchema.safeParse(data);
      expect(result.success, file).toBe(true);
    }
  });

  it("accepts empty skills and empty project history", () => {
    const p = ProfileSchema.parse({ ...baseProfile(), skills: [], existing_projects: [] });
    expect(p.existing_projects).toEqual([]);
    expect(estimateExperienceBand(p)).toBe("beginner");
  });

  it("supports multiple target roles", () => {
    const p = ProfileSchema.parse({ ...baseProfile(), target_roles: ["Backend Intern", "Platform Intern"] });
    expect(p.target_roles).toHaveLength(2);
  });

  it("rejects duplicate (conflicting) target roles", () => {
    const r = ProfileSchema.safeParse({ ...baseProfile(), target_roles: ["Backend Intern", "backend intern"] });
    expect(r.success).toBe(false);
  });

  it("rejects missing required fields", () => {
    const { target_roles: _omit, ...rest } = baseProfile();
    expect(ProfileSchema.safeParse(rest).success).toBe(false);
    expect(ProfileSchema.safeParse({ ...baseProfile(), target_roles: [] }).success).toBe(false);
  });

  it.each([
    [{ available_hours_per_week: 0 }],
    [{ available_hours_per_week: -5 }],
    [{ available_hours_per_week: 200 }],
    [{ project_duration_weeks: 0 }],
    [{ project_duration_weeks: 2.5 }],
    [{ project_duration_weeks: 100 }],
    [{ available_hours_per_week: 1, project_duration_weeks: 2 }],
  ])("rejects invalid time budget %o", (override) => {
    expect(ProfileSchema.safeParse({ ...baseProfile(), ...override }).success).toBe(false);
  });

  it("rejects unexpected personal fields (data minimisation)", () => {
    const r = ProfileSchema.safeParse({ ...baseProfile(), email: "someone@example.com", full_name: "X" });
    expect(r.success).toBe(false);
  });

  it("computes the total hour budget", () => {
    expect(totalHourBudget(ProfileSchema.parse(baseProfile()))).toBe(32);
  });

  it("error messages do not echo input values", () => {
    const secret = "SENSITIVE-VALUE-123";
    try {
      parseWithSchema(ProfileSchema, { ...baseProfile(), available_hours_per_week: secret }, "profile");
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(InputError);
      expect((e as Error).message).not.toContain(secret);
    }
  });
});

describe("JobsFileSchema", () => {
  it("accepts every synthetic example jobs file", () => {
    for (const file of readdirSync("examples/jobs")) {
      const data: unknown = JSON.parse(readFileSync(`examples/jobs/${file}`, "utf8"));
      expect(JobsFileSchema.safeParse(data).success, file).toBe(true);
    }
  });

  it("rejects a job with a missing description", () => {
    const jobs = baseJobs();
    const { description: _d, ...noDesc } = jobs.jobs[0]!;
    expect(JobsFileSchema.safeParse({ jobs: [noDesc] }).success).toBe(false);
  });

  it("rejects an empty / too-short description", () => {
    const jobs = baseJobs();
    expect(JobsFileSchema.safeParse({ jobs: [{ ...jobs.jobs[0]!, description: "" }] }).success).toBe(false);
    expect(JobsFileSchema.safeParse({ jobs: [{ ...jobs.jobs[0]!, description: "APIs" }] }).success).toBe(false);
  });

  it("rejects an empty jobs list and duplicate job ids", () => {
    expect(JobsFileSchema.safeParse({ jobs: [] }).success).toBe(false);
    const j = baseJobs().jobs[0]!;
    expect(JobsFileSchema.safeParse({ jobs: [j, j] }).success).toBe(false);
  });
});
