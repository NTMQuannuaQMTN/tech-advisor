/**
 * Shared run logic for the CLI and the local web UI: session creation, running a pipeline,
 * and writing outputs + run records. Keeps both entry points behaving identically.
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { BASELINE_PROMPT_VERSION, runBaseline } from "./evaluation/baseline.ts";
import type { JobsFile } from "./schemas/job.ts";
import type { Profile } from "./schemas/profile.ts";
import type { BaselineReport, StructuredReport } from "./schemas/recommendation.ts";
import { SHORTLIST_CONTRACT_VERSION, type Shortlist } from "./schemas/shortlist.ts";
import {
  LlmSession,
  createLiveTransport,
  createMockTransport,
  loadLlmConfig,
  redact,
  type LlmConfig,
  type LlmTransport,
  type Logger,
  type UsageSummary,
} from "./services/llm.ts";
import { PLAN_CONTRACT_VERSION } from "./services/plan.ts";
import { STRUCTURED_PROMPT_VERSIONS, runStructuredPipeline } from "./services/recommend.ts";
import {
  SHORTLIST_PROMPT_VERSIONS,
  planSelectedConcept,
  runShortlist,
  type PlanOutcome,
  type PlanningContext,
  type SelectionRef,
} from "./services/shortlist.ts";
import { InputError } from "./utils/errors.ts";
import { toJson, writeFileSafe } from "./utils/files.ts";
import { renderBaselineMarkdown, renderShortlistMarkdown, renderStructuredMarkdown } from "./utils/markdown.ts";

export interface SessionBundle {
  session: LlmSession;
  mode: "live" | "mock";
  /** Non-secret settings this app requested (not provider defaults). Recorded in run metadata. */
  requested: Record<string, unknown>;
}

/** Things the app does not send; their provider-side values are unknown and are not guessed. */
const PROVIDER_DEFAULTS_NOT_RECORDED = [
  "sampling parameters (temperature / top_p / top_k) are not sent; provider defaults apply",
  "server-side decoding details beyond the call notes in this file",
];

export interface SessionOptions {
  mockDir?: string | undefined;
  /** Per-run overrides (e.g. model chosen in the web UI). */
  overrides?: Partial<LlmConfig>;
  logger?: Logger;
  env?: Record<string, string | undefined>;
}

/** Builds the LLM session. Fails before any output is written if credentials/config are missing. */
export function createSession(options: SessionOptions = {}): SessionBundle {
  const env = options.env ?? process.env;
  const config = { ...loadLlmConfig(env), ...options.overrides };
  let transport: LlmTransport;
  if (options.mockDir) {
    if (!existsSync(options.mockDir)) throw new InputError(`Mock directory not found: ${options.mockDir}`);
    transport = createMockTransport(options.mockDir);
  } else {
    transport = createLiveTransport(config, env);
  }
  const logger = options.logger ?? ((m: string) => process.stderr.write(`${m}\n`));
  const requested: Record<string, unknown> = {
    provider: config.provider,
    model: config.model,
    effort: config.effort ?? "(not sent)",
    max_output_tokens: config.maxOutputTokens,
    timeout_ms: config.timeoutMs,
    max_calls_per_run: config.maxCallsPerRun,
    max_retries: config.maxRetries,
    max_parse_attempts: config.maxParseAttempts,
    pricing_usd_per_mtok: config.pricing,
    max_cost_usd: config.maxCostUsd,
    ...(config.provider === "soclaas" ? { soclaas_structured_output: env.SOCLAAS_STRUCTURED_OUTPUT?.trim() || "auto" } : {}),
    ...(options.mockDir ? { mock_dir: options.mockDir } : {}),
  };
  return { session: new LlmSession(config, transport, { logger }), mode: options.mockDir ? "mock" : "live", requested };
}

/** SHA-256 of the validated input as serialized by this app (not of the raw file bytes). */
export function inputHashes(profile: Profile, jobs: JobsFile): { profile_sha256: string; jobs_sha256: string } {
  const h = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
  return { profile_sha256: h(profile), jobs_sha256: h(jobs) };
}

export function errorMessage(err: unknown): string {
  return redact(err instanceof Error ? err.message : String(err));
}

/** Writes run metadata and raw model outputs. Called on success and on failure (so spend is auditable). */
export function writeRunRecords(
  outDir: string,
  bundle: SessionBundle,
  meta: Record<string, unknown>,
  overwrite: boolean,
): void {
  writeFileSafe(
    path.join(outDir, "run-metadata.json"),
    toJson({
      generated_at: new Date().toISOString(),
      mode: bundle.mode,
      provider: bundle.session.config.provider,
      ...meta,
      requested_settings: bundle.requested,
      provider_defaults_not_recorded: PROVIDER_DEFAULTS_NOT_RECORDED,
      usage: bundle.session.usageSummary(),
      calls: bundle.session.callRecords,
    }),
    overwrite,
  );
  writeFileSafe(path.join(outDir, "raw-llm-outputs.json"), toJson(bundle.session.rawOutputs), overwrite);
}

export interface RunMeta {
  command: string;
  profile_id: string;
  input_files: Record<string, string>;
  /** Filled in by executeRecommend / executeBaseline. */
  versions?: Record<string, unknown>;
  input_sha256?: { profile_sha256: string; jobs_sha256: string };
}

export interface RunResult<R> {
  report: R;
  markdown: string;
  usage: UsageSummary;
  outDir: string;
}

/** Runs the structured pipeline and writes report.{json,md} + run records into a prepared `outDir`. */
export async function executeRecommend(
  bundle: SessionBundle,
  profile: Profile,
  jobs: JobsFile,
  outDir: string,
  meta: RunMeta,
  overwrite: boolean,
): Promise<RunResult<StructuredReport>> {
  meta = {
    ...meta,
    versions: { report_schema_version: "2", plan_contract_version: PLAN_CONTRACT_VERSION, prompts: STRUCTURED_PROMPT_VERSIONS },
    input_sha256: inputHashes(profile, jobs),
  };
  try {
    const report = await runStructuredPipeline(bundle.session, profile, jobs, { mode: bundle.mode });
    const markdown = renderStructuredMarkdown(report);
    writeFileSafe(path.join(outDir, "report.json"), toJson(report), overwrite);
    writeFileSafe(path.join(outDir, "report.md"), markdown, overwrite);
    writeRunRecords(outDir, bundle, { ...meta, outcome: "success" }, overwrite);
    return { report, markdown, usage: bundle.session.usageSummary(), outDir };
  } catch (err) {
    writeRunRecords(outDir, bundle, { ...meta, outcome: "failed", error: errorMessage(err) }, true);
    throw err;
  }
}

export interface ShortlistRunResult {
  shortlist: Shortlist;
  context: PlanningContext;
  markdown: string;
  usage: UsageSummary;
  outDir: string;
}

const shortlistVersions = () => ({
  shortlist_contract_version: SHORTLIST_CONTRACT_VERSION,
  report_schema_version: "2",
  plan_contract_version: PLAN_CONTRACT_VERSION,
  prompts: SHORTLIST_PROMPT_VERSIONS,
});

/**
 * Shortlist phase: job analysis, compact profile analysis and provisional concepts. Writes shortlist.{json,md} and
 * run records into a prepared `outDir`. The returned context stays server-side for a later selection.
 */
export async function executeShortlist(
  bundle: SessionBundle,
  profile: Profile,
  jobs: JobsFile,
  outDir: string,
  meta: RunMeta,
  overwrite: boolean,
): Promise<ShortlistRunResult> {
  meta = { ...meta, versions: shortlistVersions(), input_sha256: inputHashes(profile, jobs) };
  try {
    const { shortlist, context } = await runShortlist(bundle.session, profile, jobs, { mode: bundle.mode });
    const markdown = renderShortlistMarkdown(shortlist);
    writeFileSafe(path.join(outDir, "shortlist.json"), toJson(shortlist), overwrite);
    writeFileSafe(path.join(outDir, "shortlist.md"), markdown, overwrite);
    writeRunRecords(outDir, bundle, { ...meta, phase: "shortlist", outcome: "success" }, overwrite);
    return { shortlist, context, markdown, usage: bundle.session.usageSummary(), outDir };
  } catch (err) {
    writeRunRecords(outDir, bundle, { ...meta, phase: "shortlist", outcome: "failed", error: errorMessage(err) }, true);
    throw err;
  }
}

export interface SelectedPlanRunResult {
  outcome: PlanOutcome;
  markdown: string | null;
  usage: UsageSummary;
  outDir: string;
}

/**
 * Selected-plan phase: one full plan for one concept, using the workflow's existing session (cumulative limits).
 * Writes into a new `outDir` (never over the shortlist). On success: report.{json,md}; on a failed check:
 * plan-result.json with the reasons (no report). Run records always list every call of the workflow so far.
 */
export async function executeSelectedPlan(
  bundle: SessionBundle,
  context: PlanningContext,
  selection: SelectionRef,
  outDir: string,
  meta: RunMeta,
  overwrite: boolean,
): Promise<SelectedPlanRunResult> {
  meta = {
    ...meta,
    versions: shortlistVersions(),
    input_sha256: inputHashes(context.profile, context.jobsFile),
  };
  const selectionMeta = { workflow_id: selection.workflowId, concept_id: selection.conceptId };
  try {
    const outcome = await planSelectedConcept(bundle.session, context, selection, { mode: bundle.mode });
    let markdown: string | null = null;
    if (outcome.ok) {
      markdown = renderStructuredMarkdown(outcome.report);
      writeFileSafe(path.join(outDir, "report.json"), toJson(outcome.report), overwrite);
      writeFileSafe(path.join(outDir, "report.md"), markdown, overwrite);
    } else {
      writeFileSafe(path.join(outDir, "plan-result.json"), toJson(outcome), overwrite);
    }
    writeRunRecords(
      outDir,
      bundle,
      { ...meta, phase: "selected-plan", selection: selectionMeta, outcome: outcome.ok ? "success" : `plan_${outcome.outcome}` },
      overwrite,
    );
    return { outcome, markdown, usage: bundle.session.usageSummary(), outDir };
  } catch (err) {
    writeRunRecords(outDir, bundle, { ...meta, phase: "selected-plan", selection: selectionMeta, outcome: "failed", error: errorMessage(err) }, true);
    throw err;
  }
}

/** Runs the generic baseline and writes report.{json,md} + run records into a prepared `outDir`. */
export async function executeBaseline(
  bundle: SessionBundle,
  profile: Profile,
  jobs: JobsFile,
  outDir: string,
  meta: RunMeta,
  overwrite: boolean,
): Promise<RunResult<BaselineReport>> {
  meta = {
    ...meta,
    versions: { report_schema_version: "1", prompts: { baseline: BASELINE_PROMPT_VERSION } },
    input_sha256: inputHashes(profile, jobs),
  };
  try {
    const report = await runBaseline(bundle.session, profile, jobs, bundle.mode);
    const markdown = renderBaselineMarkdown(report);
    writeFileSafe(path.join(outDir, "report.json"), toJson(report), overwrite);
    writeFileSafe(path.join(outDir, "report.md"), markdown, overwrite);
    writeRunRecords(outDir, bundle, { ...meta, outcome: "success" }, overwrite);
    return { report, markdown, usage: bundle.session.usageSummary(), outDir };
  } catch (err) {
    writeRunRecords(outDir, bundle, { ...meta, outcome: "failed", error: errorMessage(err) }, true);
    throw err;
  }
}

export function describeUsage(u: UsageSummary, mode: "live" | "mock"): string {
  const tokens = u.usage_reported ? `${u.input_tokens} input / ${u.output_tokens} output tokens` : "token usage not reported";
  const cost =
    mode === "mock"
      ? "mock run (no cost)"
      : u.estimated_cost_usd === null
        ? "cost not estimated (pricing not configured)"
        : `~$${u.estimated_cost_usd.toFixed(4)} estimated`;
  return `${u.calls} call(s), ${tokens}, ${cost}`;
}
