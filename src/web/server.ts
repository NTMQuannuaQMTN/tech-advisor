/**
 * Local web UI for manual testing. Serves one HTML page and a small JSON API that runs the same
 * code paths as the CLI (src/runner.ts). Binds to 127.0.0.1 only; the API key never reaches the browser.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
  createSession,
  describeUsage,
  errorMessage,
  executeBaseline,
  executeRecommend,
  executeSelectedPlan,
  executeShortlist,
  inputHashes,
  type RunResult,
} from "../runner.ts";
import { JobsFileSchema } from "../schemas/job.ts";
import { ProfileSchema } from "../schemas/profile.ts";
import { DEFAULT_SOCLAAS_BASE_URL, loadLlmConfig, redact, type LlmConfig } from "../services/llm.ts";
import { SelectionError, selectableConcept } from "../services/shortlist.ts";
import { WorkflowStore, type Workflow } from "../services/workflow.ts";
import { AppError, InputError, LlmLimitError, ProfileAnalysisError } from "../utils/errors.ts";
import { parseWithSchema, prepareOutputDir } from "../utils/files.ts";

export interface ModelInfo {
  id: string;
  name: string;
  context: number | null;
  input_per_mtok: number | null;
  output_per_mtok: number | null;
  efforts: string[];
  description: string;
}

export interface WebServerOptions {
  /** Force saved-fixture replay for every request. No provider network calls. Local QA only. */
  offlineOnly?: boolean;
  env?: Record<string, string | undefined>;
  outputRoot?: string;
  examplesDir?: string;
  mockDir?: string;
  fetchImpl?: typeof fetch;
  /** Shortlist workflow lifetime (default 2 hours). */
  workflowTtlMs?: number;
  /** Injectable clock for workflow expiry (tests). */
  now?: () => number;
}

const MAX_BODY_BYTES = 2_000_000;
const MODEL_CACHE_MS = 10 * 60 * 1000;
const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

/** Suggested job file for each example profile. */
const SUGGESTED_JOBS: Record<string, string> = {
  "student-001": "backend-internships.json",
  "dev-002": "backend-platform.json",
  "ml-003": "ml-engineering.json",
  "fe-004": "full-stack.json",
  "career-005": "junior-software-engineer.json",
};

const RunRequestSchema = z
  .object({
    kind: z.enum(["structured", "baseline", "both"]),
    profile: z.unknown(),
    jobs: z.unknown(),
    model: z.string().trim().min(1).max(100).optional(),
    effort: z.enum([...EFFORTS, ""]).optional(),
    mock: z.boolean().default(false),
  })
  .strict();

const ShortlistRequestSchema = z
  .object({
    profile: z.unknown(),
    jobs: z.unknown(),
    model: z.string().trim().min(1).max(100).optional(),
    effort: z.enum([...EFFORTS, ""]).optional(),
    mock: z.boolean().default(false),
  })
  .strict();

/**
 * A selection names a workflow and a concept. `profile` and `jobs` are the client's CURRENT inputs, used only to
 * detect that they changed since the shortlist; the server never plans from them. No model, effort, mode, spend
 * total, analysis or approval flag is accepted from the client.
 */
const SelectRequestSchema = z
  .object({
    workflow_id: z.string().min(1).max(100),
    concept_id: z.string().min(1).max(100),
    profile: z.unknown(),
    jobs: z.unknown(),
  })
  .strict();

const SoclaasModelsSchema = z.object({
  data: z.array(
    z.object({
      id: z.string(),
      context_length: z.number().optional(),
      reasoning: z.object({ supported_efforts: z.array(z.string()) }).optional(),
      soclaas: z
        .object({
          display_name: z.string().optional(),
          description: z.string().optional(),
          capabilities: z.array(z.string()).optional(),
          input_microdollars_per_million_tokens: z.number().optional(),
          output_microdollars_per_million_tokens: z.number().optional(),
        })
        .optional(),
    }),
  ),
});

class HttpError extends Error {
  readonly status: number;
  readonly code: string | undefined;
  constructor(status: number, message: string, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(JSON.stringify(body));
}

async function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  if (!(req.headers["content-type"] ?? "").startsWith("application/json")) {
    throw new HttpError(415, "Content-Type must be application/json");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, "Request body too large");
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "Request body is not valid JSON");
  }
}

function listJsonFiles(dir: string): { file: string; content: unknown }[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((file) => ({ file, content: JSON.parse(readFileSync(path.join(dir, file), "utf8")) as unknown }));
}

export function createWebServer(options: WebServerOptions = {}): http.Server {
  const env = options.env ?? process.env;
  const offlineOnly = options.offlineOnly ?? env.WEB_OFFLINE_ONLY === "1";
  const outputRoot = options.outputRoot ?? "outputs/web";
  const examplesDir = options.examplesDir ?? "examples";
  const mockDir = options.mockDir ?? path.join(examplesDir, "mock-llm", "plan-v1", "student-001");
  const fetchImpl = options.fetchImpl ?? fetch;
  const html = readFileSync(new URL("./index.html", import.meta.url), "utf8");
  const consoleHtml = readFileSync(new URL("./console.html", import.meta.url), "utf8");
  const pdfRoot = path.dirname(createRequire(import.meta.url).resolve("pdfjs-dist/package.json"));
  const assets: Record<string, { file: URL | string; type: string }> = {
    "/app.css": { file: new URL("./app.css", import.meta.url), type: "text/css" },
    "/app.js": { file: new URL("./app.js", import.meta.url), type: "text/javascript" },
    "/progress.mjs": { file: new URL("./progress.mjs", import.meta.url), type: "text/javascript" },
    "/intake.mjs": { file: new URL("./intake.mjs", import.meta.url), type: "text/javascript" },
    "/report-view.mjs": { file: new URL("./report-view.mjs", import.meta.url), type: "text/javascript" },
    "/shortlist-view.mjs": { file: new URL("./shortlist-view.mjs", import.meta.url), type: "text/javascript" },
    "/shared/input-limits.mjs": { file: new URL("../shared/input-limits.mjs", import.meta.url), type: "text/javascript" },
    "/vendor/pdf.mjs": { file: path.join(pdfRoot, "build/pdf.mjs"), type: "text/javascript" },
    "/vendor/pdf.worker.mjs": { file: path.join(pdfRoot, "build/pdf.worker.mjs"), type: "text/javascript" },
  };

  const workflows = new WorkflowStore({ ttlMs: options.workflowTtlMs, now: options.now });
  let modelCache: { at: number; models: ModelInfo[]; warning: string | null } | null = null;
  let current: { kind: string; startedAt: number; log: string[] } | null = null;
  let lastLog: string[] = [];

  async function listModels(config: LlmConfig): Promise<{ models: ModelInfo[]; warning: string | null }> {
    const configured: ModelInfo = {
      id: config.model,
      name: config.model,
      context: null,
      input_per_mtok: config.pricing?.inputPerMTok ?? null,
      output_per_mtok: config.pricing?.outputPerMTok ?? null,
      efforts: [...EFFORTS],
      description: "Configured model",
    };
    if (offlineOnly || config.provider !== "soclaas") return { models: [configured], warning: null };
    if (modelCache && Date.now() - modelCache.at < MODEL_CACHE_MS) return modelCache;
    try {
      const base = (env.SOCLAAS_BASE_URL?.trim() || DEFAULT_SOCLAAS_BASE_URL).replace(/\/+$/, "");
      const res = await fetchImpl(`${base}/models`, {
        headers: { Authorization: `Bearer ${env.SOCLAAS_API_KEY ?? ""}` },
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const parsed = SoclaasModelsSchema.parse(await res.json());
      const models = parsed.data
        .filter((m) => m.soclaas?.capabilities?.includes("chat"))
        .map((m) => ({
          id: m.id,
          name: m.soclaas?.display_name ?? m.id,
          context: m.context_length ?? null,
          input_per_mtok: m.soclaas?.input_microdollars_per_million_tokens !== undefined ? m.soclaas.input_microdollars_per_million_tokens / 1e6 : null,
          output_per_mtok: m.soclaas?.output_microdollars_per_million_tokens !== undefined ? m.soclaas.output_microdollars_per_million_tokens / 1e6 : null,
          efforts: (m.reasoning?.supported_efforts ?? []).filter((e): e is string => (EFFORTS as readonly string[]).includes(e)),
          description: m.soclaas?.description ?? "",
        }));
      modelCache = { at: Date.now(), models, warning: null };
      return modelCache;
    } catch (err) {
      return { models: [configured], warning: `Could not list SoCLaaS models (${errorMessage(err)}); showing the configured model only.` };
    }
  }

  /** Model/effort/pricing overrides for a live run, validated against the provider's own model list. */
  async function resolveOverrides(
    mock: boolean,
    model: string | undefined,
    effort: (typeof EFFORTS)[number] | "" | undefined,
  ): Promise<Partial<LlmConfig>> {
    const config = loadLlmConfig(env);
    const overrides: Partial<LlmConfig> = {};
    if (!mock) {
      const { models } = await listModels(config);
      const chosen = models.find((m) => m.id === (model ?? config.model));
      if (!chosen) throw new HttpError(400, `Unknown model "${model}". Pick one from the list.`);
      overrides.model = chosen.id;
      // Provider-reported pricing for the chosen model; never guessed.
      if (chosen.input_per_mtok !== null && chosen.output_per_mtok !== null) {
        overrides.pricing = { inputPerMTok: chosen.input_per_mtok, outputPerMTok: chosen.output_per_mtok };
      }
      if (effort !== undefined) {
        if (effort !== "" && config.provider === "soclaas" && !chosen.efforts.includes(effort)) {
          throw new HttpError(400, `Model ${chosen.id} does not support effort "${effort}".`);
        }
        overrides.effort = effort === "" ? null : effort;
      } else if (config.provider === "soclaas" && config.effort && !chosen.efforts.includes(config.effort)) {
        overrides.effort = null; // model has no matching reasoning-effort setting
      }
    }
    return overrides;
  }

  async function handleRun(body: unknown, log: string[]): Promise<unknown> {
    const request = RunRequestSchema.safeParse(body);
    if (!request.success) throw new HttpError(400, "Invalid run request");
    const { kind, model, effort } = request.data;
    const mock = offlineOnly || request.data.mock;
    const profile = parseWithSchema(ProfileSchema, request.data.profile, "profile");
    const jobs = parseWithSchema(JobsFileSchema, request.data.jobs, "jobs");
    const overrides = await resolveOverrides(mock, model, effort);

    const kinds = kind === "both" ? (["structured", "baseline"] as const) : ([kind] as const);
    const logger = (label: string) => (msg: string) => {
      log.push(`${new Date().toISOString().slice(11, 19)} [${label}] ${redact(msg, env)}`);
    };
    // Create sessions first so missing credentials fail before anything is written.
    const bundles = kinds.map((k) => ({
      kind: k,
      bundle: createSession({ mockDir: mock ? mockDir : undefined, overrides, logger: logger(k), env }),
    }));

    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    if (current) current.kind = kind;
    const settled = await Promise.allSettled(
      bundles.map(async ({ kind: k, bundle }) => {
        const outDir = path.join(outputRoot, `${stamp}-${profile.id}-${k}`);
        prepareOutputDir(outDir, false);
        logger(k)(`started (${bundle.mode}, ${bundle.session.config.provider}, ${bundle.session.config.model})`);
        const meta = { command: `web:${k}`, profile_id: profile.id, input_files: { profile: "(web form)", jobs: "(web form)" } };
        const result: RunResult<unknown> =
          k === "structured"
            ? await executeRecommend(bundle, profile, jobs, outDir, meta, false)
            : await executeBaseline(bundle, profile, jobs, outDir, meta, false);
        logger(k)(`done: ${describeUsage(result.usage, bundle.mode)}`);
        return result;
      }),
    );
    const results: Record<string, unknown> = {};
    settled.forEach((s, i) => {
      const k = kinds[i]!;
      if (s.status === "fulfilled") {
        results[k] = { ok: true, report: s.value.report, markdown: s.value.markdown, usage: s.value.usage, outDir: s.value.outDir, mode: bundles[i]!.bundle.mode };
      } else {
        logger(k)(`failed: ${errorMessage(s.reason)}`);
        results[k] = { ok: false, error: errorMessage(s.reason) };
      }
    });
    return { results, log };
  }

  const timeOf = () => new Date().toISOString().slice(11, 19);

  async function handleShortlist(body: unknown, log: string[]): Promise<unknown> {
    const request = ShortlistRequestSchema.safeParse(body);
    if (!request.success) throw new HttpError(400, "Invalid shortlist request");
    const mock = offlineOnly || request.data.mock;
    const profile = parseWithSchema(ProfileSchema, request.data.profile, "profile");
    const jobs = parseWithSchema(JobsFileSchema, request.data.jobs, "jobs");
    const overrides = await resolveOverrides(mock, request.data.model, request.data.effort);
    // One session for the whole workflow: its call/cost counters are the workflow's cumulative allowance.
    const logSink = { lines: log, label: "shortlist" };
    const bundle = createSession({
      mockDir: mock ? mockDir : undefined,
      overrides,
      logger: (msg) => logSink.lines.push(`${timeOf()} [${logSink.label}] ${redact(msg, env)}`),
      env,
    });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const outDir = path.join(outputRoot, `${stamp}-${profile.id}-shortlist`);
    prepareOutputDir(outDir, false);
    if (current) current.kind = "shortlist";
    logSink.lines.push(`${timeOf()} [shortlist] started (${bundle.mode}, ${bundle.session.config.provider}, ${bundle.session.config.model})`);
    const meta = { command: "web:shortlist", profile_id: profile.id, input_files: { profile: "(web form)", jobs: "(web form)" } };
    try {
      const result = await executeShortlist(bundle, profile, jobs, outDir, meta, false);
      const workflow = workflows.create({
        inputSha256: inputHashes(profile, jobs),
        bundle,
        logSink,
        outDir,
        shortlist: result.shortlist,
        context: result.context,
      });
      logSink.lines.push(`${timeOf()} [shortlist] done: ${describeUsage(result.usage, bundle.mode)}`);
      return {
        stage: "shortlist",
        ok: true,
        workflow: {
          id: workflow.id,
          expires_at: new Date(workflow.expiresAt).toISOString(),
          mode: bundle.mode,
          input_sha256: workflow.inputSha256,
        },
        shortlist: result.shortlist,
        markdown: result.markdown,
        usage: result.usage,
        allowance: bundle.session.allowance(),
        outDir,
        log,
      };
    } catch (err) {
      logSink.lines.push(`${timeOf()} [shortlist] failed: ${errorMessage(err)}`);
      // Unusable analysis: nothing was built on it. A distinct, recoverable error the page can show as is.
      if (err instanceof ProfileAnalysisError) throw new HttpError(502, redact(err.message, env), "analysis_invalid");
      throw err;
    }
  }

  function planResponse(workflow: Workflow, conceptId: string, cached: boolean, log: string[]) {
    const stored = workflow.plans.get(conceptId)!;
    const base = {
      stage: "plan" as const,
      workflow_id: workflow.id,
      concept_id: conceptId,
      cached,
      usage: workflow.bundle.session.usageSummary(),
      allowance: workflow.bundle.session.allowance(),
      jobs: workflow.shortlist.jobs,
      outDir: stored.outDir,
      log,
    };
    const o = stored.outcome;
    return o.ok
      ? { ...base, ok: true, mode: workflow.bundle.mode, report: o.report, markdown: stored.markdown }
      : { ...base, ok: false, outcome: o.outcome, title: o.title, reasons: o.reasons, warnings: o.warnings };
  }

  async function handleSelect(body: unknown, log: string[]): Promise<unknown> {
    const request = SelectRequestSchema.safeParse(body);
    if (!request.success) throw new HttpError(400, "Invalid selection request: a workflow id and a concept id are required.", "invalid_selection");
    const found = workflows.lookup(request.data.workflow_id);
    if (!found.ok) throw new HttpError(found.code === "workflow_not_found" ? 404 : found.code === "workflow_expired" ? 410 : 409, found.message, found.code);
    const workflow = found.workflow;
    // Inputs changed since the shortlist? Then the old analysis must not be mixed with new data.
    const profile = parseWithSchema(ProfileSchema, request.data.profile, "profile");
    const jobs = parseWithSchema(JobsFileSchema, request.data.jobs, "jobs");
    const hashes = inputHashes(profile, jobs);
    if (hashes.profile_sha256 !== workflow.inputSha256.profile_sha256 || hashes.jobs_sha256 !== workflow.inputSha256.jobs_sha256) {
      throw new HttpError(409, "Your inputs changed after this shortlist was created. Create a new shortlist to plan with the new inputs.", "inputs_changed");
    }
    const conceptId = request.data.concept_id;
    try {
      selectableConcept(workflow.shortlist, conceptId);
    } catch (err) {
      if (err instanceof SelectionError) {
        const known = workflow.shortlist.concepts.some((c) => c.concept_id === conceptId);
        throw new HttpError(known ? 422 : 400, err.message, known ? "concept_not_selectable" : "unknown_concept");
      }
      throw err;
    }
    if (workflow.plans.has(conceptId)) return planResponse(workflow, conceptId, true, log);

    if (current) current.kind = "plan";
    workflow.logSink.lines = log;
    workflow.logSink.label = "plan";
    const safe = conceptId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 40);
    const outDir = path.join(workflow.outDir, `plan-${workflow.plans.size + 1}-${safe}`);
    prepareOutputDir(outDir, false);
    log.push(`${timeOf()} [plan] started for ${safe} (${workflow.bundle.mode}; workflow allowance: ${workflow.bundle.session.allowance().calls_used} of ${workflow.bundle.session.allowance().max_calls} calls used)`);
    const meta = { command: "web:select", profile_id: workflow.context.profile.id, input_files: { profile: "(workflow snapshot)", jobs: "(workflow snapshot)" } };
    try {
      const result = await executeSelectedPlan(
        workflow.bundle,
        workflow.context,
        { workflowId: workflow.id, shortlist: workflow.shortlist, conceptId },
        outDir,
        meta,
        false,
      );
      workflow.plans.set(conceptId, { outcome: result.outcome, markdown: result.markdown, outDir });
      log.push(`${timeOf()} [plan] done (${result.outcome.ok ? "plan passed the checks" : "plan did not pass the checks"}): ${describeUsage(result.usage, workflow.bundle.mode)}`);
      return planResponse(workflow, conceptId, false, log);
    } catch (err) {
      log.push(`${timeOf()} [plan] failed: ${errorMessage(err)}`);
      if (err instanceof LlmLimitError) throw new HttpError(422, redact(err.message, env), "limit_reached");
      throw err;
    }
  }

  /** Claims the single run slot synchronously (before any await), runs the handler, then frees the slot. */
  async function exclusive(res: http.ServerResponse, req: http.IncomingMessage, kind: string, handler: (body: unknown, log: string[]) => Promise<unknown>) {
    if (current) throw new HttpError(409, "A run is already in progress. Wait for it to finish.");
    const log: string[] = [];
    current = { kind, startedAt: Date.now(), log };
    try {
      const body = await readJsonBody(req);
      sendJson(res, 200, await handler(body, log));
    } finally {
      lastLog = log;
      current = null;
    }
  }

  const server = http.createServer(async (req, res) => {
    try {
      const port = (server.address() as { port: number } | null)?.port;
      const allowedHosts = [`127.0.0.1:${port}`, `localhost:${port}`];
      // Block DNS-rebinding and cross-site requests: this server can spend API credit.
      if (!allowedHosts.includes(req.headers.host ?? "")) throw new HttpError(403, "Forbidden host");
      const origin = req.headers.origin;
      if (origin !== undefined && !allowedHosts.map((h) => `http://${h}`).includes(origin)) {
        throw new HttpError(403, "Forbidden origin");
      }
      const url = new URL(req.url ?? "/", `http://${req.headers.host}`);

      const asset = assets[url.pathname];
      if (req.method === "GET" && asset) {
        res.writeHead(200, { "Content-Type": `${asset.type}; charset=utf-8`, "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store" });
        res.end(readFileSync(asset.file));
        return;
      }
      if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/console")) {
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy":
            "default-src 'self'; script-src 'self' 'unsafe-inline' https://cdnjs.cloudflare.com; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; worker-src 'self'; object-src 'none'; frame-ancestors 'none'",
        });
        res.end(url.pathname === "/console" ? consoleHtml : html);
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/config") {
        const config = loadLlmConfig(env);
        sendJson(res, 200, {
          provider: config.provider,
          default_model: config.model,
          default_effort: config.effort,
          max_cost_usd: config.maxCostUsd,
          max_calls_per_run: config.maxCallsPerRun,
          mock_available: existsSync(mockDir),
          offline_only: offlineOnly,
          live_available: config.provider === "soclaas" ? Boolean(env.SOCLAAS_API_KEY?.trim()) : Boolean(env.ANTHROPIC_API_KEY?.trim() || env.ANTHROPIC_AUTH_TOKEN?.trim()),
        });
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/models") {
        sendJson(res, 200, await listModels(loadLlmConfig(env)));
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/examples") {
        sendJson(res, 200, {
          profiles: listJsonFiles(path.join(examplesDir, "profiles")),
          jobs: listJsonFiles(path.join(examplesDir, "jobs")),
          suggested_jobs: SUGGESTED_JOBS,
        });
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/status") {
        sendJson(res, 200, current
          ? { busy: true, kind: current.kind, elapsed_s: Math.round((Date.now() - current.startedAt) / 1000), log: current.log }
          : { busy: false, log: lastLog });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/shortlist") {
        await exclusive(res, req, "starting", handleShortlist);
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/select") {
        await exclusive(res, req, "starting", handleSelect);
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/run") {
        if (current) throw new HttpError(409, "A run is already in progress. Wait for it to finish.");
        // Claim the run slot synchronously, before any await, so concurrent requests cannot both start.
        const log: string[] = [];
        current = { kind: "starting", startedAt: Date.now(), log };
        try {
          const body = await readJsonBody(req);
          sendJson(res, 200, await handleRun(body, log));
        } finally {
          lastLog = log;
          current = null;
        }
        return;
      }
      throw new HttpError(404, "Not found");
    } catch (err) {
      if (err instanceof HttpError) {
        sendJson(res, err.status, err.code ? { error: err.message, code: err.code } : { error: err.message });
      } else if (err instanceof AppError) {
        sendJson(res, err instanceof InputError ? 400 : 500, { error: redact(err.message, env) });
      } else {
        sendJson(res, 500, { error: `Unexpected error: ${errorMessage(err)}` });
      }
    }
  });
  // LLM runs can take several minutes.
  server.requestTimeout = 20 * 60 * 1000;
  server.headersTimeout = 60 * 1000;
  return server;
}

const invokedDirectly = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  if (!process.env.CPS_NO_DOTENV && existsSync(".env")) process.loadEnvFile(".env");
  const port = Number(process.env.WEB_PORT ?? 3000);
  const server = createWebServer();
  server.listen(port, "127.0.0.1", () => {
    const config = loadLlmConfig(process.env);
    process.stderr.write(
      `Project Strategist test UI: http://localhost:${port}\n` +
        `Provider: ${config.provider} · default model: ${config.model} · listening on 127.0.0.1 only. Ctrl+C to stop.\n`,
    );
  });
}
