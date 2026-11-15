/**
 * OPTIONAL live test against the real LLM API. Costs money.
 * Runs only with: RUN_LLM_INTEGRATION=1 npm run test:integration
 * Requires ANTHROPIC_API_KEY (or ANTHROPIC_AUTH_TOKEN), pricing and LLM_MAX_COST_USD in the environment / .env.
 */
import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { runBaseline } from "../../src/evaluation/baseline.ts";
import { LlmSession, createAnthropicTransport, loadLlmConfig } from "../../src/services/llm.ts";
import { runStructuredPipeline } from "../../src/services/recommend.ts";
import { validateStructuredReport } from "../../src/services/validate-recommendations.ts";
import { baseJobs, parsedProfile } from "../helpers.ts";

if (existsSync(".env")) process.loadEnvFile(".env");
const enabled = process.env.RUN_LLM_INTEGRATION === "1";

describe.runIf(enabled)("live LLM integration (explicitly enabled)", () => {
  const config = loadLlmConfig(process.env);
  if (config.maxCostUsd === null) {
    throw new Error("Set LLM_INPUT_PRICE_PER_MTOK, LLM_OUTPUT_PRICE_PER_MTOK and LLM_MAX_COST_USD before running live tests.");
  }

  it("runs the structured pipeline end to end", { timeout: 900_000 }, async () => {
    const session = new LlmSession(config, createAnthropicTransport(config));
    const report = await runStructuredPipeline(session, parsedProfile(), baseJobs(), { mode: "live" });
    expect(validateStructuredReport(report, { jobIds: ["job-001", "job-002"], budgetHours: 32 })).toEqual([]);
    expect(report.recommendations.length).toBeGreaterThan(0);
    console.log("structured usage", session.usageSummary());
  });

  it("runs the baseline", { timeout: 600_000 }, async () => {
    const session = new LlmSession(config, createAnthropicTransport(config));
    const report = await runBaseline(session, parsedProfile(), baseJobs(), "live");
    expect(report.recommendations.length).toBeGreaterThan(0);
    console.log("baseline usage", session.usageSummary());
  });
});
