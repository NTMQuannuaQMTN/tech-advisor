/**
 * Web API tests for the shortlist → selection flow. Mock fixtures only; provider/model network is forbidden.
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import type http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createWebServer } from "../src/web/server.ts";
import { buildIntakeRequest } from "../src/web/intake.mjs";
import { renderEvidence, resolveEvidence } from "../src/web/report-view.mjs";
import { StructuredReportSchema } from "../src/schemas/recommendation.ts";
import { ShortlistSchema } from "../src/schemas/shortlist.ts";
import { validateStructuredReport } from "../src/services/validate-recommendations.ts";
import { baseJobs, baseProfile } from "./helpers.ts";

const forbiddenFetch = (async () => {
  throw new Error("Provider/model network forbidden in tests");
}) as unknown as typeof fetch;

interface Started {
  server: http.Server;
  base: string;
  output: string;
  clock: { t: number };
}
const started: Started[] = [];

async function start(env: Record<string, string> = {}, extra: Partial<Parameters<typeof createWebServer>[0]> = {}): Promise<Started> {
  const output = mkdtempSync(path.join(tmpdir(), "cps-shortlist-"));
  const clock = { t: Date.parse("2026-12-12T00:00:00Z") };
  const server = createWebServer({
    env: { LLM_PROVIDER: "soclaas", ...env },
    outputRoot: output,
    fetchImpl: forbiddenFetch,
    now: () => clock.t,
    ...extra,
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const s = { server, base: `http://127.0.0.1:${(server.address() as { port: number }).port}`, output, clock };
  started.push(s);
  return s;
}
afterEach(async () => {
  while (started.length) {
    const s = started.pop()!;
    await new Promise<void>((r) => s.server.close(() => r()));
  }
});

const postJson = (base: string, url: string, body: unknown) =>
  fetch(`${base}${url}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

async function shortlist(s: Started, body: Record<string, unknown> = {}) {
  const res = await postJson(s.base, "/api/shortlist", { profile: baseProfile(), jobs: baseJobs(), mock: true, ...body });
  expect(res.status).toBe(200);
  return res.json();
}
const select = (s: Started, workflow_id: string, concept_id: string, extra: Record<string, unknown> = {}) =>
  postJson(s.base, "/api/select", { workflow_id, concept_id, profile: baseProfile(), jobs: baseJobs(), ...extra });

const planDirs = (s: Started) => {
  const root = path.join(s.output, readdirSync(s.output)[0]!);
  return readdirSync(root).filter((d) => d.startsWith("plan-"));
};

describe("POST /api/shortlist", () => {
  it("returns a distinct provisional shortlist response, never a report, and saves it", async () => {
    const s = await start();
    const body = await shortlist(s);
    expect(body.stage).toBe("shortlist");
    expect(body).not.toHaveProperty("report");
    expect(body).not.toHaveProperty("results");
    expect(ShortlistSchema.safeParse(body.shortlist).success).toBe(true);
    expect(body.shortlist.concepts).toHaveLength(6);
    expect(body.workflow).toMatchObject({ mode: "mock" });
    expect(body.workflow.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(body.allowance).toMatchObject({ calls_used: 3, max_calls: 6 });
    expect(body.markdown).toContain("# Provisional project shortlist");
    const dir = path.join(s.output, readdirSync(s.output)[0]!);
    expect(dir).toMatch(/-student-001-shortlist$/);
    expect(readdirSync(dir).sort()).toEqual(["raw-llm-outputs.json", "run-metadata.json", "shortlist.json", "shortlist.md"]);
    const meta = JSON.parse(readFileSync(path.join(dir, "run-metadata.json"), "utf8"));
    expect(meta).toMatchObject({ phase: "shortlist", outcome: "success", mode: "mock" });
    expect(meta.calls.map((c: { stage: string }) => c.stage)).toEqual(["analyze-jobs", "analyze-profile-compact", "generate-concepts"]);
    expect(meta.versions.prompts["analyze-profile-compact"]).toBe("v2-compact");
  });

  it("rejects unknown fields such as client-supplied analysis or spend", async () => {
    const s = await start();
    const res = await postJson(s.base, "/api/shortlist", { profile: baseProfile(), jobs: baseJobs(), mock: true, spent_usd: 0 });
    expect(res.status).toBe(400);
  });

  it("keeps the legacy /api/run full-report contract unchanged", async () => {
    const s = await start();
    const res = await postJson(s.base, "/api/run", { kind: "structured", profile: baseProfile(), jobs: baseJobs(), mock: true });
    const body = await res.json();
    expect(body.results.structured.ok).toBe(true);
    expect(body.results.structured.report.recommendations).toHaveLength(3);
    expect(body.results.structured.report).not.toHaveProperty("selection");
  });
});

describe("POST /api/select", () => {
  it("requires an explicit, valid selection and accepts no client-controlled limits or approvals", async () => {
    const s = await start();
    const { workflow } = await shortlist(s);
    const missing = await postJson(s.base, "/api/select", { workflow_id: workflow.id, profile: baseProfile(), jobs: baseJobs() });
    expect(missing.status).toBe(400);
    expect((await missing.json()).code).toBe("invalid_selection");
    for (const extra of [{ approved: true }, { spent_usd: 0 }, { analysis: {} }, { model: "other" }, { mock: false }]) {
      const res = await select(s, workflow.id, "concept-1", extra);
      expect(res.status, JSON.stringify(extra)).toBe(400);
    }
    expect(planDirs(s)).toEqual([]);
  });

  it("rejects unknown and unplannable concepts without a provider call", async () => {
    const s = await start();
    const { workflow } = await shortlist(s);
    const unknown = await select(s, workflow.id, "concept-404");
    expect(unknown.status).toBe(400);
    expect((await unknown.json()).code).toBe("unknown_concept");
    const blocked = await select(s, workflow.id, "concept-5");
    expect(blocked.status).toBe(422);
    expect((await blocked.json()).code).toBe("concept_not_selectable");
    expect(planDirs(s)).toEqual([]);
  });

  it("rejects stale workflows: unknown, superseded and expired", async () => {
    const s = await start();
    const unknown = await select(s, "00000000-0000-4000-8000-000000000000", "concept-1");
    expect(unknown.status).toBe(404);
    expect((await unknown.json()).code).toBe("workflow_not_found");

    const first = await shortlist(s);
    const second = await shortlist(s);
    const superseded = await select(s, first.workflow.id, "concept-1");
    expect(superseded.status).toBe(409);
    expect((await superseded.json()).code).toBe("workflow_superseded");

    s.clock.t += 2 * 60 * 60 * 1000 + 1;
    const expired = await select(s, second.workflow.id, "concept-1");
    expect(expired.status).toBe(410);
    expect((await expired.json()).code).toBe("workflow_expired");
    for (const d of readdirSync(s.output)) expect(readdirSync(path.join(s.output, d)).some((f) => f.startsWith("plan-"))).toBe(false);
  });

  it("rejects a selection whose inputs changed since the shortlist (no mixing of old analysis and new data)", async () => {
    const s = await start();
    const { workflow } = await shortlist(s);
    const changedProfile = await select(s, workflow.id, "concept-1", { profile: { ...baseProfile(), available_hours_per_week: 9 } });
    expect(changedProfile.status).toBe(409);
    expect((await changedProfile.json()).code).toBe("inputs_changed");
    const jobs = baseJobs();
    jobs.jobs[1]!.description += " Also Kafka.";
    const changedJobs = await select(s, workflow.id, "concept-1", { jobs });
    expect(changedJobs.status).toBe(409);
    expect(planDirs(s)).toEqual([]);
  });

  it("generates one validated plan for the selected concept, linked to its workflow, with cumulative records", async () => {
    const s = await start();
    const { workflow } = await shortlist(s);
    const res = await select(s, workflow.id, "concept-1");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ stage: "plan", ok: true, workflow_id: workflow.id, concept_id: "concept-1", cached: false, mode: "mock" });
    expect(StructuredReportSchema.safeParse(body.report).success).toBe(true);
    expect(validateStructuredReport(body.report, { jobIds: ["job-001", "job-002"], budgetHours: 32 })).toEqual([]);
    expect(body.report.selection).toMatchObject({ workflow_id: workflow.id, concept_id: "concept-1", shortlist_concept_count: 6 });
    expect(body.report.recommendations).toHaveLength(1);
    expect(body.markdown).toContain("Your selected project — validated plan");
    expect(body.allowance).toMatchObject({ calls_used: 4, max_calls: 6 });
    expect(body.jobs.map((j: { id: string }) => j.id)).toEqual(["job-001", "job-002"]);

    const [dir] = planDirs(s);
    const planDir = path.join(s.output, readdirSync(s.output)[0]!, dir!);
    expect(readdirSync(planDir).sort()).toEqual(["raw-llm-outputs.json", "report.json", "report.md", "run-metadata.json"]);
    const meta = JSON.parse(readFileSync(path.join(planDir, "run-metadata.json"), "utf8"));
    expect(meta).toMatchObject({ phase: "selected-plan", outcome: "success", selection: { workflow_id: workflow.id, concept_id: "concept-1" } });
    expect(meta.calls.map((c: { stage: string }) => c.stage)).toEqual(["analyze-jobs", "analyze-profile-compact", "generate-concepts", "generate-plan"]);
    expect(meta.usage.calls).toBe(4);

    // Re-selecting the same concept returns the stored result: no new call, no new allowance.
    const again = await (await select(s, workflow.id, "concept-1")).json();
    expect(again).toMatchObject({ ok: true, cached: true });
    expect(again.allowance.calls_used).toBe(4);

    // Multiple jobs: evidence stays scoped to the cited jobs and is captioned from the workflow's job snapshot.
    const rec = body.report.recommendations[0];
    const resolved = resolveEvidence(body.report, rec);
    expect(resolved.status).not.toBe("unavailable");
    for (const area of resolved.areas) {
      for (const r of area.requirements) for (const e of r.excerpts) expect(rec.supporting_job_ids).toContain(e.jobId);
    }
    const labels = Object.fromEntries(body.jobs.map((j: { id: string; title: string }) => [j.id, j.title]));
    const html = renderEvidence(body.report, rec, { jobLabels: labels });
    expect(html).toContain("Backend Software Engineer Intern");
  });

  it("shows a failed plan honestly (no report) and still counts its call", async () => {
    const s = await start();
    const { workflow } = await shortlist(s);
    const body = await (await select(s, workflow.id, "concept-4")).json();
    expect(body).toMatchObject({ stage: "plan", ok: false, outcome: "rejected", concept_id: "concept-4" });
    expect(body).not.toHaveProperty("report");
    expect(body.reasons.join()).toMatch(/exceeds time budget \(60h core work vs 32h available\)/);
    expect(body.allowance.calls_used).toBe(4);
    const planDir = path.join(s.output, readdirSync(s.output)[0]!, planDirs(s)[0]!);
    expect(existsSync(path.join(planDir, "report.json"))).toBe(false);
    expect(JSON.parse(readFileSync(path.join(planDir, "plan-result.json"), "utf8"))).toMatchObject({ ok: false, outcome: "rejected" });
    expect(JSON.parse(readFileSync(path.join(planDir, "run-metadata.json"), "utf8")).outcome).toBe("plan_rejected");
  });

  it("keeps call limits cumulative across repeated selections and refuses before sending when exhausted", async () => {
    const s = await start({ LLM_MAX_CALLS_PER_RUN: "4" });
    const { workflow, allowance } = await shortlist(s);
    expect(allowance).toMatchObject({ calls_used: 3, max_calls: 4 });
    expect((await (await select(s, workflow.id, "concept-1")).json()).ok).toBe(true);
    const refused = await select(s, workflow.id, "concept-2");
    expect(refused.status).toBe(422);
    const err = await refused.json();
    expect(err.code).toBe("limit_reached");
    expect(err.error).toMatch(/LLM_MAX_CALLS_PER_RUN=4/);
    const failedDir = path.join(s.output, readdirSync(s.output)[0]!, planDirs(s).find((d) => d.includes("concept-2"))!);
    const meta = JSON.parse(readFileSync(path.join(failedDir, "run-metadata.json"), "utf8"));
    expect(meta.outcome).toBe("failed");
    expect(meta.calls).toHaveLength(4); // no record of a fifth request: nothing was sent
    expect(existsSync(path.join(failedDir, "report.json"))).toBe(false);
  });
});

it("runs a single-job résumé intake through shortlist and selection in offline-only mode, even if live is requested", async () => {
  const s = await start({ SOCLAAS_API_KEY: "fake-must-never-be-used", LLM_MAX_RETRIES: "0" }, { offlineOnly: true });
  const original = globalThis.fetch;
  let external = 0;
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    if (!String(input).startsWith(s.base + "/")) {
      external++;
      throw new Error("External network forbidden");
    }
    return original(input, init);
  });
  try {
    const request = buildIntakeRequest({
      reviewed: true,
      role: "Backend Software Engineer Intern",
      education: "CS undergraduate",
      hours: 8,
      weeks: 4,
      interests: "Backend systems",
      constraints: "Free tools only",
      jobDescription: baseJobs().jobs[0]!.description,
      skillEntries: [{ name: "TypeScript", self_assessed_level: "intermediate" }],
      projects: [
        {
          name: "Task Management API",
          description: "REST API with authentication and CRUD functionality. ".repeat(45) + "LATE_RESUME_EVIDENCE_A",
          technologies: ["TypeScript"],
          evidence: ["Implemented JWT authentication"],
          repository_url: null,
        },
      ],
    });
    const res = await postJson(s.base, "/api/shortlist", { profile: request.profile, jobs: request.jobs, mock: false });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.workflow.mode).toBe("mock");
    expect(body.shortlist.jobs).toEqual([{ id: "job-001", title: "Backend Software Engineer Intern", company: "User-provided posting" }]);
    for (const c of body.shortlist.concepts) expect(c.supporting_job_ids.every((j: string) => j === "job-001")).toBe(true);
    const plan = await (await select(s, body.workflow.id, "concept-1", { profile: request.profile, jobs: request.jobs })).json();
    expect(plan.ok, JSON.stringify(plan.reasons)).toBe(true);
    expect(plan.report.profile_id).toBe("resume-profile");
    expect(plan.report.recommendations[0].supporting_job_ids).toEqual(["job-001"]);
    const resolved = resolveEvidence(plan.report, plan.report.recommendations[0]);
    expect(resolved.citedJobCount).toBe(1);
    expect(external).toBe(0);
  } finally {
    spy.mockRestore();
  }
});
