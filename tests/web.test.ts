import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import type http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createWebServer } from "../src/web/server.ts";
import { baseJobs, baseProfile } from "./helpers.ts";
import { buildIntakeRequest } from "../src/web/intake.mjs";
import { inputHashes } from "../src/runner.ts";
import { ProfileSchema } from "../src/schemas/profile.ts";
import { JobsFileSchema } from "../src/schemas/job.ts";

let server: http.Server;
let base: string;
let outputRoot: string;

const soclaasModels = {
  data: [
    {
      id: "qwen3.8:27b",
      context_length: 262144,
      reasoning: { supported_efforts: ["xhigh", "medium", "low"] },
      soclaas: {
        display_name: "Qwen 3.8 27B",
        capabilities: ["chat"],
        input_microdollars_per_million_tokens: 412286,
        output_microdollars_per_million_tokens: 2512322,
      },
    },
    { id: "bge-m3", soclaas: { capabilities: ["embeddings"] } },
  ],
};
const fakeFetch = (async () =>
  new Response(JSON.stringify(soclaasModels))) as unknown as typeof fetch;

beforeAll(async () => {
  outputRoot = mkdtempSync(path.join(tmpdir(), "cps-web-"));
  server = createWebServer({
    env: { LLM_PROVIDER: "soclaas", SOCLAAS_API_KEY: "clsk_test" },
    outputRoot,
    fetchImpl: fakeFetch,
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

const post = (body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${base}/api/run`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });

describe("web server", () => {
  it("serves the page and config", async () => {
    const page = await fetch(`${base}/`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("Tech Advisor");
    const config = await (await fetch(`${base}/api/config`)).json();
    expect(config).toMatchObject({
      provider: "soclaas",
      default_model: "qwen3.8:27b",
    });
    expect(JSON.stringify(config)).not.toContain("clsk_test");
  });

  it("serves the original console and self-hosted browser PDF assets without exposing arbitrary files", async () => {
    expect(await (await fetch(`${base}/console`)).text()).toContain(
      "Project Strategist Test Console",
    );
    for (const file of [
      "/app.js",
      "/intake.mjs",
      "/report-view.mjs",
      "/shared/input-limits.mjs",
      "/vendor/pdf.mjs",
      "/vendor/pdf.worker.mjs",
    ]) {
      const response = await fetch(`${base}${file}`);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("text/javascript");
    }
    expect((await fetch(`${base}/.env`)).status).toBe(404);
    expect((await fetch(`${base}/vendor/package.json`)).status).toBe(404);
  });

  it("lists chat models with provider-reported pricing", async () => {
    const { models } = await (await fetch(`${base}/api/models`)).json();
    expect(models.map((m: { id: string }) => m.id)).toEqual(["qwen3.8:27b"]);
    expect(models[0].input_per_mtok).toBeCloseTo(0.412286);
    expect(models[0].efforts).toEqual(["xhigh", "medium", "low"]);
  });

  it("lists example profiles and jobs", async () => {
    const ex = await (await fetch(`${base}/api/examples`)).json();
    expect(ex.profiles.length).toBe(5);
    expect(ex.suggested_jobs["student-001"]).toBe("backend-internships.json");
  });

  it("runs both systems in mock mode and saves outputs", async () => {
    const res = await post({
      kind: "both",
      profile: baseProfile(),
      jobs: baseJobs(),
      mock: true,
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.results.structured.ok).toBe(true);
    expect(body.results.structured.report.recommendations).toHaveLength(3);
    expect(body.results.baseline.ok).toBe(true);
    expect(body.results.structured.markdown).toContain(
      "# Project Recommendations",
    );
    expect(readdirSync(outputRoot)).toHaveLength(2);
  });

  it("rejects invalid profiles with field-level errors", async () => {
    const res = await post({
      kind: "structured",
      profile: { ...baseProfile(), available_hours_per_week: 0 },
      jobs: baseJobs(),
      mock: true,
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/available_hours_per_week/);
  });

  it("rejects models not offered by the provider and unsupported efforts", async () => {
    const r1 = await post({
      kind: "structured",
      profile: baseProfile(),
      jobs: baseJobs(),
      model: "gpt-9",
    });
    expect(r1.status).toBe(400);
    const r2 = await post({
      kind: "structured",
      profile: baseProfile(),
      jobs: baseJobs(),
      model: "qwen3.8:27b",
      effort: "max",
    });
    expect(r2.status).toBe(400);
  });

  it("blocks cross-origin requests, foreign hosts and non-JSON bodies", async () => {
    const cross = await post(
      {
        kind: "structured",
        profile: baseProfile(),
        jobs: baseJobs(),
        mock: true,
      },
      { Origin: "https://evil.example" },
    );
    expect(cross.status).toBe(403);
    const form = await fetch(`${base}/api/run`, {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: "{}",
    });
    expect(form.status).toBe(415);
    const { request } = await import("node:http");
    const status = await new Promise<number>((resolve) => {
      const r = request(
        `${base}/api/config`,
        { headers: { Host: "attacker.example" } },
        (res) => resolve(res.statusCode ?? 0),
      );
      r.end();
    });
    expect(status).toBe(403);
  });
});

it("runs the reviewed long-résumé input to saved output with offline mode enforced server-side, even if the client requests live mode", async () => {
  const output = mkdtempSync(path.join(tmpdir(), "advisor-offline-intake-"));
  const local = createWebServer({
    offlineOnly: true,
    outputRoot: output,
    env: {
      LLM_PROVIDER: "soclaas",
      SOCLAAS_API_KEY: "fake-must-never-be-used",
      LLM_MAX_RETRIES: "0",
    },
    fetchImpl: (async () => {
      throw new Error("Provider/model network forbidden");
    }) as typeof fetch,
  });
  await new Promise<void>((resolve) => local.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(local.address() as { port: number }).port}`;
  const original = globalThis.fetch;
  let externalCalls = 0;
  const spy = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation((input, init) => {
      if (!String(input).startsWith(url + "/")) {
        externalCalls++;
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
      skillEntries: [
        { name: "TypeScript", self_assessed_level: "intermediate" },
        { name: "SvelteKit", self_assessed_level: "beginner" },
      ],
      projects: [
        {
          name: "Task Management API",
          description:
            "REST API with authentication and CRUD functionality. ".repeat(45) +
            "LATE_RESUME_EVIDENCE_A",
          technologies: ["TypeScript"],
          evidence: ["Implemented JWT authentication"],
          repository_url: null,
        },
        {
          name: "Math Tutor",
          description:
            "An educational application with guided feedback. ".repeat(40) +
            "LATE_RESUME_EVIDENCE_B",
          technologies: ["FastAPI"],
          evidence: [],
          repository_url: null,
        },
      ],
    });
    const config = await (await fetch(url + "/api/config")).json();
    expect(config.offline_only).toBe(true);
    expect((await fetch(url + "/api/models")).status).toBe(200);
    const response = await fetch(url + "/api/run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(request),
    });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.results.structured.ok, body.results.structured.error).toBe(
      true,
    );
    expect(body.results.structured.mode).toBe("mock");
    expect(body.results.structured.report.profile_id).toBe("resume-profile");
    expect(body.results.structured.markdown).toContain(
      "Project Recommendations",
    );
    const runDir = path.join(output, readdirSync(output)[0]!);
    const meta = JSON.parse(
      readFileSync(path.join(runDir, "run-metadata.json"), "utf8"),
    );
    expect(meta.mode).toBe("mock");
    expect(meta.input_sha256).toEqual(
      inputHashes(
        ProfileSchema.parse(request.profile),
        JobsFileSchema.parse(request.jobs),
      ),
    );
    expect(externalCalls).toBe(0);
  } finally {
    spy.mockRestore();
    await new Promise<void>((resolve) => local.close(() => resolve()));
  }
});
