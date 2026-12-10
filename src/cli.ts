#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  preparePacket,
  prepareTreatmentControlPacket,
  renderSummaryMarkdown,
  runLlmJudge,
  scoreRatings,
  type Packet,
} from "./evaluation/compare.ts";
import { AnswerKeySchema, RatingsFileSchema } from "./evaluation/rubric.ts";
import {
  createSession,
  describeUsage,
  errorMessage,
  executeBaseline,
  executeRecommend,
  writeRunRecords,
  type SessionBundle,
} from "./runner.ts";
import { JobsFileSchema, type JobsFile } from "./schemas/job.ts";
import { ProfileSchema, type Profile } from "./schemas/profile.ts";
import { AnyStructuredReportSchema, BaselineReportSchema } from "./schemas/recommendation.ts";
import { redact } from "./services/llm.ts";
import { AppError, InputError } from "./utils/errors.ts";
import { prepareOutputDir, readJsonFile, toJson, writeFileSafe } from "./utils/files.ts";

const USAGE = `Usage:
  node src/cli.ts recommend --profile <file> --jobs <file> --output <dir> [--mock <dir>] [--overwrite]
  node src/cli.ts baseline  --profile <file> --jobs <file> --output <dir> [--mock <dir>] [--overwrite]
  node src/cli.ts evaluate  --structured <report.json> --baseline <report.json> [--profile <file> --jobs <file>] [--output <dir>] [--seed <s>] [--llm-judge] [--mock <dir>] [--overwrite]
  node src/cli.ts evaluate  --treatment <report.json> --control <report.json> [--profile <file> --jobs <file>] [--output <dir>] [--seed <s>] [--llm-judge] [--mock <dir>] [--overwrite]
  node src/cli.ts evaluate  --ratings <file> [--ratings <file> ...] --key <file> [--key <file> ...] [--output <dir>] [--overwrite]

Options:
  --mock <dir>   Replay recorded LLM responses from <dir>/<stage>.json instead of calling the API.
  --overwrite    Allow replacing results in a non-empty output directory.
  --treatment / --control
                 Compare two structured reports (schema v1 or v2), e.g. a new pipeline version (treatment)
                 against the old one (control). Same blind packet, rubric and scoring as --structured/--baseline.
`;

const log = (msg: string) => process.stderr.write(`${msg}\n`);

export function loadDotEnv(): void {
  if (process.env.CPS_NO_DOTENV) return;
  if (existsSync(".env")) process.loadEnvFile(".env");
}

function requireArg(values: Record<string, unknown>, name: string): string {
  const v = values[name];
  if (typeof v !== "string" || v.trim() === "") throw new InputError(`Missing required option --${name}\n\n${USAGE}`);
  return v;
}

function loadInputs(values: Record<string, unknown>): { profile: Profile; jobs: JobsFile; profilePath: string; jobsPath: string } {
  const profilePath = requireArg(values, "profile");
  const jobsPath = requireArg(values, "jobs");
  const profile = readJsonFile(profilePath, ProfileSchema, "profile");
  const jobs = readJsonFile(jobsPath, JobsFileSchema, "jobs");
  // Log only non-sensitive metadata about the inputs.
  log(
    `Loaded profile ${profile.id} (${profile.skills.length} skills, ${profile.existing_projects.length} projects) ` +
      `and ${jobs.jobs.length} job description(s).`,
  );
  return { profile, jobs, profilePath, jobsPath };
}

const RUN_OPTIONS = {
  profile: { type: "string" },
  jobs: { type: "string" },
  output: { type: "string" },
  mock: { type: "string" },
  overwrite: { type: "boolean", default: false },
} as const;

async function cmdRun(kind: "recommend" | "baseline", args: string[]): Promise<void> {
  const { values } = parseArgs({ args, options: RUN_OPTIONS, strict: true });
  const outDir = requireArg(values, "output");
  const inputs = loadInputs(values);
  const bundle = createSession({ mockDir: values.mock, logger: log });
  prepareOutputDir(outDir, values.overwrite);
  const meta = {
    command: kind,
    profile_id: inputs.profile.id,
    input_files: { profile: path.basename(inputs.profilePath), jobs: path.basename(inputs.jobsPath) },
  };
  const execute = kind === "recommend" ? executeRecommend : executeBaseline;
  const result = await execute(bundle, inputs.profile, inputs.jobs, outDir, meta, values.overwrite);
  log(`Wrote ${result.report.recommendations.length} ${kind === "baseline" ? "baseline " : ""}recommendation(s) to ${outDir}/report.{json,md}`);
  log(`LLM usage (${bundle.session.config.provider}, ${bundle.session.config.model}): ${describeUsage(result.usage, bundle.mode)}.`);
}

async function cmdEvaluate(args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    options: {
      structured: { type: "string" },
      baseline: { type: "string" },
      treatment: { type: "string" },
      control: { type: "string" },
      profile: { type: "string" },
      jobs: { type: "string" },
      seed: { type: "string" },
      "llm-judge": { type: "boolean", default: false },
      mock: { type: "string" },
      ratings: { type: "string", multiple: true },
      key: { type: "string", multiple: true },
      output: { type: "string" },
      overwrite: { type: "boolean", default: false },
    },
    strict: true,
  });

  // Mode 2: score completed ratings.
  if (values.ratings && values.ratings.length > 0) {
    if (!values.key || values.key.length === 0) throw new InputError("--ratings requires at least one --key (answer key file).");
    const ratings = values.ratings.map((f) => readJsonFile(f, RatingsFileSchema, `ratings (${path.basename(f)})`));
    const keys = values.key.map((f) => readJsonFile(f, AnswerKeySchema, `answer key (${path.basename(f)})`));
    const summary = scoreRatings(ratings, keys);
    const outDir = values.output ?? "outputs/evaluation-summary";
    prepareOutputDir(outDir, values.overwrite);
    writeFileSafe(path.join(outDir, "summary.json"), toJson({ generated_at: new Date().toISOString(), ...summary }), values.overwrite);
    writeFileSafe(path.join(outDir, "summary.md"), renderSummaryMarkdown(summary), values.overwrite);
    log(`Scored ${ratings.length} rating file(s). Wrote ${outDir}/summary.{json,md}`);
    return;
  }

  // Mode 1: prepare a blind comparison packet (structured vs baseline, or treatment vs control).
  const pairFlags = { sb: Boolean(values.structured || values.baseline), tc: Boolean(values.treatment || values.control) };
  if (pairFlags.sb && pairFlags.tc) {
    throw new InputError("Use either --structured/--baseline or --treatment/--control, not both.");
  }
  const profile = values.profile ? readJsonFile(values.profile, ProfileSchema, "profile") : null;
  const jobs = values.jobs ? readJsonFile(values.jobs, JobsFileSchema, "jobs") : null;
  const seed = values.seed ?? randomUUID();
  let packet: Packet;
  let defaultOutDir: string;
  if (pairFlags.tc) {
    const treatmentPath = requireArg(values, "treatment");
    const controlPath = requireArg(values, "control");
    const treatment = readJsonFile(treatmentPath, AnyStructuredReportSchema, "treatment report");
    const control = readJsonFile(controlPath, AnyStructuredReportSchema, "control report");
    const tc = prepareTreatmentControlPacket({
      treatment,
      control,
      profile,
      jobs,
      seed,
      sources: { treatment: treatmentPath, control: controlPath },
    });
    for (const c of tc.key.caveats) log(`Caveat (recorded in the answer key): ${c}`);
    packet = tc;
    defaultOutDir = `outputs/evaluation-tc-${treatment.profile_id}`;
  } else {
    const structuredPath = requireArg(values, "structured");
    const baselinePath = requireArg(values, "baseline");
    const structured = readJsonFile(structuredPath, AnyStructuredReportSchema, "structured report");
    const baseline = readJsonFile(baselinePath, BaselineReportSchema, "baseline report");
    packet = preparePacket({
      structured,
      baseline,
      profile,
      jobs,
      seed,
      sources: { structured: structuredPath, baseline: baselinePath },
    });
    defaultOutDir = `outputs/evaluation-${structured.profile_id}`;
  }
  if (!profile || !jobs) {
    log("Note: pass --profile and --jobs to embed the inputs in the review packet (reviewers need them).");
  }
  const bundle: SessionBundle | null = values["llm-judge"] ? createSession({ mockDir: values.mock, logger: log }) : null;
  const outDir = values.output ?? defaultOutDir;
  prepareOutputDir(outDir, values.overwrite);
  writeFileSafe(path.join(outDir, "reviewer", "blind-packet.md"), packet.markdown, values.overwrite);
  writeFileSafe(path.join(outDir, "reviewer", "ratings-template.json"), toJson(packet.template), values.overwrite);
  writeFileSafe(path.join(outDir, "coordinator", "answer-key.json"), toJson(packet.key), values.overwrite);
  log(`Prepared blind packet ${packet.packetId} in ${outDir}/reviewer (answer key in ${outDir}/coordinator — keep it from reviewers).`);

  if (bundle) {
    const judgeDir = path.join(outDir, "llm-judge");
    const meta = { command: "evaluate --llm-judge", packet_id: packet.packetId };
    try {
      const judged = await runLlmJudge(bundle.session, packet);
      writeFileSafe(path.join(judgeDir, "ratings.json"), toJson(judged), values.overwrite);
      writeRunRecords(judgeDir, bundle, { ...meta, outcome: "success" }, values.overwrite);
      log(`LLM-judge ratings (secondary signal only) written to ${judgeDir}/ratings.json`);
      log(`LLM usage: ${describeUsage(bundle.session.usageSummary(), bundle.mode)}.`);
    } catch (err) {
      writeRunRecords(judgeDir, bundle, { ...meta, outcome: "failed", error: errorMessage(err) }, true);
      throw err;
    }
  }
}

export async function runCli(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  try {
    loadDotEnv();
    switch (command) {
      case "recommend":
      case "baseline":
        await cmdRun(command, rest);
        return 0;
      case "evaluate":
        await cmdEvaluate(rest);
        return 0;
      case undefined:
      case "help":
      case "--help":
      case "-h":
        process.stdout.write(USAGE);
        return command === undefined ? 1 : 0;
      default:
        throw new InputError(`Unknown command "${command}".\n\n${USAGE}`);
    }
  } catch (err) {
    if (err instanceof AppError) {
      log(`Error: ${redact(err.message)}`);
      return err.exitCode;
    }
    if (err instanceof TypeError && "code" in err && String(err.code).startsWith("ERR_PARSE_ARGS")) {
      log(`Error: ${err.message}\n\n${USAGE}`);
      return 2;
    }
    log(`Unexpected error: ${errorMessage(err)}`);
    return 1;
  }
}

const invokedDirectly = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  process.exitCode = await runCli(process.argv.slice(2));
}
