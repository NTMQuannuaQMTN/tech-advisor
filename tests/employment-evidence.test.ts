// Employment evidence: job boundaries in résumé intake, future-only passages, and unique citation identity.
// Synthetic fixtures only: every employer, role and sentence below is invented. No network, no credentials.
import { mkdtempSync } from "node:fs";
import type http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { JobAnalysisLlmSchema, CapabilityReportSchema, StructuredReportSchema } from "../src/schemas/recommendation.ts";
import { ProfileSchema, type Profile, type WorkExperience } from "../src/schemas/profile.ts";
import { ProfileAnalysisCompactLlmSchema, type ProfileAnalysisCompactLlm } from "../src/schemas/shortlist.ts";
import { postProcessJobAnalysis } from "../src/services/analyze-jobs.ts";
import { adaptCompactProfileAnalysis, formatProfileQuote } from "../src/services/analyze-profile-compact.ts";
import { classifyWorkExcerpt, resolveWorkCitation, workEntryFingerprint } from "../src/services/analyze-profile.ts";
import { LlmSession, createMockTransport, loadLlmConfig } from "../src/services/llm.ts";
import { runStructuredPipeline } from "../src/services/recommend.ts";
import { validateStructuredReport } from "../src/services/validate-recommendations.ts";
import { buildIntakeRequest, draftResume } from "../src/web/intake.mjs";
import { renderEvidence, renderStrengths, resolveEvidence } from "../src/web/report-view.mjs";
import { createWebServer } from "../src/web/server.ts";
import { baseJobs, baseProfile, mockResponse, parsedProfile } from "./helpers.ts";

const requirements = () =>
  postProcessJobAnalysis(JobAnalysisLlmSchema.parse(mockResponse("analyze-jobs")), baseJobs().jobs).requirements;

type Quote = ProfileAnalysisCompactLlm["quotes"][number];
/** The recorded compact fixture plus employment quotes and one capability per quote (or as given). */
function compactWith(quotes: Quote[], caps: { name: string; quote_ids: string[]; status?: string }[]): ProfileAnalysisCompactLlm {
  const base = structuredClone(mockResponse("analyze-profile-compact")) as ProfileAnalysisCompactLlm;
  base.quotes.push(...quotes);
  for (const c of caps)
    base.capabilities.push({
      name: c.name,
      requirement_ids: [],
      status: (c.status ?? "demonstrated_from_user_description") as ProfileAnalysisCompactLlm["capabilities"][number]["status"],
      quote_ids: c.quote_ids,
      note: null,
    });
  return ProfileAnalysisCompactLlmSchema.parse(base);
}
const withWork = (work: WorkExperience[]): Profile => parsedProfile({ work_experience: work });
const emp = (id: string, ref: string, text: string): Quote => ({ id, source: "employment", source_name: ref, text });

/**
 * Every non-empty line of the experience text must be kept in exactly one entry: verbatim in its description, or (for
 * a heading line) with every column of it in that entry's employer / role / dates fields. Nothing silently dropped.
 */
function expectEveryLineKept(experienceText: string, entries: WorkExperience[]) {
  const columns = (line: string) => line.split(/\s{2,}|\t|\s+\|\s+/).map((s) => s.trim()).filter(Boolean);
  for (const line of experienceText.split("\n").map((s) => s.trim()).filter(Boolean)) {
    const holders = entries.filter(
      (e) =>
        e.description.split("\n").some((l) => l.trim() === line) ||
        columns(line).every((c) => [e.employer, e.role, e.period].includes(c)),
    );
    expect({ line, holders: holders.length }).toEqual({ line, holders: 1 });
  }
}
/** A minimal report/recommendation pair whose single gap targets req-1, so the evidence view shows the capabilities. */
function evidenceView(capabilities: unknown[]) {
  const reqs = requirements();
  const req = reqs.find((r) => r.id === "req-1")!;
  const jobs = req.supporting_job_ids.filter((j) => req.evidence.some((e) => e.job_id === j));
  const caps = (capabilities as { requirement_ids: string[] }[]).map((c) => ({ ...c, requirement_ids: ["req-1"] }));
  return {
    report: { gaps: [{ id: "gap-x", capability: "Area", requirement_ids: ["req-1"], relevant_job_ids: jobs, classification: "partially_demonstrated" }], job_analysis: reqs, capabilities: caps },
    rec: { targeted_gap_ids: ["gap-x"], supporting_job_ids: jobs },
  };
}
const experienceOf = (body: string) => `Sam Sample\nExperience\n${body}\nProjects\nTrail Mapper | TypeScript\n- Built a trail map.\n`;

/* ------------------------------------------------------------------------------------------------------------------ */
describe("1. job boundaries do not depend on bullet punctuation", () => {
  const REVIEW_FIXTURE = `Example Labs  Jan 2024 – Jun 2024
Developer  Remote
• Built a Java dashboard
Other Labs  Jan 2026 – Jun 2026
Engineer  Remote
• Implemented a Redis cache`;

  it("splits two dated jobs whose bullets have no full stops, each with its own contribution", () => {
    const d = draftResume(experienceOf(REVIEW_FIXTURE));
    expect(d.experience.map((e: WorkExperience) => [e.employer, e.role, e.period])).toEqual([
      ["Example Labs", "Developer", "Jan 2024 – Jun 2024"],
      ["Other Labs", "Engineer", "Jan 2026 – Jun 2026"],
    ]);
    expect(d.experience[0]!.description).toContain("• Built a Java dashboard");
    expect(d.experience[0]!.description).not.toMatch(/Redis|Other Labs|Jan 2026/);
    expect(d.experience[1]!.description).toContain("• Implemented a Redis cache");
    expect(d.experience[1]!.description).not.toMatch(/Java dashboard/);
    expectEveryLineKept(REVIEW_FIXTURE, d.experience);
    // Header text that is not an employer, role or date ("Remote") is kept as written, not discarded.
    expect(d.experience[0]!.description).toContain("Developer  Remote");
    expect(d.warnings.join("\n")).not.toMatch(/may begin a separate job/);
  });

  it("still splits jobs whose bullets are punctuated", () => {
    const text = REVIEW_FIXTURE.replace("dashboard", "dashboard.").replace("cache", "cache.");
    const d = draftResume(experienceOf(text));
    expect(d.experience.map((e: WorkExperience) => e.employer)).toEqual(["Example Labs", "Other Labs"]);
    expectEveryLineKept(text, d.experience);
  });

  it("keeps wrapped bullet continuations with their bullet, including capitalised and dated-looking ones", () => {
    const text = `Example Labs  Jan 2024 – Jun 2024
Developer  Remote
• Built a Java dashboard used by the operations team for
incident triage across three regions
• Integrated the Billing API with retries and
Error budgets agreed with the SRE group
• Ran the migration that finished in
Mar 2024 – Apr 2024
Other Labs  Jan 2026 – Jun 2026
Engineer  Remote
• Implemented a Redis cache`;
    const d = draftResume(experienceOf(text));
    expect(d.experience).toHaveLength(2);
    const first = d.experience[0]!.description as string;
    expect(first).toContain("• Built a Java dashboard used by the operations team for\nincident triage across three regions");
    expect(first).toContain("• Integrated the Billing API with retries and\nError budgets agreed with the SRE group");
    expect(first).toContain("• Ran the migration that finished in\nMar 2024 – Apr 2024");
    expectEveryLineKept(text, d.experience);
    expect(d.warnings.join("\n")).not.toMatch(/may begin a separate job/);
  });

  it("does not turn description lines containing dates or short headings into invented jobs", () => {
    const text = `Example Labs  Jan 2024 – Jun 2024
Developer  Remote
• Shipped the v2 release in Mar 2024 – two weeks early
Release calendar 2023 – 2024
Tech stack
• Java, Spring Boot
Key results:
• Cut build time in half`;
    const d = draftResume(experienceOf(text));
    expect(d.experience).toHaveLength(1);
    expect(d.experience[0]!.employer).toBe("Example Labs");
    expectEveryLineKept(text, d.experience);
    expect(d.warnings.join("\n")).not.toMatch(/may begin a separate job/);
  });

  it("does not split after a sentence-final bullet when the next line is an ordinary short line", () => {
    const text = `Example Labs  Jan 2024 – Jun 2024
Developer
• Built a Java dashboard.
Tech stack: Java, Spring
• Wrote integration tests.`;
    const d = draftResume(experienceOf(text));
    expect(d.experience).toHaveLength(1);
    expectEveryLineKept(text, d.experience);
  });

  it("flags genuinely ambiguous (undated) boundaries for review instead of silently assigning both jobs to one employer", () => {
    const text = `Example Labs
Developer
• Built a Java dashboard
Other Labs
Engineer
• Implemented a Redis cache`;
    const d = draftResume(experienceOf(text));
    const warning = d.warnings.find((w: string) => /may begin a separate job/.test(w));
    expect(warning).toMatch(/“Other Labs”/);
    expect(warning).toMatch(/no dates/);
    // Nothing is discarded or invented while it waits for the user's review; the fields stay editable suggestions.
    expectEveryLineKept(text, d.experience);
    expect(d.experience[0]!.employer).toBe("Example Labs");
  });
});

/* ------------------------------------------------------------------------------------------------------------------ */
describe("2. future-only passages do not establish demonstrated experience", () => {
  const ENTRY: WorkExperience = {
    employer: "Blue Harbor Labs",
    role: "Backend Developer",
    period: "Aug 2025 – Present",
    description: [
      "• Built the order service in Node.js with integration tests",
      "• Currently maintaining the order service.",
      "• Planning to migrate the service to Kubernetes next quarter.",
      "• Built an alerting tool that will page on-call engineers",
      "• Led sprint planning for a 5-person team.",
    ].join("\n"),
  };
  const profile = () => withWork([ENTRY]);
  const analyse = (quotes: Quote[], caps: { name: string; quote_ids: string[]; status?: string }[], p = profile()) =>
    adaptCompactProfileAnalysis(compactWith(quotes, caps), p, requirements());

  for (const [label, excerpt] of [
    ["the complete future-only sentence", "Planning to migrate the service to Kubernetes next quarter."],
    ["its qualifier-stripped substring", "migrate the service to Kubernetes"],
  ] as const) {
    it(`retains ${label} as planned work, explains why, and does not mark Kubernetes demonstrated`, () => {
      const r = analyse([emp("k1", "work-1", excerpt)], [{ name: "Kubernetes deployment", quote_ids: ["k1"] }]);
      const cap = r.capabilities.find((c) => c.name === "Kubernetes deployment")!;
      expect(cap.status).not.toBe("demonstrated_from_user_description");
      // Planned work is not proof that the user lacks the skill either.
      expect(cap.status).toBe("unknown");
      expect(cap.profile_evidence).toHaveLength(1);
      const ev = cap.profile_evidence[0]!;
      expect(ev).toMatchObject({
        source: "employment",
        excerpt,
        work_ref: "work-1",
        qualifier: "planned",
        passage: "Planning to migrate the service to Kubernetes next quarter.",
      });
      expect(ev.qualifier_note).toMatch(/planned or intended/);
      expect(r.warnings.join("\n")).toMatch(/Capability "Kubernetes deployment": .*planned or intended work.*downgraded from demonstrated_from_user_description to unknown/);
      expect(r.strengths.join("\n")).not.toMatch(/Kubernetes/);
    });
  }

  it("keeps a completed contribution usable when the same entry also contains planned work", () => {
    const r = analyse(
      [emp("n1", "work-1", "Built the order service in Node.js with integration tests"), emp("k1", "work-1", "migrate the service to Kubernetes")],
      [
        { name: "Node.js services", quote_ids: ["n1"] },
        { name: "Kubernetes deployment", quote_ids: ["k1"] },
      ],
    );
    expect(r.capabilities.find((c) => c.name === "Node.js services")!.status).toBe("demonstrated_from_user_description");
    expect(r.capabilities.find((c) => c.name === "Node.js services")!.profile_evidence[0]!.qualifier).toBe("performed");
    expect(r.capabilities.find((c) => c.name === "Kubernetes deployment")!.status).toBe("unknown");
    expect(r.strengths.join("\n")).toMatch(/Node\.js services/);
    expect(r.strengths.join("\n")).not.toMatch(/Kubernetes/);
  });

  it("treats legitimate ongoing work, and ordinary uses of 'will' and 'planning', as performed", () => {
    const r = analyse(
      [
        emp("o1", "work-1", "Currently maintaining the order service."),
        emp("a1", "work-1", "Built an alerting tool that will page on-call engineers"),
        emp("s1", "work-1", "Led sprint planning for a 5-person team."),
      ],
      [
        { name: "Service maintenance", quote_ids: ["o1"] },
        { name: "Alerting", quote_ids: ["a1"] },
        { name: "Agile planning", quote_ids: ["s1"] },
      ],
    );
    for (const name of ["Service maintenance", "Alerting", "Agile planning"]) {
      const cap = r.capabilities.find((c) => c.name === name)!;
      expect({ name, status: cap.status, q: cap.profile_evidence[0]?.qualifier }).toEqual({
        name,
        status: "demonstrated_from_user_description",
        q: "performed",
      });
    }
  });

  it("accepts a passage that explicitly says the planned work was subsequently completed", () => {
    const done: WorkExperience = {
      ...ENTRY,
      description: "• Planned to migrate the service to Kubernetes and completed the migration in May 2025.",
    };
    const r = analyse([emp("k1", "work-1", "migrate the service to Kubernetes")], [{ name: "Kubernetes deployment", quote_ids: ["k1"] }], withWork([done]));
    const cap = r.capabilities.find((c) => c.name === "Kubernetes deployment")!;
    expect(cap.status).toBe("demonstrated_from_user_description");
    expect(cap.profile_evidence[0]).toMatchObject({ qualifier: "performed" });
    expect(cap.profile_evidence[0]!.qualifier_note).toMatch(/later described as completed/);
  });

  it("keeps an excerpt that matches passages with different qualifiers uncertain, and says so", () => {
    const twice: WorkExperience = {
      ...ENTRY,
      description: "• Will deploy the service to Kubernetes in production.\n• Helped deploy the service to Kubernetes for staging.",
    };
    const r = analyse([emp("k1", "work-1", "deploy the service to Kubernetes")], [{ name: "Kubernetes deployment", quote_ids: ["k1"] }], withWork([twice]));
    const cap = r.capabilities.find((c) => c.name === "Kubernetes deployment")!;
    expect(cap.status).toBe("unknown");
    expect(cap.profile_evidence[0]).toMatchObject({ qualifier: "uncertain", passage: null });
    expect(cap.profile_evidence[0]!.qualifier_note).toMatch(/more than one passage/);
  });

  it("classifies the relevant passage directly (bounded, inspectable rules)", () => {
    const d = ENTRY.description;
    expect(classifyWorkExcerpt(d, "migrate the service to Kubernetes")).toMatchObject({ qualifier: "planned" });
    expect(classifyWorkExcerpt(d, "Built the order service in Node.js")).toMatchObject({ qualifier: "performed" });
    expect(classifyWorkExcerpt("• Built the API and will migrate it to Kubernetes", "migrate it to Kubernetes")).toMatchObject({ qualifier: "planned" });
    expect(classifyWorkExcerpt("• Built the API and will migrate it to Kubernetes", "Built the API")).toMatchObject({ qualifier: "performed" });
    expect(classifyWorkExcerpt("Next quarter, migrate the API to Kubernetes", "migrate the API to Kubernetes")).toMatchObject({ qualifier: "planned" });
    expect(classifyWorkExcerpt(d, "not in the text")).toBeNull();
  });

  it("lists only performed work where a strength was shown; a planned passage from another entry is not listed", () => {
    const other: WorkExperience = {
      employer: "Northwind Robotics",
      role: "Platform Intern",
      period: "Jan 2027 – Jun 2027",
      description: "• Will set up Kubernetes deployments for the order service.",
    };
    const r = analyse(
      [emp("n1", "work-1", "Built the order service in Node.js with integration tests"), emp("p1", "work-2", "set up Kubernetes deployments for the order service")],
      [{ name: "Node.js services", quote_ids: ["n1", "p1"] }],
      withWork([ENTRY, other]),
    );
    const cap = r.capabilities.find((c) => c.name === "Node.js services")!;
    expect(cap.status).toBe("demonstrated_from_user_description");
    expect(cap.profile_evidence.map((e) => [e.work_ref, e.qualifier])).toEqual([
      ["work-1", "performed"],
      ["work-2", "planned"],
    ]);
    const html = renderStrengths({ capabilities: r.capabilities });
    expect(html).toContain("Work: Backend Developer at Blue Harbor Labs (Aug 2025 – Present)");
    expect(html).not.toContain("Northwind");
    expect(r.strengths.join("\n")).not.toMatch(/Northwind/);
  });

  it("report validation does not accept planned work as the only support for a demonstrated capability", async () => {
    const mock = await runStructuredPipeline(new LlmSession(loadLlmConfig({}), createMockTransport("examples/mock-llm/plan-v1/student-001"), { logger: () => {}, sleep: async () => {} }), parsedProfile(), baseJobs(), { mode: "mock" });
    const planned = { source: "employment", source_name: "work-1", excerpt: "migrate the service to Kubernetes", work_ref: "work-1", qualifier: "planned", passage: "Planning to migrate the service to Kubernetes next quarter.", qualifier_note: "x" };
    const performed = { ...planned, excerpt: "Built the order service in Node.js", qualifier: "performed", passage: null };
    const legacy = { source: "employment", source_name: "Backend Developer at Blue Harbor Labs", excerpt: "Built the order service in Node.js" };
    const cap = (name: string, ev: unknown) => ({ name, requirement_ids: [], status: "demonstrated_from_user_description", profile_evidence: [ev], note: null });
    const report = StructuredReportSchema.parse({
      ...structuredClone(mock),
      capabilities: [cap("Kubernetes deployment", planned), cap("Node.js services", performed), cap("Older report", legacy)],
    });
    const issues = validateStructuredReport(report, { jobIds: ["job-001", "job-002"], budgetHours: 32 }).filter((i) => /marked demonstrated/.test(i));
    expect(issues).toEqual(['capability "Kubernetes deployment" is marked demonstrated without user-described project or performed work evidence']);
  });

  it("does not present future-only work as demonstrated in the strengths list, evidence view or gap evidence", () => {
    const compact = compactWith(
      [emp("n1", "work-1", "Built the order service in Node.js with integration tests"), emp("k1", "work-1", "migrate the service to Kubernetes")],
      [{ name: "Node.js services", quote_ids: ["n1", "k1"] }, { name: "Kubernetes deployment", quote_ids: ["k1"] }],
    );
    compact.gaps[0]!.quote_ids = ["k1"];
    const r = adaptCompactProfileAnalysis(compact, profile(), requirements());
    const strengthsHtml = renderStrengths({ capabilities: r.capabilities });
    expect(strengthsHtml).toMatch(/Node\.js services/);
    expect(strengthsHtml).not.toMatch(/Kubernetes/);
    // Planned evidence stays visible, with its limitation stated.
    const gapWithPlanned = r.gaps.find((g) => g.existing_profile_evidence.some((s) => /Kubernetes/.test(s)));
    expect(gapWithPlanned?.existing_profile_evidence.join("\n")).toMatch(/planned or intended work, not completed work/);
    const view = evidenceView(r.capabilities);
    const html = renderEvidence(view.report, view.rec);
    expect(html).toMatch(/describes this as planned or intended work/);
    expect(html).toMatch(/not completed work/);
  });
});

/* ------------------------------------------------------------------------------------------------------------------ */
describe("3. employment citations keep a unique entry identity", () => {
  const SAME: WorkExperience[] = [
    { employer: "Example Labs", role: "Developer", period: "Jan 2023 – Jun 2023", description: "• Built a Java dashboard for support staff." },
    { employer: "Example Labs", role: "Developer", period: "Jan 2024 – Jun 2024", description: "• Implemented a Redis cache for the catalogue API." },
  ];
  const analyse = (quotes: Quote[], caps: { name: string; quote_ids: string[] }[], work = SAME) =>
    adaptCompactProfileAnalysis(compactWith(quotes, caps), withWork(work), requirements());

  it("keeps two entries with the same employer and role distinct, with their own refs, dates and fingerprints", () => {
    const r = analyse(
      [emp("a", "work-1", "Built a Java dashboard"), emp("b", "work-2", "Implemented a Redis cache")],
      [{ name: "Dashboards", quote_ids: ["a"] }, { name: "Caching", quote_ids: ["b"] }],
    );
    const a = r.capabilities.find((c) => c.name === "Dashboards")!.profile_evidence[0]!;
    const b = r.capabilities.find((c) => c.name === "Caching")!.profile_evidence[0]!;
    expect(a).toMatchObject({ source_name: "work-1", work_ref: "work-1", source_label: "Developer at Example Labs (Jan 2023 – Jun 2023)" });
    expect(b).toMatchObject({ source_name: "work-2", work_ref: "work-2", source_label: "Developer at Example Labs (Jan 2024 – Jun 2024)" });
    expect(a.work_entry_sha256).toBe(workEntryFingerprint(SAME[0]!));
    expect(b.work_entry_sha256).toBe(workEntryFingerprint(SAME[1]!));
    expect(a.work_entry_sha256).not.toBe(b.work_entry_sha256);
    expect(r.strengths.join("\n")).toMatch(/Developer at Example Labs \(Jan 2023 – Jun 2023\)/);
    expect(r.strengths.join("\n")).toMatch(/Developer at Example Labs \(Jan 2024 – Jun 2024\)/);
  });

  it("distinguishes entries that also share their dates by ref in the label", () => {
    const work = SAME.map((w) => ({ ...w, period: null }));
    const r = analyse([emp("a", "work-1", "Built a Java dashboard"), emp("b", "work-2", "Implemented a Redis cache")], [{ name: "Both", quote_ids: ["a", "b"] }], work);
    const labels = r.capabilities.find((c) => c.name === "Both")!.profile_evidence.map((e) => e.source_label);
    expect(labels).toEqual(["Developer at Example Labs (entry work-1)", "Developer at Example Labs (entry work-2)"]);
  });

  it("accepts an excerpt only from the entry its ref names", () => {
    const r = analyse(
      [emp("ok", "work-2", "Implemented a Redis cache"), emp("bad", "work-1", "Implemented a Redis cache")],
      [{ name: "Caching (right entry)", quote_ids: ["ok"] }, { name: "Caching (wrong entry)", quote_ids: ["bad"] }],
    );
    expect(r.capabilities.find((c) => c.name === "Caching (right entry)")!.profile_evidence).toHaveLength(1);
    expect(r.capabilities.find((c) => c.name === "Caching (wrong entry)")!.profile_evidence).toEqual([]);
    expect(r.capabilities.find((c) => c.name === "Caching (wrong entry)")!.status).toBe("not_evidenced");
  });

  it("rejects an ambiguous readable-label citation instead of searching several entries or picking the first", () => {
    expect(resolveWorkCitation("Developer at Example Labs", withWork(SAME))).toEqual({ ok: false, reason: "ambiguous" });
    const r = analyse([emp("amb", "Developer at Example Labs", "Built a Java dashboard")], [
      { name: "Dashboards (label)", quote_ids: ["amb"] },
    ]);
    const cap = r.capabilities.find((c) => c.name === "Dashboards (label)")!;
    expect(cap.profile_evidence).toEqual([]);
    expect(r.warnings.join("\n")).toMatch(/“Developer at Example Labs” matches 2 work entries/);
  });

  it("resolves a unique readable label to its entry, records the ref, and says it did so", () => {
    const work: WorkExperience[] = [SAME[0]!, { ...SAME[1]!, role: "Senior Developer" }];
    expect(resolveWorkCitation("Senior Developer at Example Labs", withWork(work))).toEqual({ ok: true, index: 1, ref: "work-2", byLabel: true });
    const r = analyse([emp("c", "Senior Developer at Example Labs", "Implemented a Redis cache")], [{ name: "Caching", quote_ids: ["c"] }], work);
    expect(r.capabilities.find((c) => c.name === "Caching")!.profile_evidence[0]).toMatchObject({ work_ref: "work-2" });
    expect(r.warnings.join("\n")).toMatch(/cited by its label; resolved to work-2/);
  });

  it("keeps the identity through adaptation, the stored report schema, gap evidence and rendering", () => {
    const compact = compactWith(
      [emp("a", "work-1", "Built a Java dashboard"), emp("b", "work-2", "Implemented a Redis cache")],
      [{ name: "Dashboards", quote_ids: ["a"] }, { name: "Caching", quote_ids: ["b"] }],
    );
    compact.gaps[0]!.quote_ids = ["a", "b"];
    const r = adaptCompactProfileAnalysis(compact, withWork(SAME), requirements());
    for (const c of r.capabilities) expect(() => CapabilityReportSchema.parse(c)).not.toThrow();
    const gapEvidence = r.gaps.flatMap((g) => g.existing_profile_evidence).filter((s) => /Example Labs/.test(s));
    expect(gapEvidence).toEqual([
      "Work experience “Developer at Example Labs (Jan 2023 – Jun 2023)” [work-1]: “Built a Java dashboard”",
      "Work experience “Developer at Example Labs (Jan 2024 – Jun 2024)” [work-2]: “Implemented a Redis cache”",
    ]);
    const html = renderStrengths({ capabilities: r.capabilities });
    expect(html).toContain("Work: Developer at Example Labs (Jan 2023 – Jun 2023)");
    expect(html).toContain("Work: Developer at Example Labs (Jan 2024 – Jun 2024)");
    // The evidence view keeps both quotes even though employer and role are identical.
    const view = evidenceView(r.capabilities);
    const resolved = resolveEvidence(view.report, view.rec);
    const quotes = resolved.areas.flatMap((a) => a.capabilities.flatMap((c) => c.excerpts));
    expect(quotes.filter((q) => q.source === "employment").every((q) => q.entryUnrecorded === false)).toBe(true);
    expect(quotes.map((q) => q.sourceName)).toEqual(
      expect.arrayContaining(["Developer at Example Labs (Jan 2023 – Jun 2023)", "Developer at Example Labs (Jan 2024 – Jun 2024)"]),
    );
  });

  it("renders older employment evidence without a recorded entry, and states that limitation instead of inventing a ref", () => {
    const old = { source: "employment", source_name: "Developer at Example Labs", excerpt: "Built a Java dashboard" };
    expect(() => CapabilityReportSchema.parse({ name: "Dashboards", requirement_ids: [], status: "demonstrated_from_user_description", profile_evidence: [old], note: null })).not.toThrow();
    const view = evidenceView([{ name: "Dashboards", requirement_ids: [], status: "demonstrated_from_user_description", profile_evidence: [old], note: null }]);
    const html = renderEvidence(view.report, view.rec);
    expect(html).toContain("Developer at Example Labs");
    expect(html).toMatch(/this older report did not record which work entry/);
    expect(html).not.toMatch(/work-\d/);
    expect(formatProfileQuote(old as never)).toBe("Work experience “Developer at Example Labs”: “Built a Java dashboard”");
  });

  it("leaves skill and project evidence exactly as before (no new fields)", () => {
    const r = adaptCompactProfileAnalysis(compactWith([], []), parsedProfile(), requirements());
    for (const c of r.capabilities)
      for (const e of c.profile_evidence) expect(Object.keys(e).sort()).toEqual(["excerpt", "source", "source_name"]);
  });
});

describe("3b. stale-workflow protection covers edited or reordered work entries", () => {
  const servers: http.Server[] = [];
  afterEach(async () => {
    while (servers.length) await new Promise<void>((r) => servers.pop()!.close(() => r()));
  });
  const forbiddenFetch = (async () => {
    throw new Error("network disabled in tests");
  }) as unknown as typeof fetch;
  const post = (base: string, url: string, body: unknown) =>
    fetch(`${base}${url}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

  it("rejects a selection after work entries are reordered or edited (inputs_changed), so refs never point at a different entry", async () => {
    const server = createWebServer({ env: {}, outputRoot: mkdtempSync(path.join(tmpdir(), "cps-out-")), fetchImpl: forbiddenFetch });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const work = [
      { employer: "Example Labs", role: "Developer", period: "Jan 2023 – Jun 2023", description: "• Built a Java dashboard." },
      { employer: "Example Labs", role: "Developer", period: "Jan 2024 – Jun 2024", description: "• Implemented a Redis cache." },
    ];
    const profile = { ...baseProfile(), work_experience: work };
    expect(ProfileSchema.safeParse(profile).success).toBe(true);
    const res = await post(base, "/api/shortlist", { profile, jobs: baseJobs(), mock: true });
    expect(res.status).toBe(200);
    const { workflow } = (await res.json()) as { workflow: { id: string } };
    for (const changed of [
      { ...profile, work_experience: [work[1], work[0]] },
      { ...profile, work_experience: [work[0], { ...work[1]!, description: "• Implemented a Redis cache and a CDN." }] },
    ]) {
      const sel = await post(base, "/api/select", { workflow_id: workflow.id, concept_id: "concept-1", profile: changed, jobs: baseJobs() });
      expect(sel.status).toBe(409);
      expect(((await sel.json()) as { code: string }).code).toBe("inputs_changed");
    }
  });

  it("builds the request with entries in the reviewed order", () => {
    const d = draftResume(experienceOf("Example Labs  Jan 2024 – Jun 2024\nDeveloper\n• Built a dashboard\nOther Labs  Jan 2026 – Jun 2026\nEngineer\n• Built a cache"));
    const req = buildIntakeRequest({
      reviewed: true,
      role: "Backend Engineer",
      education: "Undergraduate",
      skillEntries: [{ name: "Java", self_assessed_level: "intermediate" }],
      hours: 8,
      weeks: 4,
      projects: d.projects,
      experience: [...d.experience].reverse(),
      interests: "",
      constraints: "",
      jobDescription: "We are hiring a backend engineer who writes Java services, uses Redis and builds dashboards for support teams.",
    });
    expect(ProfileSchema.parse(req.profile).work_experience!.map((w) => w.employer)).toEqual(["Other Labs", "Example Labs"]);
  });
});
