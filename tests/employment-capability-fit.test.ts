// Employment evidence, pass 5: a performed work passage supports a capability only when it reports doing what the
// capability names. Completed training, a plan, documentation or planning that is *about* a deployment or migration is
// real, performed work, but it does not show "Kubernetes deployment" or "Kubernetes migration". Every test runs the
// complete path: a synthetic compact model response that declares the capability demonstrated →
// adaptCompactProfileAnalysis (evidence resolution, qualifier, capability fit, status) → strengths text →
// renderStrengths / renderEvidence; plus report validation. Synthetic fixtures only; no network, no credentials.
import { describe, expect, it } from "vitest";
import { JobAnalysisLlmSchema, StructuredReportSchema } from "../src/schemas/recommendation.ts";
import type { WorkExperience } from "../src/schemas/profile.ts";
import { ProfileAnalysisCompactLlmSchema, type ProfileAnalysisCompactLlm } from "../src/schemas/shortlist.ts";
import { postProcessJobAnalysis } from "../src/services/analyze-jobs.ts";
import { adaptCompactProfileAnalysis } from "../src/services/analyze-profile-compact.ts";
import { LlmSession, createMockTransport, loadLlmConfig } from "../src/services/llm.ts";
import { runStructuredPipeline } from "../src/services/recommend.ts";
import { validateStructuredReport } from "../src/services/validate-recommendations.ts";
import { renderEvidence, renderStrengths } from "../src/web/report-view.mjs";
import { baseJobs, mockResponse, parsedProfile } from "./helpers.ts";

const requirements = () =>
  postProcessJobAnalysis(JobAnalysisLlmSchema.parse(mockResponse("analyze-jobs")), baseJobs().jobs).requirements;

type Quote = ProfileAnalysisCompactLlm["quotes"][number];
const DEMONSTRATED = "demonstrated_from_user_description";
const job = (...bullets: string[]): WorkExperience => ({
  employer: "Blue Harbor Labs",
  role: "Backend Developer",
  period: "Aug 2025 – Present",
  description: bullets.map((b) => `• ${b}`).join("\n"),
});
const LABEL = "Backend Developer at Blue Harbor Labs (Aug 2025 – Present)";

/** Full path; each capability cites the given quotes and is declared demonstrated by the synthetic model response. */
function analyse(entry: WorkExperience, caps: Record<string, string[]>, opts: { skills?: { name: string; self_assessed_level: string }[] } = {}) {
  const base = structuredClone(mockResponse("analyze-profile-compact")) as ProfileAnalysisCompactLlm;
  let n = 0;
  for (const [name, quotes] of Object.entries(caps)) {
    const ids = quotes.map((text) => {
      const id = `v5-q${n++}`;
      base.quotes.push({ id, source: "employment", source_name: "work-1", text } as Quote);
      return id;
    });
    base.capabilities.push({ name, requirement_ids: [], status: DEMONSTRATED, quote_ids: ids, note: null });
  }
  const profile = parsedProfile({ work_experience: [entry], ...(opts.skills ? { skills: opts.skills } : {}) });
  const result = adaptCompactProfileAnalysis(ProfileAnalysisCompactLlmSchema.parse(base), profile, requirements());
  const strengthsHtml = renderStrengths({ capabilities: result.capabilities });
  const of = (name: string) => {
    const cap = result.capabilities.find((c) => c.name === name)!;
    return {
      cap,
      status: cap.status,
      evidence: cap.profile_evidence,
      inStrengths: result.strengths.some((s) => s.startsWith(`${name} (`)),
      inStrengthsHtml: strengthsHtml.includes(`>${name}<`),
    };
  };
  return { result, of };
}

/** The passage is kept, still qualified performed (the training was done), but marked as not showing the capability. */
function expectNotShown(o: ReturnType<ReturnType<typeof analyse>["of"]>, passage: string) {
  expect(o).toMatchObject({ status: "unknown", inStrengths: false, inStrengthsHtml: false });
  expect(o.evidence).toHaveLength(1);
  expect(o.evidence[0]).toMatchObject({ source_name: "work-1", work_ref: "work-1", passage, qualifier: "performed", shows_capability: false });
  expect(o.evidence[0]!.capability_note).toMatch(/does not show/);
}
function expectShown(o: ReturnType<ReturnType<typeof analyse>["of"]>) {
  expect(o).toMatchObject({ status: DEMONSTRATED, inStrengths: true, inStrengthsHtml: true });
  for (const e of o.evidence) expect(e.shows_capability).toBeUndefined();
}

function evidenceHtml(result: ReturnType<typeof analyse>["result"]) {
  const reqs = requirements();
  const req = reqs.find((r) => r.id === "req-1")!;
  const jobs = req.supporting_job_ids.filter((j) => req.evidence.some((e) => e.job_id === j));
  const caps = result.capabilities.map((c) => ({ ...c, requirement_ids: ["req-1"] }));
  return renderEvidence(
    { gaps: [{ id: "g", capability: "Area", requirement_ids: ["req-1"], relevant_job_ids: jobs, classification: "partially_demonstrated" }], job_analysis: reqs, capabilities: caps },
    { targeted_gap_ids: ["g"], supporting_job_ids: jobs },
  );
}

/* ------------------------------------------------------------------------------------------------------------------ */
describe("the capability-name gap: preparation quoted on its own does not show the operational task", () => {
  const B = "Planned to deploy the service to Kubernetes and completed deployment training.";

  it("reproduction: the completed-training quote cited for 'Kubernetes deployment'", () => {
    const { result, of } = analyse(job(B), { "Kubernetes deployment": ["completed deployment training"] });
    const o = of("Kubernetes deployment");
    expectNotShown(o, B);
    expect(o.evidence[0]!.capability_note).toContain("completed deployment training");
    expect(o.evidence[0]!.capability_note).toContain("“Kubernetes deployment”");
    expect(result.strengths.join("\n")).not.toMatch(/Kubernetes deployment/);
    expect(result.warnings.join("\n")).toMatch(/Capability "Kubernetes deployment": its work evidence does not show this capability being carried out \(work-1: “completed deployment training”\)/);
    // The report still shows the quote, with a caption that does not claim the training was unclear or planned.
    const html = evidenceHtml(result);
    expect(html).toContain("completed deployment training");
    expect(html).toMatch(/reports related work, not this capability being carried out/);
    expect(html).not.toMatch(/whether this work was done is unclear/);
  });

  it("the same quote still supports a capability named for what it reports", () => {
    const { of } = analyse(job(B), { "Deployment training": ["completed deployment training"], "Kubernetes deployment": ["completed deployment training"] });
    expectShown(of("Deployment training"));
    expectNotShown(of("Kubernetes deployment"), B);
  });

  it("does not let other preparation, documentation, a course or planning show the task", () => {
    for (const [sentence, quote, capability] of [
      ["Completed Kubernetes deployment training.", "Completed Kubernetes deployment training", "Kubernetes deployment"],
      ["Planned to migrate the service to Kubernetes and completed the migration plan.", "completed the migration plan", "Kubernetes migration"],
      ["Wrote the deployment documentation for the payments team.", "Wrote the deployment documentation", "Kubernetes deployment"],
      ["Finished a course on Kubernetes deployments.", "Finished a course on Kubernetes deployments", "Kubernetes deployment"],
      ["Planned the Kubernetes migration for the billing service.", "Planned the Kubernetes migration", "Kubernetes migration"],
      ["Documented the release process for the mobile app.", "Documented the release process", "Mobile app releases"],
    ] as const) {
      const { of } = analyse(job(sentence), { [capability]: [quote] });
      expectNotShown(of(capability), sentence);
    }
  });

  it("does not let a completed course or certificate that never mentions the action show it", () => {
    for (const [sentence, quote] of [
      ["Completed Kubernetes training.", "Completed Kubernetes training"],
      ["Passed the Kubernetes administrator exam.", "Passed the Kubernetes administrator exam"],
      ["Studied Kubernetes in a six-week course.", "Studied Kubernetes"],
    ] as const) {
      const { of } = analyse(job(sentence), { "Kubernetes deployment": [quote] });
      expectNotShown(of("Kubernetes deployment"), sentence);
      expect(of("Kubernetes deployment").evidence[0]!.capability_note).toMatch(/does not report deployment work being carried out/);
    }
  });

  it("states the conservative boundary: an operational artefact named only by the action does not show the action", () => {
    const s = "Built the deployment pipeline with GitHub Actions.";
    const { of } = analyse(job(s), { "Kubernetes deployment": ["Built the deployment pipeline"], "Deployment pipelines": ["Built the deployment pipeline"] });
    expectNotShown(of("Kubernetes deployment"), s);
    expectShown(of("Deployment pipelines"));
  });

  it("reads the whole clause, so a fragment of a training sentence does not show the task", () => {
    const s = "Completed Kubernetes deployment training.";
    const { of } = analyse(job(s), { "Kubernetes deployment": ["Kubernetes deployment"] });
    expectNotShown(of("Kubernetes deployment"), s);
  });

  it("downgrades to 'claimed_only' when a skill is also cited, never to 'not evidenced'", () => {
    const s = "Completed Kubernetes deployment training.";
    const base = structuredClone(mockResponse("analyze-profile-compact")) as ProfileAnalysisCompactLlm;
    base.quotes.push(
      { id: "v5-t", source: "employment", source_name: "work-1", text: "Completed Kubernetes deployment training" } as Quote,
      { id: "v5-s", source: "skill", source_name: "Kubernetes", text: "Kubernetes" } as Quote,
    );
    base.capabilities.push({ name: "Kubernetes deployment", requirement_ids: [], status: DEMONSTRATED, quote_ids: ["v5-t", "v5-s"], note: null });
    const profile = parsedProfile({ work_experience: [job(s)], skills: [{ name: "Kubernetes", self_assessed_level: "beginner" }] });
    const r = adaptCompactProfileAnalysis(ProfileAnalysisCompactLlmSchema.parse(base), profile, requirements());
    expect(r.capabilities.find((c) => c.name === "Kubernetes deployment")!.status).toBe("claimed_only");
  });

  it("report validation does not accept a not-shown passage as the only support for a demonstrated capability", async () => {
    const mock = await runStructuredPipeline(
      new LlmSession(loadLlmConfig({}), createMockTransport("examples/mock-llm/plan-v1/student-001"), { logger: () => {}, sleep: async () => {} }),
      parsedProfile(),
      baseJobs(),
      { mode: "mock" },
    );
    const training = {
      source: "employment",
      source_name: "work-1",
      excerpt: "Completed Kubernetes deployment training",
      work_ref: "work-1",
      passage: "Completed Kubernetes deployment training.",
      qualifier: "performed",
      shows_capability: false,
      capability_note: "x",
    };
    const cap = (name: string, ev: unknown) => ({ name, requirement_ids: [], status: DEMONSTRATED, profile_evidence: [ev], note: null });
    const report = StructuredReportSchema.parse({ ...structuredClone(mock), capabilities: [cap("Kubernetes deployment", training)] });
    const issues = validateStructuredReport(report, { jobIds: ["job-001", "job-002"], budgetHours: 32 }).filter((i) => /marked demonstrated/.test(i));
    expect(issues).toEqual(['capability "Kubernetes deployment" is marked demonstrated without user-described project or performed work evidence']);
  });
});

/* ------------------------------------------------------------------------------------------------------------------ */
describe("legitimate operational experience still shows the capability", () => {
  it("accepts direct, assisted, responsible, passive, led, ongoing and rolled-out wording", () => {
    for (const [sentence, quote, capability] of [
      ["Deployed the billing service to Kubernetes with Helm.", "Deployed the billing service to Kubernetes with Helm", "Kubernetes deployment"],
      ["Helped deploy the service to Kubernetes.", "Helped deploy the service to Kubernetes", "Kubernetes deployment"],
      ["Responsible for deploying services to Kubernetes.", "Responsible for deploying services to Kubernetes", "Kubernetes deployment"],
      ["The billing service was deployed to Kubernetes in May.", "The billing service was deployed to Kubernetes", "Kubernetes deployment"],
      ["Led the Kubernetes migration for the billing service.", "Led the Kubernetes migration", "Kubernetes migration"],
      ["Worked on the Kubernetes migration with the platform team.", "Worked on the Kubernetes migration", "Kubernetes migration"],
      ["Currently maintaining the Kubernetes deployments.", "Currently maintaining the Kubernetes deployments", "Kubernetes deployment"],
      ["Rolled out the service to Kubernetes.", "Rolled out the service to Kubernetes", "Kubernetes rollout"],
      ["Automated Kubernetes deployments with Helm.", "Automated Kubernetes deployments with Helm", "Kubernetes deployment"],
    ] as const) {
      const { of } = analyse(job(sentence), { [capability]: [quote] });
      expect({ sentence, ...of(capability) }).toMatchObject({ sentence, status: DEMONSTRATED, inStrengths: true });
      expectShown(of(capability));
    }
  });

  it("accepts planning when the capability names planning", () => {
    const s = "Planned the Kubernetes migration for the billing service.";
    expectShown(analyse(job(s), { "Migration planning": ["Planned the Kubernetes migration"] }).of("Migration planning"));
  });

  it("accepts a plan whose actual task the passage says was completed (pass-4 upgrade)", () => {
    const s = "Planned to migrate the service to Kubernetes and completed the migration in May 2025.";
    const { of } = analyse(job(s), { "Kubernetes migration": ["migrate the service to Kubernetes"] });
    expectShown(of("Kubernetes migration"));
    expect(of("Kubernetes migration").evidence[0]).toMatchObject({ qualifier: "performed", passage: s });
  });

  it("keeps a sentence with a plan and the real migration usable", () => {
    const s = "Created the migration plan and migrated the service to Kubernetes.";
    const { of } = analyse(job(s), { "Kubernetes migration": [s] });
    expectShown(of("Kubernetes migration"));
  });

  it("does not judge operational wording that never mentions the action", () => {
    const s = "Set up the Kubernetes cluster for the billing service.";
    expectShown(analyse(job(s), { "Kubernetes deployment": ["Set up the Kubernetes cluster"] }).of("Kubernetes deployment"));
  });

  it("does not judge capabilities whose name has no operational action", () => {
    const { of } = analyse(job("Wrote the deployment documentation for the payments team.", "Completed Kubernetes deployment training."), {
      "Technical writing": ["Wrote the deployment documentation"],
      Kubernetes: ["Completed Kubernetes deployment training"],
    });
    expectShown(of("Technical writing"));
    expectShown(of("Kubernetes"));
  });

  it("keeps training and a separate deployment apart within one capability", () => {
    const entry = job("Completed Kubernetes deployment training.", "Deployed the billing service to Kubernetes in production.");
    const { result, of } = analyse(entry, { "Kubernetes deployment": ["Completed Kubernetes deployment training", "Deployed the billing service to Kubernetes in production"] });
    const o = of("Kubernetes deployment");
    expect(o).toMatchObject({ status: DEMONSTRATED, inStrengths: true, inStrengthsHtml: true });
    expect(o.evidence.map((e) => [e.qualifier, e.shows_capability ?? true])).toEqual([
      ["performed", false],
      ["performed", true],
    ]);
    expect(result.strengths.join("\n")).toContain(`Kubernetes deployment (described in user-provided work experience: ${LABEL}; not independently verified)`);
    const html = evidenceHtml(result);
    expect(html).toMatch(/reports related work, not this capability being carried out/);
    expect(html).toMatch(/Your résumé describes this in your work experience/);
  });

  it("leaves planned evidence to the qualifier (no capability-fit mark on planned passages)", () => {
    const s = "Planned to deploy the service to Kubernetes and completed deployment training.";
    const { of } = analyse(job(s), { "Kubernetes deployment": ["deploy the service to Kubernetes"] });
    const o = of("Kubernetes deployment");
    expect(o).toMatchObject({ status: "unknown", inStrengths: false });
    expect(o.evidence[0]).toMatchObject({ qualifier: "planned", passage: s });
    expect(o.evidence[0]!.shows_capability).toBeUndefined();
    // Planned preparation: the qualifier explains it; no second, capability-fit mark is added.
    const p = "Planning to complete Kubernetes deployment training next quarter.";
    const q = analyse(job(p), { "Kubernetes deployment": ["complete Kubernetes deployment training"] }).of("Kubernetes deployment");
    expect(q).toMatchObject({ status: "unknown", inStrengths: false });
    expect(q.evidence[0]).toMatchObject({ qualifier: "planned", passage: p });
    expect(q.evidence[0]!.shows_capability).toBeUndefined();
    expect(q.evidence[0]!.capability_note).toBeUndefined();
  });

  it("lists only the work entry that shows the capability in the strengths", () => {
    const training: WorkExperience = { employer: "Northwind Systems", role: "Intern", period: "Jan 2024 – Jun 2024", description: "• Completed Kubernetes deployment training." };
    const base = structuredClone(mockResponse("analyze-profile-compact")) as ProfileAnalysisCompactLlm;
    base.quotes.push(
      { id: "v5-a", source: "employment", source_name: "work-1", text: "Deployed the billing service to Kubernetes" } as Quote,
      { id: "v5-b", source: "employment", source_name: "work-2", text: "Completed Kubernetes deployment training" } as Quote,
    );
    base.capabilities.push({ name: "Kubernetes deployment", requirement_ids: [], status: DEMONSTRATED, quote_ids: ["v5-a", "v5-b"], note: null });
    const profile = parsedProfile({ work_experience: [job("Deployed the billing service to Kubernetes."), training] });
    const r = adaptCompactProfileAnalysis(ProfileAnalysisCompactLlmSchema.parse(base), profile, requirements());
    expect(r.capabilities.find((c) => c.name === "Kubernetes deployment")!.status).toBe(DEMONSTRATED);
    const html = renderStrengths({ capabilities: r.capabilities });
    expect(html).toContain(`Work: ${LABEL}`);
    expect(html).not.toContain("Northwind");
    expect(r.strengths.join("\n")).not.toContain("Northwind");
  });
});
