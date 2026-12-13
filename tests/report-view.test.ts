import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { LlmSession, createMockTransport, loadLlmConfig } from "../src/services/llm.ts";
import { runStructuredPipeline } from "../src/services/recommend.ts";
import { validateStructuredReport } from "../src/services/validate-recommendations.ts";
import { AnyStructuredReportSchema } from "../src/schemas/recommendation.ts";
import {
  CAPABILITY_STATUS_LABELS,
  EVIDENCE_BROKEN_LINKS,
  EVIDENCE_NO_CITED_JOBS,
  EVIDENCE_NO_RESUME_LINK,
  EVIDENCE_NO_RESUME_QUOTE,
  EVIDENCE_OTHER_JOBS,
  EVIDENCE_PARTIAL,
  EVIDENCE_UNAVAILABLE,
  EVIDENCE_UNMATCHED_JOB_QUOTES,
  deliverablesOf,
  escapeHtml,
  renderDeliverables,
  renderEvidence,
  renderGaps,
  renderStrengths,
  renderUncertainties,
  readableText,
  resolveEvidence,
  PROFILE_STRENGTHS_NOTE,
} from "../src/web/report-view.mjs";
import { baseJobs, parsedProfile } from "./helpers.ts";

/* Synthetic report with deliberately separate evidence chains:
 *   rec-A -> gap-1 (Asynchronous processing) -> req-1 (Message queues), req-2 (Load testing)
 *            jobs job-001, job-002 only
 *   rec-B -> gap-2 (Accessible front-end work) -> req-3 (Accessibility), job-003 only
 * req-1 also has an excerpt from job-003, which rec-A does not cite: it must not appear for rec-A. */
function syntheticReport() {
  return {
    schema_version: "2",
    job_analysis: [
      {
        id: "req-1",
        name: "Message queues",
        category: "tool_or_framework",
        requirement_type: "explicit",
        supporting_job_ids: ["job-001", "job-002", "job-003"],
        coverage: "3 of 3",
        evidence: [
          { job_id: "job-001", excerpt: "Experience with message queues such as RabbitMQ" },
          { job_id: "job-002", excerpt: "Kafka or RabbitMQ in production" },
          { job_id: "job-003", excerpt: "UNLINKED-JOB-003 queue excerpt" },
        ],
        normalization_note: null,
      },
      {
        id: "req-2",
        name: "Load testing",
        category: "practical_capability",
        requirement_type: "inferred",
        supporting_job_ids: ["job-001"],
        coverage: "1 of 3",
        evidence: [{ job_id: "job-001", excerpt: "measure throughput under load" }],
        normalization_note: null,
      },
      {
        id: "req-3",
        name: "Accessibility",
        category: "engineering_concept",
        requirement_type: "explicit",
        supporting_job_ids: ["job-003"],
        coverage: "1 of 3",
        evidence: [{ job_id: "job-003", excerpt: "WCAG 2.1 AA compliance" }],
        normalization_note: null,
      },
    ],
    capabilities: [
      {
        name: "Queue-based processing",
        requirement_ids: ["req-1"],
        status: "not_evidenced",
        profile_evidence: [] as { source: string; source_name: string; excerpt: string }[],
        note: "No project mentions queues." as string | null,
      },
      {
        name: "REST APIs",
        requirement_ids: ["req-2"],
        status: "demonstrated_from_user_description",
        profile_evidence: [{ source: "project", source_name: "Todo API", excerpt: "built a REST API with rate limiting" }],
        note: null,
      },
      { name: "Accessibility", requirement_ids: ["req-3"], status: "claimed_only", profile_evidence: [{ source: "skill", source_name: "WCAG", excerpt: "WCAG" }], note: null },
    ],
    gaps: [
      {
        id: "gap-1",
        capability: "Asynchronous processing",
        classification: "not_evidenced",
        confidence: "medium",
        priority: "high",
        requirement_ids: ["req-1", "req-2"],
        relevant_job_ids: ["job-001", "job-002"],
        job_evidence: [],
        existing_profile_evidence: ["Mentions queues as an interest"],
        why_it_matters: "generated",
      },
      {
        id: "gap-2",
        capability: "Accessible front-end work",
        classification: "claimed_only",
        confidence: "low",
        priority: "medium",
        requirement_ids: ["req-3"],
        relevant_job_ids: ["job-003"],
        job_evidence: [],
        existing_profile_evidence: [],
        why_it_matters: "generated",
      },
    ],
    recommendations: [
      {
        candidate_id: "cand-1",
        title: "Queue worker",
        targeted_gap_ids: ["gap-1"],
        supporting_job_ids: ["job-001", "job-002"],
        portfolio_deliverables: [
          { deliverable: "DELIV-A1 worker service", how_to_verify: "VERIFY-A1 run npm test" },
          { deliverable: "DELIV-A2 load report", how_to_verify: "VERIFY-A2 open report.md" },
        ],
      },
      {
        candidate_id: "cand-2",
        title: "Accessible form",
        targeted_gap_ids: ["gap-2"],
        supporting_job_ids: ["job-003"],
        portfolio_deliverables: [{ deliverable: "DELIV-B1 accessible form", how_to_verify: "VERIFY-B1 run axe" }],
      },
    ],
  };
}
const jobLabels = { "job-001": "Backend Intern", "job-002": "Platform Intern", "job-003": "Frontend Intern" };

/* Every tag must come from the renderer's fixed vocabulary, with no attribute other than a fixed class. */
const ALLOWED_TAGS = new Set(["h4", "h5", "h6", "p", "ul", "li", "span", "strong", "details", "summary", "section", "figure", "blockquote", "figcaption"]);
const ALLOWED_CLASSES = new Set(["help", "deliverables", "deliverable-label", "evidence", "evidence-area", "evidence-name", "evidence-note", "evidence-notice"]);
function assertOnlyFixedMarkup(html: string): void {
  for (const m of html.matchAll(/<(\/?)([^\s>/]+)([^>]*)>/g)) {
    expect(ALLOWED_TAGS.has(m[2]!.toLowerCase()), `unexpected tag <${m[2]}>`).toBe(true);
    const attrs = m[3]!.trim();
    if (m[1] === "/" || attrs === "") continue;
    const cls = attrs.match(/^class="([^"]*)"$/);
    expect(cls, `unexpected attributes "${attrs}"`).not.toBeNull();
    expect(ALLOWED_CLASSES.has(cls![1]!), `unexpected class "${cls![1]}"`).toBe(true);
  }
}
const deepFreeze = <T>(o: T): T => {
  if (o && typeof o === "object") {
    for (const v of Object.values(o)) deepFreeze(v);
    Object.freeze(o);
  }
  return o;
};

describe("portfolio deliverables", () => {
  it("shows each deliverable with its own verification under the right project", () => {
    const r = syntheticReport();
    const a = renderDeliverables(r.recommendations[0]);
    const b = renderDeliverables(r.recommendations[1]);
    expect(a).toContain("<h4>What you’ll have to show</h4>");
    expect(a).toMatch(/<li><p><span class="deliverable-label">What you’ll have:<\/span> DELIV-A1 worker service<\/p><p><span class="deliverable-label">How to check it works:<\/span> VERIFY-A1 run npm test<\/p><\/li>/);
    expect(a.indexOf("DELIV-A1")).toBeLessThan(a.indexOf("DELIV-A2"));
    expect(a).toContain("VERIFY-A2 open report.md");
    expect(a).not.toMatch(/DELIV-B1|VERIFY-B1/);
    expect(b).toContain("DELIV-B1 accessible form");
    expect(b).not.toMatch(/DELIV-A|VERIFY-A/);
    expect(a).toContain(
      '<p class="help">Suggested completion criteria for the core project. This app has not verified that these deliverables are complete.</p>',
    );
    expect(a).not.toMatch(/Proposed completion criteria|Nothing here has been built|checked yet/);
  });

  it("omits the section when there are no deliverables and tolerates older shapes", () => {
    expect(renderDeliverables({})).toBe("");
    expect(renderDeliverables({ portfolio_deliverables: [] })).toBe("");
    expect(renderDeliverables(null)).toBe("");
    expect(deliverablesOf({ portfolio_deliverables: ["A plain string deliverable", { deliverable: "No check given" }, { how_to_verify: "orphan check" }, null, 7] })).toEqual([
      { deliverable: "A plain string deliverable", howToVerify: null },
      { deliverable: "No check given", howToVerify: null },
    ]);
    expect(renderDeliverables({ portfolio_deliverables: [{ deliverable: "No check given" }] })).not.toContain("How to check it works");
  });
});

describe("evidence behind a suggestion", () => {
  it("links each recommendation only to its own gaps, requirements, jobs and résumé evidence", () => {
    const r = syntheticReport();
    const a = resolveEvidence(r, r.recommendations[0]);
    expect(a.areas.map((x) => x.label)).toEqual(["Asynchronous processing"]);
    expect(a.areas[0]!.requirements.map((q) => q.name)).toEqual(["Message queues", "Load testing"]);
    expect(a.areas[0]!.requirements[0]!.excerpts).toEqual([
      { jobId: "job-001", text: "Experience with message queues such as RabbitMQ" },
      { jobId: "job-002", text: "Kafka or RabbitMQ in production" },
    ]);
    expect(a.areas[0]!.capabilities.map((c) => c.name)).toEqual(["Queue-based processing", "REST APIs"]);

    const htmlA = renderEvidence(r, r.recommendations[0], { jobLabels });
    const htmlB = renderEvidence(r, r.recommendations[1], { jobLabels });
    expect(htmlA).toContain("“Experience with message queues such as RabbitMQ”");
    expect(htmlA).toContain("Supplied job description: Backend Intern");
    expect(htmlA).toContain("Supplied job description: Platform Intern");
    expect(htmlA).toContain("Your résumé describes this in the project “Todo API”");
    expect(htmlA).not.toMatch(/UNLINKED-JOB-003|WCAG|Frontend Intern|Accessible front-end/);
    expect(htmlB).toContain("“WCAG 2.1 AA compliance”");
    expect(htmlB).toContain("Supplied job description: Frontend Intern");
    expect(htmlB).not.toMatch(/RabbitMQ|Todo API|Load testing|UNLINKED-JOB-003|Asynchronous processing/);
  });

  it("labels broad gap requirements as context, not as things the project satisfies", () => {
    const r = syntheticReport();
    const html = renderEvidence(r, r.recommendations[0], { jobLabels });
    expect(html).toContain("<h6>Relevant job context</h6>");
    expect(html).toContain("the project does not necessarily cover every one");
    expect(html).toContain("Load testing</span> (inferred from the job description)");
    expect(html).toContain("Message queues</span> (stated in the job description)");
    expect(html).not.toMatch(/gap-\d|req-\d/);
  });

  it("keeps evidence statuses accurate and never calls self-reported experience verified", () => {
    const r = syntheticReport();
    const a = renderEvidence(r, r.recommendations[0], { jobLabels });
    const b = renderEvidence(r, r.recommendations[1], { jobLabels });
    expect(a).toContain("REST APIs:</span> Described in your résumé (self-reported, not independently verified)");
    expect(a).toContain("Queue-based processing:</span> Not evidenced in the supplied résumé");
    expect(a).toContain(
      '<p class="evidence-note">Generated assessment of your résumé for this area (not evidence by itself): Not evidenced in the supplied résumé · analysis confidence medium</p>',
    );
    expect(a).not.toContain("<strong>Not evidenced");
    expect(b).toContain("Accessibility:</span> Listed as a skill; no project in your résumé describes using it");
    expect(b).toContain("Listed among your skills");
    for (const html of [a, b]) {
      for (const m of html.matchAll(/verif\w*/gi)) {
        const before = html.slice(Math.max(0, m.index! - 25), m.index!);
        expect(before, `"${m[0]}" must be negated`).toMatch(/not independently $|does not $/);
      }
      expect(html).not.toMatch(/you lack|you don.t have|missing skill/i);
    }
    for (const label of Object.values(CAPABILITY_STATUS_LABELS)) expect(label).not.toMatch(/(?<!not independently )verified/);
  });

  it("presents generated notes as analysis, never as résumé quotations, and omits unscoped gap notes", () => {
    const r = syntheticReport();
    const html = renderEvidence(r, r.recommendations[0], { jobLabels });
    expect(html).toContain("Analysis note (generated, not a quotation): No project mentions queues.");
    // Gap-level notes are not tied to jobs, so they cannot be scoped to this suggestion: not shown.
    expect(html).not.toContain("Mentions queues as an interest");
    for (const q of html.matchAll(/<blockquote>(.*?)<\/blockquote>/g)) {
      expect(q[1]).not.toMatch(/No project mentions queues|Mentions queues as an interest/);
    }
  });

  it("deduplicates repeated requirements, capabilities and excerpts within one recommendation", () => {
    const r = syntheticReport();
    // req-2 repeats req-1's job-001 excerpt (with different spacing/case); a second gap reuses req-1.
    r.job_analysis[1]!.evidence.push({ job_id: "job-001", excerpt: "  experience with MESSAGE queues  such as RabbitMQ" });
    r.capabilities[1]!.profile_evidence.push({ source: "project", source_name: "Todo API", excerpt: "built a REST API with rate limiting" });
    r.gaps.push({ ...r.gaps[0]!, id: "gap-3", capability: "Queues again", requirement_ids: ["req-1"] });
    const rec = { ...r.recommendations[0]!, targeted_gap_ids: ["gap-1", "gap-1", "gap-3"] };
    const ev = resolveEvidence(r, rec);
    expect(ev.areas.map((a) => a.label)).toEqual(["Asynchronous processing", "Queues again"]);
    expect(ev.areas[1]!.requirements).toEqual([]);
    expect(ev.areas[1]!.requirementsShownAbove).toEqual(["Message queues"]);
    expect(ev.areas[1]!.capabilitiesShownAbove).toEqual(["Queue-based processing"]);
    const html = renderEvidence(r, rec, { jobLabels });
    expect(html.match(/Experience with message queues such as RabbitMQ/gi)).toHaveLength(1);
    expect(html.match(/built a REST API with rate limiting/g)).toHaveLength(1);
    expect(html).toContain("Message queues</span> (shown above)");
  });
});

describe("incomplete and older reports", () => {
  it("shows a fallback, not substitute evidence, when references dangle", () => {
    const r = syntheticReport();
    const dangling = { targeted_gap_ids: ["gap-99"], supporting_job_ids: ["job-001"] };
    expect(resolveEvidence(r, dangling)).toEqual({
      status: "unavailable",
      areas: [],
      citedJobCount: 1,
      missingGaps: 1,
      missingRequirements: 0,
      inconsistentRequirements: 0,
      otherJobRequirements: 0,
    });
    const html = renderEvidence(r, dangling, { jobLabels });
    expect(html).toContain(EVIDENCE_UNAVAILABLE);
    expect(html).not.toMatch(/RabbitMQ|WCAG|Todo API/);

    r.gaps[0]!.requirement_ids = ["req-404", "req-2"];
    const partial = resolveEvidence(r, r.recommendations[0]);
    expect(partial.missingRequirements).toBe(1);
    expect(partial.status).toBe("partial");
    expect(partial.areas[0]!.requirements.map((q) => q.name)).toEqual(["Load testing"]);
    expect(renderEvidence(r, r.recommendations[0], { jobLabels })).not.toContain("RabbitMQ");
  });

  it("shows no job or résumé evidence when the recommendation cites no jobs, and labels unknown jobs by id only", () => {
    const r = syntheticReport();
    const noJobs = { ...r.recommendations[0]!, supporting_job_ids: undefined };
    const html = renderEvidence(r, noJobs, { jobLabels });
    expect(html).not.toMatch(/RabbitMQ|throughput|Message queues|Load testing|Todo API|Queue-based|Asynchronous processing/);
    expect(html).toContain(EVIDENCE_UNAVAILABLE);
    expect(html).toContain(EVIDENCE_NO_CITED_JOBS);
    expect(renderEvidence(r, r.recommendations[0])).toContain("Supplied job description (job-001)");
  });

  it("does not crash on missing, empty or malformed fields", () => {
    for (const report of [null, undefined, {}, { gaps: null, job_analysis: "x", capabilities: [null, 3] }]) {
      for (const rec of [null, undefined, {}, { targeted_gap_ids: null }, { targeted_gap_ids: [null, 5, ""] }]) {
        expect(() => renderEvidence(report, rec)).not.toThrow();
        expect(renderEvidence(report, rec)).toContain(EVIDENCE_UNAVAILABLE);
        expect(() => renderDeliverables(rec)).not.toThrow();
      }
    }
    // A gap that resolves but carries nothing usable is not evidence: the fallback must show.
    const sparse = { gaps: [{ id: "gap-1", classification: "not_evidenced", confidence: "high" }], job_analysis: [], capabilities: [] };
    const html = renderEvidence(sparse, { targeted_gap_ids: ["gap-1"], supporting_job_ids: ["job-001"] });
    expect(html).not.toContain("A targeted skill area");
    expect(html).not.toMatch(/Not evidenced|confidence high/);
    expect(html).toContain(EVIDENCE_UNAVAILABLE);
    expect(resolveEvidence(sparse, { targeted_gap_ids: ["gap-1"] }).status).toBe("unavailable");
  });

  for (const file of ["outputs/examples/mock-structured-student-001/report.json", "reviews/2026-12-02-ready-to-start-plans/demos/cli-mock-student-001/report.json"]) {
    it(`renders the saved report ${file.split("/").at(-2)} with only linked evidence`, () => {
      const report = JSON.parse(readFileSync(file, "utf8"));
      expect(AnyStructuredReportSchema.safeParse(report).success).toBe(true);
      const reqs = new Map<string, { supporting_job_ids: string[]; evidence: { job_id: string; excerpt: string }[] }>(report.job_analysis.map((q: { id: string }) => [q.id, q]));
      for (const rec of report.recommendations) {
        expect(deliverablesOf(rec)).toHaveLength(rec.portfolio_deliverables.length);
        const ev = resolveEvidence(report, rec);
        expect(ev.status).toBe("available");
        expect(ev.missingGaps + ev.missingRequirements + ev.inconsistentRequirements).toBe(0);
        const gaps = rec.targeted_gap_ids.map((id: string) => report.gaps.find((g: { id: string }) => g.id === id));
        expect(ev.areas.map((a) => a.label)).toEqual(gaps.map((g: { capability: string }) => g.capability));
        // Allowed quotations: requirements of the targeted gaps, from jobs the recommendation cites
        // and that the requirement and gap both list.
        const allowed = new Set(
          gaps.flatMap((g: { requirement_ids: string[]; relevant_job_ids: string[] }) =>
            g.requirement_ids.flatMap((id) =>
              reqs
                .get(id)!
                .evidence.filter((e) => rec.supporting_job_ids.includes(e.job_id) && reqs.get(id)!.supporting_job_ids.includes(e.job_id) && g.relevant_job_ids.includes(e.job_id))
                .map((e) => e.excerpt),
            ),
          ),
        );
        for (const area of ev.areas) for (const q of area.requirements) for (const e of q.excerpts) expect(allowed.has(e.text)).toBe(true);
        const html = renderEvidence(report, rec) + renderDeliverables(rec);
        assertOnlyFixedMarkup(html);
        expect(html).not.toContain(EVIDENCE_UNAVAILABLE);
      }
    });
  }
});

describe("safe rendering", () => {
  const PAYLOAD = `<img src=x onerror="alert(1)"><script>alert('x')</script>"'&`;
  function hostileReport() {
    const r = syntheticReport();
    r.job_analysis[0]!.name = `REQ${PAYLOAD}`;
    r.job_analysis[0]!.evidence[0]!.excerpt = `EXCERPT${PAYLOAD}`;
    r.capabilities[0]!.name = `CAP${PAYLOAD}`;
    r.capabilities[0]!.note = `NOTE${PAYLOAD}`;
    r.capabilities[1]!.profile_evidence[0]!.excerpt = `RESUME${PAYLOAD}`;
    r.capabilities[1]!.profile_evidence[0]!.source_name = `PROJECT${PAYLOAD}`;
    r.gaps[0]!.capability = `GAP${PAYLOAD}`;
    r.gaps[0]!.existing_profile_evidence = [`GAPNOTE${PAYLOAD}`];
    r.recommendations[0]!.portfolio_deliverables = [{ deliverable: `DELIV${PAYLOAD}`, how_to_verify: `VERIFY${PAYLOAD}` }];
    return r;
  }

  it("escapes every new text category, including job source labels", () => {
    const r = hostileReport();
    const html =
      renderDeliverables(r.recommendations[0]) +
      renderEvidence(r, r.recommendations[0], { jobLabels: { "job-001": `LABEL${PAYLOAD}`, "job-002": "Platform Intern" } });
    assertOnlyFixedMarkup(html);
    expect(html).not.toMatch(/<img|<script/i);
    // "onerror=" survives only as inert escaped text, never inside a tag.
    for (const tag of html.match(/<[^>]*>/g) ?? []) expect(tag).not.toMatch(/onerror|alert|src=/i);
    const escaped = escapeHtml(PAYLOAD);
    for (const tag of ["REQ", "EXCERPT", "CAP", "NOTE", "RESUME", "PROJECT", "GAP", "DELIV", "VERIFY", "LABEL"]) {
      expect(html, tag).toContain(tag + escaped);
    }
    expect(html).not.toContain("GAPNOTE"); // gap-level notes are no longer rendered at all
  });

  it("escapes HTML metacharacters and treats non-strings as text", () => {
    expect(escapeHtml(`<a href="javascript:x">'&'</a>`)).toBe("&lt;a href=&quot;javascript:x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;");
    expect(escapeHtml(null)).toBe("");
    expect(escapeHtml(3)).toBe("3");
  });

  it("does not trust inherited keys for labels (prototype-shaped input)", () => {
    const r = syntheticReport();
    r.capabilities[0]!.status = "constructor";
    r.gaps[0]!.classification = "__proto__";
    const ev = resolveEvidence(r, r.recommendations[0]);
    expect(ev.areas[0]!.classificationLabel).toBeNull();
    expect(ev.areas[0]!.capabilities[0]!.statusLabel).toBe("Evidence status not recorded");
    expect(renderEvidence(r, r.recommendations[0], { jobLabels: Object.create({ "job-001": "INHERITED" }) })).not.toContain("INHERITED");
  });
});

describe("rendering is read-only", () => {
  it("does not mutate the report (deep-frozen input renders without error and is unchanged)", () => {
    const r = syntheticReport();
    const before = JSON.stringify(r);
    deepFreeze(r);
    for (const rec of r.recommendations) {
      renderDeliverables(rec);
      renderEvidence(r, rec, { jobLabels });
      resolveEvidence(r, rec);
    }
    expect(JSON.stringify(r)).toBe(before);
  });

  it("leaves a mock pipeline report, its validation and a re-run of planning/ranking unchanged", async () => {
    const run = () =>
      runStructuredPipeline(
        new LlmSession(loadLlmConfig({}), createMockTransport("examples/mock-llm/plan-v1/student-001"), { logger: () => {}, sleep: async () => {} }),
        parsedProfile(),
        baseJobs(),
        { mode: "mock" },
      );
    const report = await run();
    const ctx = { jobIds: baseJobs().jobs.map((j) => j.id), budgetHours: report.time_budget.total_hours };
    const snapshot = JSON.stringify(report);
    expect(validateStructuredReport(report, ctx)).toEqual([]);
    deepFreeze(report);
    for (const rec of report.recommendations) {
      expect(renderDeliverables(rec)).toContain("How to check it works:");
      expect(renderEvidence(report, rec)).not.toContain(EVIDENCE_UNAVAILABLE);
    }
    expect(JSON.stringify(report)).toBe(snapshot);
    expect(validateStructuredReport(report, ctx)).toEqual([]);
    const again = await run();
    expect(again.recommendations.map((x) => [x.candidate_id, x.weighted_score, x.plan.core_hours, x.first_task.title])).toEqual(
      report.recommendations.map((x) => [x.candidate_id, x.weighted_score, x.plan.core_hours, x.first_task.title]),
    );
    expect(again.rejected_candidates).toEqual(report.rejected_candidates);
  });
});

/* Cross-job fixture with explicit markers. Jobs: A = job-a, B = job-b.
 *   gap-x targets req-shared (A and B), req-a (A only), req-b (B only)
 *   cap-shared -> req-shared; cap-a -> req-a; cap-b -> req-b (only an excluded requirement);
 *   cap-mixed -> req-a + req-b (linked to an eligible and an excluded requirement) */
function crossJobReport() {
  const q = (id: string, name: string, jobs: string[], excerpts: [string, string][]) => ({
    id,
    name,
    category: "tool_or_framework",
    requirement_type: "explicit",
    supporting_job_ids: jobs,
    coverage: "",
    evidence: excerpts.map(([job_id, excerpt]) => ({ job_id, excerpt })),
    normalization_note: null,
  });
  return {
    schema_version: "2",
    job_analysis: [
      q("req-shared", "SHARED-REQ", ["job-a", "job-b"], [
        ["job-a", "A-QUOTE-SHARED"],
        ["job-b", "B-QUOTE-SHARED"],
      ]),
      q("req-a", "A-ONLY-REQ", ["job-a"], [["job-a", "A-QUOTE-ONLY"]]),
      q("req-b", "B-ONLY-REQ", ["job-b"], [["job-b", "B-QUOTE-ONLY"]]),
    ],
    capabilities: [
      { name: "CAP-SHARED", requirement_ids: ["req-shared"], status: "demonstrated_from_user_description", profile_evidence: [{ source: "project", source_name: "Proj S", excerpt: "RESUME-SHARED" }], note: "NOTE-SHARED" as string | null },
      { name: "CAP-A", requirement_ids: ["req-a"], status: "claimed_only", profile_evidence: [{ source: "skill", source_name: "A skill", excerpt: "RESUME-A" }], note: null as string | null },
      { name: "CAP-B", requirement_ids: ["req-b"], status: "demonstrated_from_user_description", profile_evidence: [{ source: "project", source_name: "Proj B", excerpt: "RESUME-B" }], note: "NOTE-B" as string | null },
      { name: "CAP-MIXED", requirement_ids: ["req-a", "req-b"], status: "claimed_only", profile_evidence: [{ source: "skill", source_name: "Mixed", excerpt: "RESUME-MIXED" }], note: null as string | null },
    ],
    gaps: [
      {
        id: "gap-x",
        capability: "AREA-X",
        classification: "not_evidenced",
        confidence: "high",
        priority: "high",
        requirement_ids: ["req-shared", "req-a", "req-b"],
        relevant_job_ids: ["job-a", "job-b"],
        job_evidence: [{ job_id: "job-b", excerpt: "B-QUOTE-ONLY" }],
        existing_profile_evidence: ["GAP-NOTE-UNSCOPED"],
        why_it_matters: "generated",
      },
    ],
    recommendations: [
      { candidate_id: "c-a", title: "Cites A", targeted_gap_ids: ["gap-x"], supporting_job_ids: ["job-a"], portfolio_deliverables: [] },
      { candidate_id: "c-ab", title: "Cites A and B", targeted_gap_ids: ["gap-x"], supporting_job_ids: ["job-a", "job-b"], portfolio_deliverables: [] },
    ],
  };
}
const B_ONLY = /B-ONLY-REQ|B-QUOTE-ONLY|B-QUOTE-SHARED|CAP-B\b|RESUME-B\b|NOTE-B\b/;
const count = (html: string, s: string) => html.split(s).length - 1;

describe("evidence scoping to the recommendation's cited jobs", () => {
  it("drops requirements, capabilities and résumé quotations that come only from uncited jobs (cross-job reproduction)", () => {
    const r = crossJobReport();
    const ev = resolveEvidence(r, r.recommendations[0]);
    expect(ev.status).toBe("available");
    expect(ev.otherJobRequirements).toBe(1);
    expect(ev.areas[0]!.requirements.map((x) => x.name)).toEqual(["SHARED-REQ", "A-ONLY-REQ"]);
    expect(ev.areas[0]!.requirements[0]!.excerpts).toEqual([{ jobId: "job-a", text: "A-QUOTE-SHARED" }]);
    expect(ev.areas[0]!.capabilities.map((c) => c.name)).toEqual(["CAP-SHARED", "CAP-A", "CAP-MIXED"]);
    const html = renderEvidence(r, r.recommendations[0]);
    expect(html).not.toMatch(B_ONLY);
    expect(html).toContain("“A-QUOTE-SHARED”");
    expect(html).toContain("“RESUME-SHARED”");
    expect(html).toContain(EVIDENCE_OTHER_JOBS);
    expect(html).not.toContain(EVIDENCE_PARTIAL);
  });

  it("reproduces the schema-valid pipeline case: a gap spanning an uncited job leaks nothing from it", async () => {
    const report = await runStructuredPipeline(
      new LlmSession(loadLlmConfig({}), createMockTransport("examples/mock-llm/plan-v1/student-001"), { logger: () => {}, sleep: async () => {} }),
      parsedProfile(),
      baseJobs(),
      { mode: "mock" },
    );
    const req = (id: string) => report.job_analysis.find((x) => x.id === id)!;
    const rec = report.recommendations.find((x) => x.targeted_gap_ids.includes("gap-4"))!;
    // gap-4 = req-7 (job-002 only, linked to a capability with a résumé quotation) + req-1 (both jobs).
    expect(report.gaps.find((g) => g.id === "gap-4")!.requirement_ids).toEqual(["req-7", "req-1"]);
    expect(req("req-7").supporting_job_ids).toEqual(["job-002"]);
    rec.supporting_job_ids = ["job-001"];
    req("req-7").name = "MARKER-B-REQ";
    const capB = report.capabilities.find((c) => c.requirement_ids.includes("req-7"))!;
    capB.profile_evidence[0]!.excerpt = "MARKER-B-RESUME";
    for (const e of req("req-1").evidence) e.excerpt = (e.job_id === "job-001" ? "MARKER-A-SHARED " : "MARKER-B-SHARED ") + e.excerpt;
    expect(validateStructuredReport(report, { jobIds: ["job-001", "job-002"], budgetHours: report.time_budget.total_hours })).toEqual([]);
    const html = renderEvidence(report, rec);
    expect(html).not.toMatch(/MARKER-B-REQ|MARKER-B-RESUME|MARKER-B-SHARED/);
    expect(html).toContain("MARKER-A-SHARED");
    expect(html).not.toContain(EVIDENCE_UNAVAILABLE);
  });

  it("keeps a requirement genuinely shared by both cited jobs, with each quotation once", () => {
    const r = crossJobReport();
    r.gaps.push({ ...r.gaps[0]!, id: "gap-y", capability: "AREA-Y", requirement_ids: ["req-shared"] });
    const rec = { ...r.recommendations[1]!, targeted_gap_ids: ["gap-x", "gap-y"] };
    const ev = resolveEvidence(r, rec);
    expect(ev.status).toBe("available");
    expect(ev.otherJobRequirements).toBe(0);
    expect(ev.areas[0]!.requirements[0]!.excerpts.map((e) => e.jobId)).toEqual(["job-a", "job-b"]);
    expect(ev.areas[1]!.requirementsShownAbove).toEqual(["SHARED-REQ"]);
    const html = renderEvidence(r, rec);
    for (const m of ["A-QUOTE-SHARED", "B-QUOTE-SHARED", "B-QUOTE-ONLY", "RESUME-SHARED", "RESUME-B"]) expect(count(html, m), m).toBe(1);
    expect(html).not.toContain(EVIDENCE_OTHER_JOBS);
  });

  it("omits a capability linked only to an excluded requirement, but keeps one also linked to an eligible requirement", () => {
    const r = crossJobReport();
    const caps = resolveEvidence(r, r.recommendations[0]).areas.flatMap((a) => a.capabilities.map((c) => c.name));
    expect(caps).not.toContain("CAP-B");
    expect(caps).toContain("CAP-MIXED");
    r.capabilities = r.capabilities.filter((c) => c.name === "CAP-B");
    const ev = resolveEvidence(r, r.recommendations[0]);
    expect(ev.areas[0]!.capabilities).toEqual([]);
    const html = renderEvidence(r, r.recommendations[0]);
    expect(html).not.toMatch(B_ONLY);
    expect(html).toContain(EVIDENCE_NO_RESUME_LINK);
  });

  it("falls back honestly when supporting-job references are missing, empty, malformed or unknown", () => {
    const r = crossJobReport();
    for (const jobs of [undefined, null, [], [null, "", 7], "job-a"]) {
      const rec = { ...r.recommendations[0]!, supporting_job_ids: jobs };
      const ev = resolveEvidence(r, rec);
      expect(ev).toMatchObject({ status: "unavailable", areas: [], citedJobCount: 0 });
      const html = renderEvidence(r, rec);
      expect(html).toContain(EVIDENCE_UNAVAILABLE);
      expect(html).toContain(EVIDENCE_NO_CITED_JOBS);
      expect(html).not.toMatch(/REQ|QUOTE|RESUME|CAP-|AREA-X|NOTE/);
    }
    const unknown = { ...r.recommendations[0]!, supporting_job_ids: ["job-zzz"] };
    const html = renderEvidence(r, unknown);
    expect(html).toContain(EVIDENCE_UNAVAILABLE);
    expect(html).toContain(EVIDENCE_OTHER_JOBS);
    expect(html).not.toMatch(/REQ|QUOTE|RESUME|CAP-|AREA-X|NOTE/);
  });
});

describe("unavailable and partial evidence states", () => {
  it("shows the unavailable message when a gap resolves but every requirement link is broken", () => {
    const r = crossJobReport();
    r.gaps[0]!.requirement_ids = ["req-404", "req-405"];
    const ev = resolveEvidence(r, r.recommendations[0]);
    expect(ev).toMatchObject({ status: "unavailable", areas: [], missingRequirements: 2 });
    const html = renderEvidence(r, r.recommendations[0]);
    expect(html).toContain(EVIDENCE_UNAVAILABLE);
    expect(html).toContain(EVIDENCE_BROKEN_LINKS);
    // Neither the area nor its classification/confidence is presented as evidence.
    expect(html).not.toMatch(/AREA-X|Not evidenced|confidence high|Quotations are copied|<blockquote>/);
    expect(html).not.toMatch(/req-40\d|gap-x/);
  });

  it("keeps valid evidence and adds a partial notice when other links are broken", () => {
    const r = crossJobReport();
    r.gaps[0]!.requirement_ids = ["req-404", "req-a"];
    const rec = { ...r.recommendations[0]!, targeted_gap_ids: ["gap-x", "gap-missing"] };
    const ev = resolveEvidence(r, rec);
    expect(ev).toMatchObject({ status: "partial", missingGaps: 1, missingRequirements: 1 });
    expect(ev.areas[0]!.requirements.map((x) => x.name)).toEqual(["A-ONLY-REQ"]);
    const html = renderEvidence(r, rec);
    expect(html).toContain(`<p class="evidence-notice"><strong>${EVIDENCE_PARTIAL}</strong> ${EVIDENCE_BROKEN_LINKS}</p>`);
    expect(html).toContain("“A-QUOTE-ONLY”");
    expect(html).toContain("“RESUME-A”");
    expect(html).not.toContain(EVIDENCE_UNAVAILABLE);
    expect(html).not.toMatch(/SHARED|B-ONLY|gap-missing|req-404/);
  });

  it("treats conflicting job references as a missing job quotation, never a broader chain", () => {
    // req-a claims job-a but its only quotation is from job-b: there is no job-a quotation to show.
    const r = crossJobReport();
    r.job_analysis[1]!.evidence = [{ job_id: "job-b", excerpt: "B-QUOTE-CONFLICT" }];
    const ev = resolveEvidence(r, r.recommendations[0]);
    expect(ev).toMatchObject({ status: "partial", inconsistentRequirements: 1 });
    expect(ev.areas[0]!.requirements.map((x) => x.name)).toEqual(["SHARED-REQ"]);
    const html = renderEvidence(r, r.recommendations[0]);
    expect(html).toContain(EVIDENCE_UNMATCHED_JOB_QUOTES);
    expect(html).not.toMatch(/A-ONLY-REQ|B-QUOTE-CONFLICT|CAP-A\b|RESUME-A\b|CAP-MIXED/);

    // The gap does not list job-a: its requirements are inconsistent for job-a, so nothing is shown.
    const g = crossJobReport();
    g.gaps[0]!.relevant_job_ids = ["job-b"];
    const gv = renderEvidence(g, g.recommendations[0]);
    expect(resolveEvidence(g, g.recommendations[0])).toMatchObject({ status: "unavailable", inconsistentRequirements: 2 });
    expect(gv).toContain(EVIDENCE_UNAVAILABLE);
    expect(gv).toContain(EVIDENCE_UNMATCHED_JOB_QUOTES);
    expect(gv).not.toMatch(/QUOTE|RESUME/);
  });

  it("distinguishes missing résumé evidence from missing job quotations without implying verification", () => {
    const r = crossJobReport();
    r.capabilities = [{ ...r.capabilities[0]!, profile_evidence: [], note: null }];
    const html = renderEvidence(r, r.recommendations[0]);
    // A linked capability without a résumé quotation: say so per capability; job quotations stay.
    expect(html).toContain("“A-QUOTE-SHARED”");
    expect(html).toContain("CAP-SHARED:</span> Described in your résumé (self-reported, not independently verified)");
    expect(html).toContain(EVIDENCE_NO_RESUME_QUOTE);
    expect(html).not.toContain(EVIDENCE_NO_RESUME_LINK);
    expect(html).not.toContain(EVIDENCE_UNMATCHED_JOB_QUOTES);

    // No capability linked to the area at all: say so for the area; job quotations stay.
    r.capabilities = [];
    const none = renderEvidence(r, r.recommendations[0]);
    expect(none).toContain(EVIDENCE_NO_RESUME_LINK);
    expect(none).toContain("“A-QUOTE-ONLY”");
    for (const html2 of [html, none]) {
      for (const m of html2.matchAll(/verif\w*/gi)) {
        const before = html2.slice(Math.max(0, m.index! - 25), m.index!);
        expect(before, `"${m[0]}" must be negated`).toMatch(/not independently $|does not $|has not $/);
      }
    }
  });

  it("keeps generated notes labelled and within scope", () => {
    const r = crossJobReport();
    const html = renderEvidence(r, r.recommendations[0]);
    expect(html).toContain('<p class="evidence-note">Analysis note (generated, not a quotation): NOTE-SHARED</p>');
    expect(html).not.toContain("NOTE-B"); // note of an excluded capability
    expect(html).not.toContain("GAP-NOTE-UNSCOPED"); // gap-level notes cannot be scoped
    for (const q of html.matchAll(/<blockquote>(.*?)<\/blockquote>/g)) expect(q[1]).not.toMatch(/NOTE/);
    expect(renderEvidence(r, r.recommendations[1])).not.toContain("GAP-NOTE-UNSCOPED");
  });
});

describe("profile summary (what you bring, skills to develop)", () => {
  const jobLabels = { "job-001": "Quant Developer Intern", "job-002": "Data Engineer Intern" };
  const summaryReport = () => ({
    capabilities: [
      {
        name: "Python programming (req-1)",
        status: "demonstrated_from_user_description",
        requirement_ids: ["req-1"],
        profile_evidence: [
          { source: "skill", source_name: "Python", excerpt: "Python" },
          { source: "project", source_name: "Board Game Bot", excerpt: "x" },
          { source: "project", source_name: "Score Predictor", excerpt: "y" },
          { source: "project", source_name: "Board Game Bot", excerpt: "z" },
        ],
      },
      { name: "Docker", status: "claimed_only", requirement_ids: ["req-5"], profile_evidence: [] },
    ],
    gaps: [
      { id: "gap-1", capability: "C++", classification: "not_evidenced", priority: "high", confidence: "high", relevant_job_ids: ["job-001"], why_it_matters: "job-001 asks for C++ (req-7)." },
      { id: "gap-4", capability: "Backtesting (req-10)", classification: "partially_demonstrated", priority: "high", confidence: "medium", relevant_job_ids: ["job-001", "job-002"], why_it_matters: "Both roles test strategies on history." },
      { id: "gap-12", capability: "Command-line tools", classification: "not_evidenced", priority: "low", confidence: "medium", relevant_job_ids: ["job-002"], why_it_matters: "" },
      { id: "gap-7", capability: "Data validation", classification: "not_evidenced", priority: "medium", confidence: "high", relevant_job_ids: [], why_it_matters: "Inputs must be checked." },
      { id: "gap-14", capability: "Git", classification: "claimed_only", priority: "low", confidence: "low", relevant_job_ids: ["job-002"], why_it_matters: "Teams use version control." },
    ],
    profile_summary: {
      strengths: ["Python programming (req-1) (described in user-provided projects: Board Game Bot; not independently verified)"],
      potential_gaps: ["gap-1: C++ (not evidenced; priority high; confidence high)"],
      uncertainties: ["Depth of SQL use (req-4) is unclear for job-002."],
    },
  });

  it("lists strengths by name with their projects, stating the self-reported caveat once and no internal ids", () => {
    const html = renderStrengths(summaryReport(), { jobLabels });
    expect(html).toContain("Python programming</span>");
    expect(html).toContain("Shown in: Board Game Bot · Score Predictor</span>");
    expect(html.split("not independently verified").length - 1).toBe(1);
    expect(html).toContain(escapeHtml(PROFILE_STRENGTHS_NOTE));
    expect(html).not.toContain("Docker"); // claimed-only skills are not strengths
    expect(html).not.toMatch(/req-\d|gap-\d/);
  });

  it("groups skills to develop by priority with readable status, jobs, confidence and reason", () => {
    const html = renderGaps(summaryReport(), { jobLabels });
    const order = ["High priority", "C++", "Backtesting", "Medium priority", "Data validation", "Low priority", "Command-line tools", "Git"].map((t) =>
      html.indexOf(t),
    );
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(html).toContain("Not in your résumé");
    expect(html).toContain("Partly shown");
    expect(html).toContain("Listed as a skill only");
    expect(html).toContain("Asked for in: Quant Developer Intern · Data Engineer Intern · medium confidence");
    expect(html).toContain("Quant Developer Intern asks for C++.");
    expect(html).not.toMatch(/req-\d|gap-\d|job-00\d/);
    expect(html).not.toMatch(/not_evidenced<|partially_demonstrated</);
    expect(html).toContain("Inputs must be checked.");
    expect(html).toContain("Teams use version control.");
  });

  it("omits the per-row job line when every gap comes from the same single job description", () => {
    const one = summaryReport();
    for (const g of one.gaps) g.relevant_job_ids = ["job-001"];
    const html = renderGaps(one, { jobLabels });
    expect(html).not.toContain("Asked for in");
    expect(html).toContain("high confidence");
  });

  it("falls back to the stored strings, without ids, for reports that lack structured data", () => {
    const { profile_summary } = summaryReport();
    const older = { profile_summary };
    expect(renderStrengths(older)).toContain("Python programming (described in user-provided projects: Board Game Bot; not independently verified)");
    expect(renderGaps(older)).toContain("<li>C++ (not evidenced; priority high; confidence high)</li>");
    expect(renderUncertainties(older, { jobLabels })).toContain("<li>Depth of SQL use is unclear for Data Engineer Intern.</li>");
    expect(renderStrengths({})).toContain("None recorded.");
    expect(renderGaps({ gaps: "nope", profile_summary: null })).toContain("None recorded.");
  });

  it("escapes every report-derived string and does not mutate the report", () => {
    const evil = summaryReport();
    evil.capabilities[0]!.name = "<img src=x onerror=alert(1)>";
    evil.capabilities[0]!.profile_evidence[1]!.source_name = "<script>p</script>";
    evil.gaps[0]!.capability = "<b>C++</b>";
    evil.gaps[0]!.why_it_matters = '" onclick="x';
    (evil.gaps[0] as Record<string, unknown>).classification = "<i>";
    (evil.gaps[0] as Record<string, unknown>).confidence = "<u>high</u>";
    const frozen = structuredClone(evil);
    const deepFreeze = (o: unknown): unknown => {
      if (o && typeof o === "object") {
        Object.freeze(o);
        for (const v of Object.values(o)) deepFreeze(v);
      }
      return o;
    };
    deepFreeze(frozen);
    const html = renderStrengths(frozen, { jobLabels: { "job-001": "<em>Role</em>" } }) + renderGaps(frozen, { jobLabels: { "job-001": "<em>Role</em>" } });
    expect(html).not.toMatch(/<img|<script|<b>|<i>|<u>|<em>|" onclick=/);
    expect(frozen).toEqual(evil);
  });

  it("readableText removes id groups and leading gap ids but keeps other parentheses", () => {
    expect(readableText("gap-3: Probability (req-6, req-8) (notable)")).toBe("Probability (notable)");
    expect(readableText("SQL (req-4)")).toBe("SQL");
  });
});
