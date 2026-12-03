import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync, mkdirSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { LlmSession, createMockTransport, loadLlmConfig, type LlmTransport } from "../src/services/llm.ts";
import { roleAlignmentWarnings, runStructuredPipeline } from "../src/services/recommend.ts";
import { validateStructuredReport } from "../src/services/validate-recommendations.ts";
import { StructuredReportSchema, type StructuredReport } from "../src/schemas/recommendation.ts";
import { prepareOutputDir, writeFileSafe } from "../src/utils/files.ts";
import { OutputExistsError } from "../src/utils/errors.ts";
import { baseJobs, mockResponse, parsedProfile } from "./helpers.ts";

const MOCK_DIR = "examples/mock-llm/plan-v1/student-001";
const quiet = { logger: () => {}, sleep: async () => {} };

function mockSession(transport: LlmTransport = createMockTransport(MOCK_DIR)): LlmSession {
  return new LlmSession(loadLlmConfig({}), transport, quiet);
}

async function fixtureReport(): Promise<StructuredReport> {
  return runStructuredPipeline(mockSession(), parsedProfile(), baseJobs(), { mode: "mock" });
}

const ctx = { jobIds: ["job-001", "job-002"], budgetHours: 32 };

describe("runStructuredPipeline (mock LLM)", () => {
  it("produces a schema-valid report with three recommendations", async () => {
    const report = await fixtureReport();
    expect(StructuredReportSchema.safeParse(report).success).toBe(true);
    expect(report.recommendations).toHaveLength(3);
    expect(report.limitations.join()).toMatch(/MOCK RUN/);
    expect(report.limitations.join()).toMatch(/SYNTHETIC/);
    expect(validateStructuredReport(report, ctx)).toEqual([]);
  });

  it("is deterministic given the same model responses", async () => {
    expect(await fixtureReport()).toEqual(await fixtureReport());
  });

  it("fails cleanly on a malformed model response", async () => {
    const transport: LlmTransport = async () => ({ text: "Sure! Here are the requirements: ...", stopReason: "end_turn", usage: null, model: "m" });
    await expect(runStructuredPipeline(mockSession(transport), parsedProfile(), baseJobs(), { mode: "mock" })).rejects.toThrow(
      /malformed/,
    );
  });

  it("returns no recommendations (not fabricated ones) when no gaps are traceable", async () => {
    const transport: LlmTransport = async (req) => {
      const body =
        req.stage === "analyze-profile"
          ? { ...(mockResponse("analyze-profile") as object), gaps: [] }
          : mockResponse(req.stage);
      return { text: JSON.stringify(body), stopReason: "end_turn", usage: null, model: "m" };
    };
    const session = mockSession(transport);
    const report = await runStructuredPipeline(session, parsedProfile(), baseJobs(), { mode: "mock" });
    expect(report.recommendations).toEqual([]);
    expect(session.callRecords.map((c) => c.stage)).not.toContain("generate-candidates");
  });

  it("warns about target roles with no matching job description", () => {
    const profile = parsedProfile({ target_roles: ["Backend Software Engineer Intern", "Machine Learning Engineer"] });
    const warnings = roleAlignmentWarnings(profile, baseJobs().jobs);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/Machine Learning Engineer/);
  });
});

describe("validateStructuredReport", () => {
  it("detects incorrect weighted scores", async () => {
    const report = await fixtureReport();
    report.recommendations[0]!.weighted_score = 4.99;
    expect(validateStructuredReport(report, ctx).join()).toMatch(/does not match calculated/);
  });

  it("detects unknown job ids and gap ids", async () => {
    const report = await fixtureReport();
    report.recommendations[0]!.supporting_job_ids.push("job-404");
    report.recommendations[1]!.targeted_gap_ids.push("gap-404");
    const issues = validateStructuredReport(report, ctx).join("\n");
    expect(issues).toMatch(/unknown job id "job-404"/);
    expect(issues).toMatch(/unknown gap id "gap-404"/);
  });

  it("detects out-of-range scores and non-positive hours", async () => {
    const report = await fixtureReport();
    report.recommendations[0]!.scores.feasibility = 6;
    expect(validateStructuredReport(report, ctx).join()).toMatch(/schema/);
    const r2 = await fixtureReport();
    r2.recommendations[0]!.estimated_hours = 0;
    expect(validateStructuredReport(r2, ctx).join()).toMatch(/schema|positive/);
  });

  it("detects core hours above the available budget and inconsistent estimates", async () => {
    const report = await fixtureReport();
    const rec = report.recommendations[0]!;
    rec.milestones = [{ ...rec.milestones[0]!, estimated_hours: 50 }];
    rec.estimated_hours = 50;
    rec.plan = { ...rec.plan, core_hours: 50, buffer_hours: 0, buffer_percent: 0, within_target: false };
    expect(validateStructuredReport(report, ctx).join("\n")).toMatch(/core hours 50 exceed the 32h available/);

    const r2 = await fixtureReport();
    r2.recommendations[0]!.estimated_hours = 50;
    expect(validateStructuredReport(r2, ctx).join()).toMatch(/estimated_hours 50 ≠ plan.core_hours 21/);
  });

  it("detects duplicate recommendations", async () => {
    const report = await fixtureReport();
    report.recommendations[2] = { ...report.recommendations[0]!, rank: 3 };
    expect(validateStructuredReport(report, ctx).join()).toMatch(/duplicate recommendations/);
  });

  it("detects unsupported verified-skill claims and hiring probabilities", async () => {
    const report = await fixtureReport();
    report.recommendations[0]!.why_recommended += " It showcases your verified skills.";
    report.recommendations[1]!.summary += " Candidates with this project have an 80% chance of getting hired.";
    const issues = validateStructuredReport(report, ctx).join("\n");
    expect(issues).toMatch(/verified-skill/);
    expect(issues).toMatch(/hiring probability/);
  });
});

describe("file output behaviour", () => {
  it("refuses to write into a non-empty directory unless overwrite is set", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "cps-"));
    writeFileSync(path.join(dir, "report.json"), "{}");
    expect(() => prepareOutputDir(dir, false)).toThrow(OutputExistsError);
    expect(() => prepareOutputDir(dir, true)).not.toThrow();
    expect(() => writeFileSafe(path.join(dir, "report.json"), "{}", false)).toThrow(OutputExistsError);
  });

  it("creates missing directories", () => {
    const dir = path.join(mkdtempSync(path.join(tmpdir(), "cps-")), "nested", "out");
    prepareOutputDir(dir, false);
    expect(existsSync(dir)).toBe(true);
  });
});

describe("CLI (end to end, mock mode)", () => {
  const env = { ...process.env, CPS_NO_DOTENV: "1", ANTHROPIC_API_KEY: "", ANTHROPIC_AUTH_TOKEN: "" };
  const run = (args: string[]) => spawnSync(process.execPath, ["src/cli.ts", ...args], { encoding: "utf8", env });

  it("writes report.json, report.md and run records, and refuses to overwrite", () => {
    const out = path.join(mkdtempSync(path.join(tmpdir(), "cps-")), "run");
    const args = ["recommend", "--profile", "examples/profiles/student-001.json", "--jobs", "examples/jobs/backend-internships.json", "--output", out, "--mock", MOCK_DIR];
    const first = run(args);
    expect(first.status, first.stderr).toBe(0);
    expect(readdirSync(out).sort()).toEqual(["raw-llm-outputs.json", "report.json", "report.md", "run-metadata.json"]);
    expect(JSON.parse(readFileSync(path.join(out, "run-metadata.json"), "utf8")).outcome).toBe("success");
    // Logs must not contain profile contents.
    expect(first.stderr).not.toContain("Task Management API");

    const second = run(args);
    expect(second.status).not.toBe(0);
    expect(second.stderr).toMatch(/--overwrite/);
    expect(run([...args, "--overwrite"]).status).toBe(0);
  });

  it("exits nonzero with a clear message when credentials are missing", () => {
    const out = path.join(mkdtempSync(path.join(tmpdir(), "cps-")), "run");
    const r = run(["recommend", "--profile", "examples/profiles/student-001.json", "--jobs", "examples/jobs/backend-internships.json", "--output", out]);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/ANTHROPIC_API_KEY/);
    expect(existsSync(out)).toBe(false);
  });

  it("exits nonzero on invalid input without echoing its contents", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "cps-"));
    const bad = path.join(dir, "bad.json");
    writeFileSync(bad, JSON.stringify({ ...parsedProfile(), available_hours_per_week: 0, interests: ["SECRET-INTEREST"] }));
    const r = run(["recommend", "--profile", bad, "--jobs", "examples/jobs/backend-internships.json", "--output", path.join(dir, "o"), "--mock", MOCK_DIR]);
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/available_hours_per_week/);
    expect(r.stderr).not.toContain("SECRET-INTEREST");
  });

  it("records failed runs (spend stays auditable)", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "cps-"));
    const mock = path.join(dir, "mock");
    mkdirSync(mock);
    writeFileSync(path.join(mock, "analyze-jobs.json"), readFileSync(`${MOCK_DIR}/analyze-jobs.json`));
    const out = path.join(dir, "o");
    const r = run(["recommend", "--profile", "examples/profiles/student-001.json", "--jobs", "examples/jobs/backend-internships.json", "--output", out, "--mock", mock]);
    expect(r.status).not.toBe(0);
    const meta = JSON.parse(readFileSync(path.join(out, "run-metadata.json"), "utf8"));
    expect(meta.outcome).toBe("failed");
    expect(existsSync(path.join(out, "report.json"))).toBe(false);
  });
});
