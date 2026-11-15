/**
 * Shared run logic for the CLI and the local web UI: session creation, running a pipeline,
 * and writing outputs + run records. Keeps both entry points behaving identically.
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { runBaseline } from "./evaluation/baseline.ts";
import type { JobsFile } from "./schemas/job.ts";
import type { Profile } from "./schemas/profile.ts";
import type { BaselineReport, StructuredReport } from "./schemas/recommendation.ts";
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
import { runStructuredPipeline } from "./services/recommend.ts";
import { InputError } from "./utils/errors.ts";
import { toJson, writeFileSafe } from "./utils/files.ts";
import { renderBaselineMarkdown, renderStructuredMarkdown } from "./utils/markdown.ts";

export interface SessionBundle {
  session: LlmSession;
  mode: "live" | "mock";
}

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
  return { session: new LlmSession(config, transport, { logger }), mode: options.mockDir ? "mock" : "live" };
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

/** Runs the generic baseline and writes report.{json,md} + run records into a prepared `outDir`. */
export async function executeBaseline(
  bundle: SessionBundle,
  profile: Profile,
  jobs: JobsFile,
  outDir: string,
  meta: RunMeta,
  overwrite: boolean,
): Promise<RunResult<BaselineReport>> {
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
