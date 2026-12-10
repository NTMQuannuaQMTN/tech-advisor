import { describe, it, expect } from "vitest";
import {
  buildIntakeRequest,
  draftResume,
  validateResumeFile,
  type IntakeFields,
} from "../src/web/intake.mjs";
import { ProfileSchema } from "../src/schemas/profile.ts";
import { JobsFileSchema } from "../src/schemas/job.ts";

const fields = (): IntakeFields => ({
  reviewed: true,
  role: "Backend engineer intern",
  education: "Computer Science undergraduate",
  skills: "TypeScript, PostgreSQL",
  level: "beginner",
  hours: 8,
  weeks: 4,
  projectName: "Campus API",
  projectDescription: "Built a REST API for campus events using TypeScript.",
  interests: "Backend systems",
  constraints: "Free tools only",
  jobDescription:
    "Build backend APIs with TypeScript and relational databases. Write tests and document your design.",
});
describe("reviewed résumé intake", () => {
  it("builds a valid pipeline input from reviewed fields, preserving constraints and domain values", () => {
    const request = buildIntakeRequest(fields());
    const profile = ProfileSchema.parse(request.profile);
    expect(JobsFileSchema.parse(request.jobs).jobs[0]?.description).toBe(
      fields().jobDescription,
    );
    expect(profile.available_hours_per_week).toBe(8);
    expect(profile.project_duration_weeks).toBe(4);
    expect(profile.existing_projects[0]?.description).toBe(
      fields().projectDescription,
    );
    expect(profile.constraints).toEqual(["Free tools only"]);
    expect(request.mock).toBe(false);
  });
  it("never forwards a raw résumé, filename or incidental contact fields", () => {
    const request = buildIntakeRequest({
      ...fields(),
      resumeText: "Private Name secret@example.com",
      fileName: "private-resume.pdf",
    } as IntakeFields);
    expect(JSON.stringify(request)).not.toMatch(
      /Private Name|secret@example.com|private-resume.pdf|resumeText/,
    );
  });
  it("requires reviewed consent, a meaningful job description, explicit skill assessment and a valid budget", () => {
    expect(() => buildIntakeRequest({ ...fields(), reviewed: false })).toThrow(
      /Review/,
    );
    expect(() =>
      buildIntakeRequest({ ...fields(), jobDescription: "developer" }),
    ).toThrow(/description/);
    expect(() => buildIntakeRequest({ ...fields(), level: "" })).toThrow(
      /level/,
    );
    for (const invalid of [
      { hours: 0 },
      { hours: 61 },
      { weeks: 1.5 },
      { weeks: 27 },
      { hours: 1, weeks: 2 },
    ])
      expect(() => buildIntakeRequest({ ...fields(), ...invalid })).toThrow(
        /hours/,
      );
  });
  it("does not fabricate project evidence or skill verification from a résumé mention", () => {
    const draft = draftResume(
      "Education\nComputer Science undergraduate\nSkills\nJavaScript, C++, React Native, PostgreSQL\nProjects\nCampus API: built a REST endpoint.\nEducation\nOther text",
    );
    expect(draft.skills).toContain("JavaScript");
    expect(draft.skills).toContain("C++");
    expect(draft.skills).not.toContain("Java");
    expect(draft.projectDescription).toBe("Campus API: built a REST endpoint.");
    expect(draftResume("Student. Python projects.").projectDescription).toBe(
      "",
    );
    const p = ProfileSchema.parse(buildIntakeRequest(fields()).profile);
    expect(p.existing_projects[0]?.evidence).toEqual([]);
  });
  it("rejects empty, oversized and unsupported files without truncating résumé text", () => {
    expect(() => validateResumeFile({ name: "resume.exe", size: 10 })).toThrow(
      /PDF/,
    );
    expect(() => validateResumeFile({ name: "resume.pdf", size: 0 })).toThrow(
      /empty/,
    );
    expect(() =>
      validateResumeFile({ name: "resume.txt", size: 6 * 1024 * 1024 }),
    ).toThrow(/5 MB/);
    expect(() => draftResume("")).toThrow(/No readable text/);
    expect(() => draftResume("x".repeat(40001))).toThrow(/too long/);
  });
});
