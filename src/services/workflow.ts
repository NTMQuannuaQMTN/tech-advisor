/**
 * Server-side workflow state for the shortlist → selection flow.
 *
 * Authoritative context lives here, never in the browser: the validated profile/jobs snapshot and its hashes, the
 * processed analysis, the shortlist, and the ONE LlmSession whose call and cost counters cover every phase of the
 * workflow (job analysis, profile analysis, concepts, every selected plan, retries and parse repairs). A selection
 * can therefore never receive a fresh allowance. Clients send only ids (plus their current inputs, which are used
 * solely to detect that the inputs changed).
 *
 * Only the most recent workflow is active. Creating a new shortlist supersedes the previous one; workflows also
 * expire. Unknown, superseded and expired workflows are rejected with distinct reasons.
 */
import { randomUUID } from "node:crypto";
import type { SessionBundle } from "../runner.ts";
import type { Shortlist } from "../schemas/shortlist.ts";
import type { PlanOutcome, PlanningContext } from "./shortlist.ts";

export const DEFAULT_WORKFLOW_TTL_MS = 2 * 60 * 60 * 1000;
const MAX_TOMBSTONES = 50;

export interface StoredPlan {
  outcome: PlanOutcome;
  markdown: string | null;
  outDir: string;
}

export interface LogSink {
  lines: string[];
  label: string;
}

export interface Workflow {
  id: string;
  createdAt: number;
  expiresAt: number;
  inputSha256: { profile_sha256: string; jobs_sha256: string };
  bundle: SessionBundle;
  logSink: LogSink;
  outDir: string;
  shortlist: Shortlist;
  context: PlanningContext;
  /** One stored result per planned concept. Re-selecting a planned concept returns it without a provider call. */
  plans: Map<string, StoredPlan>;
}

export type WorkflowLookup =
  | { ok: true; workflow: Workflow }
  | { ok: false; code: "workflow_not_found" | "workflow_superseded" | "workflow_expired"; message: string };

export class WorkflowStore {
  private active: Workflow | null = null;
  private readonly tombstones = new Map<string, "workflow_superseded" | "workflow_expired">();
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(options: { ttlMs?: number; now?: () => number } = {}) {
    this.ttlMs = options.ttlMs ?? DEFAULT_WORKFLOW_TTL_MS;
    this.now = options.now ?? (() => Date.now());
  }

  create(fields: Omit<Workflow, "id" | "createdAt" | "expiresAt" | "plans">): Workflow {
    if (this.active) this.retire(this.active.id, "workflow_superseded");
    const createdAt = this.now();
    const workflow: Workflow = { ...fields, id: randomUUID(), createdAt, expiresAt: createdAt + this.ttlMs, plans: new Map() };
    this.active = workflow;
    return workflow;
  }

  lookup(id: string): WorkflowLookup {
    if (this.active && this.active.id === id) {
      if (this.now() <= this.active.expiresAt) return { ok: true, workflow: this.active };
      this.retire(id, "workflow_expired");
    }
    const tomb = this.tombstones.get(id);
    if (tomb === "workflow_superseded") {
      return { ok: false, code: tomb, message: "A newer shortlist has replaced this one. Choose a concept from the latest shortlist, or create a new one." };
    }
    if (tomb === "workflow_expired") {
      return { ok: false, code: tomb, message: "This shortlist has expired. Create a new shortlist to continue." };
    }
    return {
      ok: false,
      code: "workflow_not_found",
      message: "This shortlist is no longer available (the server may have restarted). Create a new shortlist to continue.",
    };
  }

  private retire(id: string, reason: "workflow_superseded" | "workflow_expired"): void {
    if (this.active?.id === id) this.active = null;
    this.tombstones.set(id, reason);
    while (this.tombstones.size > MAX_TOMBSTONES) this.tombstones.delete(this.tombstones.keys().next().value!);
  }
}
