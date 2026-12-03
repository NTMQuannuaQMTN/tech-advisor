import { readFileSync } from "node:fs";
import { ProfileSchema, type Profile } from "../src/schemas/profile.ts";
import { JobsFileSchema, type JobsFile } from "../src/schemas/job.ts";

/** Fresh copies of the canonical synthetic fixtures (student-001 + backend internships). */
export function baseProfile(): Record<string, unknown> {
  return JSON.parse(readFileSync("examples/profiles/student-001.json", "utf8")) as Record<string, unknown>;
}
export function baseJobs(): JobsFile {
  return JobsFileSchema.parse(JSON.parse(readFileSync("examples/jobs/backend-internships.json", "utf8")));
}
export function parsedProfile(overrides: Record<string, unknown> = {}): Profile {
  return ProfileSchema.parse({ ...baseProfile(), ...overrides });
}
export function mockResponse(stage: string): unknown {
  return JSON.parse(readFileSync(`examples/mock-llm/plan-v1/student-001/${stage}.json`, "utf8"));
}
