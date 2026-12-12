import { describe, expect, it } from "vitest";
import { LlmSession, createMockTransport, loadLlmConfig } from "../src/services/llm.ts";
import { planSelectedConcept, runShortlist } from "../src/services/shortlist.ts";
import { renderEvidence, renderDeliverables } from "../src/web/report-view.mjs";
import {
  ADVISORY_HEADING,
  PLAN_FAILURE_HEADING,
  STALE_SHORTLIST,
  renderPlanFailure,
  renderShortlist,
} from "../src/web/shortlist-view.mjs";
import { baseJobs, parsedProfile } from "./helpers.ts";

const MOCK_DIR = "examples/mock-llm/plan-v1/student-001";

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") {
    Object.freeze(value);
    for (const v of Object.values(value)) deepFreeze(v);
  }
  return value;
}

async function fixture() {
  const session = new LlmSession(loadLlmConfig({}), createMockTransport(MOCK_DIR), { logger: () => {} });
  const run = await runShortlist(session, parsedProfile(), baseJobs(), { mode: "mock" });
  return { session, ...run };
}

const HOSTILE = `<script>alert("x")</script><img src=x onerror=alert(1)>"'&`;

describe("renderShortlist", () => {
  it("escapes every model- and user-derived string, including the concept id attribute", async () => {
    const { shortlist } = await fixture();
    const hostile = structuredClone(shortlist);
    const c = hostile.concepts[0]!;
    Object.assign(c, {
      concept_id: `x" onclick="alert(1)`,
      title: HOSTILE,
      description: HOSTILE,
      outcome: HOSTILE,
      fit: HOSTILE,
      key_tradeoff: HOSTILE,
      key_uncertainty: HOSTILE,
      technologies: [HOSTILE],
      advisories: [HOSTILE],
      extends_existing_project: { project_name: HOSTILE, additional_scope: HOSTILE },
    });
    hostile.gaps[0]!.capability = HOSTILE;
    hostile.jobs[0]!.title = HOSTILE;
    c.targeted_gap_ids = [hostile.gaps[0]!.id];
    c.supporting_job_ids = [hostile.jobs[0]!.id];
    hostile.ordering_note = HOSTILE;
    const html = renderShortlist(hostile, {});
    // No raw tags and no attribute break-out; escaped text such as "&lt;img … onerror=…&gt;" is inert.
    expect(html).not.toMatch(/<script|<img|" onclick=|<[a-z]+[^>]*\sonerror=/);
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain('data-concept-id="x&quot; onclick=&quot;alert(1)"');
  });

  it("does not mutate the stored shortlist", async () => {
    const { shortlist } = await fixture();
    const before = JSON.stringify(shortlist);
    deepFreeze(shortlist);
    expect(() => renderShortlist(shortlist, { stale: true, plannedConceptIds: ["concept-1"] })).not.toThrow();
    expect(JSON.stringify(shortlist)).toBe(before);
  });

  it("presents provisional ideas without plan figures, rankings or approvals", async () => {
    const { shortlist } = await fixture();
    const html = renderShortlist(shortlist, { mode: "live", allowance: { calls_used: 3, max_calls: 6, estimated_cost_usd: 0.08, max_cost_usd: 0.5 } });
    expect(html).toContain("PROVISIONAL SHORTLIST");
    expect(html).toContain("These are early project ideas, not plans.");
    expect(html).toContain("This is not a ranking");
    expect(html.match(/IDEA \d\d · PROVISIONAL/g)).toHaveLength(6);
    expect(html).not.toMatch(/validated|recommended|ranked #|\bbuffer \d|\d+ ?h\b|milestone M\d|weighted/i);
    // Selectable ideas have an explicit action; the ungrounded one does not.
    expect(html.match(/class="primary plan-concept"/g)).toHaveLength(5);
    expect(html).toContain("This idea can’t be planned: does not address any identified gap.");
    expect(html).toContain(ADVISORY_HEADING);
    expect(html).toContain("AI calls used for this shortlist so far: 3 of 6.");
    expect(html).toContain("the limits are not reset");
    // Labels come from the snapshot's job titles and gap names, not raw ids.
    expect(html).toContain("Backend Software Engineer Intern");
    expect(html).not.toMatch(/>gap-\d|>job-00\d/);
    // Job ids in concept prose are shown as job titles from the snapshot.
    expect(html).not.toMatch(/job-00\d/);
    expect(html).toContain("adds the automated tests and TypeScript that Backend Software Engineer Intern and Software Engineering Intern ask for");
  });

  it("labels sample and offline shortlists and disables selection when inputs changed", async () => {
    const { shortlist } = await fixture();
    expect(renderShortlist(shortlist, { sample: true, mode: "mock" })).toContain("SAMPLE SHORTLIST · SYNTHETIC PROFILE");
    expect(renderShortlist(shortlist, { sample: true, mode: "mock" })).toContain("no AI calls are made");
    expect(renderShortlist(shortlist, { offline: true, mode: "mock" })).toContain("OFFLINE FLOW CHECK · SAVED FIXTURES");
    const stale = renderShortlist(shortlist, { stale: true });
    expect(stale).toContain(STALE_SHORTLIST);
    expect(stale.match(/plan-concept"[^>]*disabled/g)).toHaveLength(5);
    const planned = renderShortlist(shortlist, { plannedConceptIds: ["concept-1"] });
    expect(planned).toContain("View this idea’s result");
  });
});

describe("selected plan and failure rendering", () => {
  it("renders the selected plan's evidence and deliverables without mutating the report", async () => {
    const { session, shortlist, context } = await fixture();
    const outcome = await planSelectedConcept(session, context, { workflowId: "w", shortlist, conceptId: "concept-1" }, { mode: "mock" });
    if (!outcome.ok) throw new Error("expected a plan");
    const before = JSON.stringify(outcome.report);
    deepFreeze(outcome.report);
    const rec = outcome.report.recommendations[0]!;
    const labels = Object.fromEntries(shortlist.jobs.map((j) => [j.id, j.title]));
    expect(renderEvidence(outcome.report, rec, { jobLabels: labels })).toContain("Software Engineering Intern");
    expect(renderDeliverables(rec)).toContain("Suggested completion criteria");
    expect(JSON.stringify(outcome.report)).toBe(before);
  });

  it("shows failure reasons escaped and never shows plan content", () => {
    const html = renderPlanFailure({ ok: false, title: HOSTILE, reasons: [HOSTILE, "exceeds time budget (60h core work vs 32h available)"] });
    expect(html).toContain(PLAN_FAILURE_HEADING);
    expect(html).not.toMatch(/<script|<img/);
    expect(html).toContain("exceeds time budget (60h core work vs 32h available)");
    expect(html).not.toMatch(/First task|Milestones|START HERE/);
    expect(renderPlanFailure({})).toContain("No reason was recorded.");
  });
});
