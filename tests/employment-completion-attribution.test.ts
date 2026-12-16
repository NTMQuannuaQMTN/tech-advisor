// Employment-passage qualifiers, pass 4: completing a plan, training, documentation or another related item must not
// establish that the planned operational task (a deployment, a migration) happened. Every test runs the complete path:
// a synthetic compact model response that declares the capability demonstrated → adaptCompactProfileAnalysis (evidence
// resolution + status) → strengths text → renderStrengths / renderEvidence. Synthetic fixtures only; no network, no
// credentials, no private data.
import { describe, expect, it } from "vitest";
import { JobAnalysisLlmSchema } from "../src/schemas/recommendation.ts";
import type { WorkExperience } from "../src/schemas/profile.ts";
import { ProfileAnalysisCompactLlmSchema, type ProfileAnalysisCompactLlm } from "../src/schemas/shortlist.ts";
import { postProcessJobAnalysis } from "../src/services/analyze-jobs.ts";
import { adaptCompactProfileAnalysis } from "../src/services/analyze-profile-compact.ts";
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

/** Full path for one capability per excerpt, each declared demonstrated by the synthetic model response. */
function run(entry: WorkExperience, excerpts: Record<string, string>) {
  const base = structuredClone(mockResponse("analyze-profile-compact")) as ProfileAnalysisCompactLlm;
  const names = Object.keys(excerpts);
  names.forEach((name, i) => {
    base.quotes.push({ id: `v4-q${i}`, source: "employment", source_name: "work-1", text: excerpts[name]! } as Quote);
    base.capabilities.push({ name, requirement_ids: [], status: DEMONSTRATED, quote_ids: [`v4-q${i}`], note: null });
  });
  const result = adaptCompactProfileAnalysis(ProfileAnalysisCompactLlmSchema.parse(base), parsedProfile({ work_experience: [entry] }), requirements());
  const strengthsHtml = renderStrengths({ capabilities: result.capabilities });
  const out: Record<string, { status: string; qualifier?: string; passage?: string | null; note?: string | null; source?: string; inStrengths: boolean; inStrengthsHtml: boolean }> = {};
  for (const name of names) {
    const cap = result.capabilities.find((c) => c.name === name)!;
    const ev = cap.profile_evidence[0];
    out[name] = {
      status: cap.status,
      qualifier: ev?.qualifier,
      passage: ev?.passage,
      note: ev?.qualifier_note,
      source: ev?.source_name,
      inStrengths: result.strengths.some((s) => s.startsWith(`${name} (`)),
      inStrengthsHtml: strengthsHtml.includes(`>${name}<`),
    };
  }
  return { result, out };
}

/** Planned or uncertain work: kept with its passage and work reference, never demonstrated, never a strength. */
function expectNotDemonstrated(o: ReturnType<typeof run>["out"][string], qualifier: "planned" | "uncertain", passage: string) {
  expect(o).toMatchObject({ status: "unknown", qualifier, passage, source: "work-1", inStrengths: false, inStrengthsHtml: false });
}
function expectPerformed(o: ReturnType<typeof run>["out"][string], passage: string) {
  expect(o).toMatchObject({ status: DEMONSTRATED, qualifier: "performed", passage, source: "work-1", inStrengths: true, inStrengthsHtml: true });
}

function evidenceHtml(result: ReturnType<typeof run>["result"]) {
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
describe("reproductions: completed preparation is not the completed task", () => {
  const A = "Planned to migrate the service to Kubernetes and completed the migration plan.";
  const B = "Planned to deploy the service to Kubernetes and completed deployment training.";

  it("A: completing the migration plan does not establish the migration (short and full quotations)", () => {
    const { result, out } = run(job(A), { "Kubernetes migration": "migrate the service to Kubernetes", "Kubernetes migration (full)": A });
    expectNotDemonstrated(out["Kubernetes migration"]!, "planned", A);
    expect(out["Kubernetes migration"]!.note).toMatch(/planned or intended work/);
    expect(out["Kubernetes migration"]!.note).toContain("completed the migration plan");
    expect(out["Kubernetes migration"]!.note).toMatch(/not the cited task itself/);
    expect(out["Kubernetes migration"]!.note).not.toMatch(/later described as completed/);
    // The whole sentence mixes the planned migration with a completed plan: advisory, passage retained.
    expectNotDemonstrated(out["Kubernetes migration (full)"]!, "uncertain", A);
    expect(result.strengths.join("\n")).not.toMatch(/Kubernetes/);
    expect(result.warnings.join("\n")).toMatch(/Capability "Kubernetes migration": its work evidence describes planned or intended work/);
    expect(evidenceHtml(result)).toMatch(
      /describes this as planned or intended work in your work experience “Backend Developer at Blue Harbor Labs \(Aug 2025 – Present\)”, not completed work/,
    );
  });

  it("B: completing deployment training does not establish the deployment (short and full quotations)", () => {
    const { result, out } = run(job(B), {
      "Kubernetes deployment": "deploy the service to Kubernetes",
      "Kubernetes deployment (full)": B,
      // The training itself was completed and may support an accurately named capability of its own.
      "Kubernetes deployment training": "completed deployment training",
    });
    expectNotDemonstrated(out["Kubernetes deployment"]!, "planned", B);
    expect(out["Kubernetes deployment"]!.note).toContain("completed deployment training");
    expect(out["Kubernetes deployment"]!.note).toMatch(/not the cited task itself/);
    expectNotDemonstrated(out["Kubernetes deployment (full)"]!, "uncertain", B);
    expectPerformed(out["Kubernetes deployment training"]!, B);
    expect(result.strengths.join("\n")).not.toMatch(/^Kubernetes deployment \(/m);
    expect(result.strengths.join("\n")).toContain(`Kubernetes deployment training (described in user-provided work experience: ${LABEL}; not independently verified)`);
  });
});

/* ------------------------------------------------------------------------------------------------------------------ */
describe("related artefacts, unrelated tasks and ambiguous references do not establish completion", () => {
  it("does not treat completed documentation, a checklist or a course as the deployment or migration", () => {
    for (const [s, excerpt] of [
      ["Planned to deploy the service to Kubernetes and completed the deployment documentation.", "deploy the service to Kubernetes"],
      ["Planned to migrate the service to Kubernetes and completed the migration checklist.", "migrate the service to Kubernetes"],
      ["Planned to deploy the service to Kubernetes and finished a Kubernetes deployment course.", "deploy the service to Kubernetes"],
      ["Planned to migrate the service to Kubernetes, and the migration runbook was completed in May.", "migrate the service to Kubernetes"],
      ["Planned to migrate the service to Kubernetes and completed the Kubernetes migration plan two weeks early.", "migrate the service to Kubernetes"],
    ] as const) {
      const { out } = run(job(s), { Kubernetes: excerpt });
      expectNotDemonstrated(out.Kubernetes!, "planned", s);
      expect({ s, note: out.Kubernetes!.note }).toMatchObject({ s, note: expect.stringMatching(/not the cited task itself/) });
    }
  });

  it("does not treat a different task that shares vocabulary as the cited task", () => {
    for (const s of [
      "Planned to migrate the service to Kubernetes and completed the database migration.",
      "Planned to migrate the service to Kubernetes and completed the migration of the billing database.",
      "Planned to deploy the service to Kubernetes and deployed the monitoring dashboard.",
    ]) {
      const { out } = run(job(s), { Kubernetes: s.includes("migrate") ? "migrate the service to Kubernetes" : "deploy the service to Kubernetes" });
      expectNotDemonstrated(out.Kubernetes!, "planned", s);
      expect(out.Kubernetes!.note).toMatch(/not about the cited work|not the cited task itself/);
    }
  });

  it("keeps ambiguous completion references uncertain, with an explanation", () => {
    for (const s of [
      "Planned to migrate the service to Kubernetes and completed the work in May 2025.",
      "Planned to deploy the service to Kubernetes and finished the project.",
    ]) {
      const { out } = run(job(s), { Kubernetes: s.includes("migrate") ? "migrate the service to Kubernetes" : "deploy the service to Kubernetes" });
      expectNotDemonstrated(out.Kubernetes!, "uncertain", s);
      expect(out.Kubernetes!.note).toMatch(/cannot be tied to the cited work/);
    }
  });

  it("does not reject a sentence or job merely for containing 'plan', 'training' or 'documentation'", () => {
    const entry = job(
      "Wrote the deployment documentation for the payments team.",
      "Ran Kubernetes training sessions for new engineers.",
      "Created the migration plan and migrated the service to Kubernetes.",
    );
    const { out } = run(entry, {
      "Technical writing": "Wrote the deployment documentation",
      "Kubernetes training": "Ran Kubernetes training sessions",
      "Kubernetes migration": "migrated the service to Kubernetes",
    });
    expectPerformed(out["Technical writing"]!, "Wrote the deployment documentation for the payments team.");
    expectPerformed(out["Kubernetes training"]!, "Ran Kubernetes training sessions for new engineers.");
    expectPerformed(out["Kubernetes migration"]!, "Created the migration plan and migrated the service to Kubernetes.");
  });
});

/* ------------------------------------------------------------------------------------------------------------------ */
describe("legitimate experience stays usable", () => {
  it("upgrades a plan whose actual task is affirmatively said to be completed", () => {
    for (const s of [
      "Planned to migrate the service to Kubernetes and completed the migration in May 2025.",
      "Planned to migrate the service to Kubernetes and completed the Kubernetes migration in production.",
      "Planned to deploy the service to Kubernetes and deployed the service to Kubernetes as planned in May.",
      "Planned to migrate the service to Kubernetes and successfully completed the migration last month.",
      "Planned to migrate the service to Kubernetes, and the planned migration was completed successfully in May.",
    ]) {
      const { out } = run(job(s), { Kubernetes: s.includes("migrate") ? "migrate the service to Kubernetes" : "deploy the service to Kubernetes" });
      expectPerformed(out.Kubernetes!, s);
      expect(out.Kubernetes!.note).toMatch(/later described as completed/);
    }
  });

  it("accepts a direct affirmative deployment quotation, including one performed 'as planned'", () => {
    const { out } = run(job("Deployed the service to Kubernetes with Helm.", "Migrated the billing service to Kubernetes as planned."), {
      "Kubernetes deployment": "Deployed the service to Kubernetes with Helm",
      "Kubernetes migration": "Migrated the billing service to Kubernetes as planned",
    });
    expectPerformed(out["Kubernetes deployment"]!, "Deployed the service to Kubernetes with Helm.");
    expectPerformed(out["Kubernetes migration"]!, "Migrated the billing service to Kubernetes as planned.");
  });

  it("keeps completed training and a separately completed deployment in the same entry apart", () => {
    const { result, out } = run(job("Completed Kubernetes deployment training.", "Deployed the billing service to Kubernetes in production."), {
      "Kubernetes training": "Completed Kubernetes deployment training",
      "Kubernetes deployment": "Deployed the billing service to Kubernetes in production",
    });
    expectPerformed(out["Kubernetes training"]!, "Completed Kubernetes deployment training.");
    expectPerformed(out["Kubernetes deployment"]!, "Deployed the billing service to Kubernetes in production.");
    expect(result.strengths.join("\n")).toContain(`Kubernetes deployment (described in user-provided work experience: ${LABEL}; not independently verified)`);
  });

  it("keeps training and a separately reported deployment in one sentence apart", () => {
    const s = "Completed deployment training and deployed the service to Kubernetes.";
    const { out } = run(job(s), { "Kubernetes deployment": "deployed the service to Kubernetes", Training: "Completed deployment training" });
    expectPerformed(out["Kubernetes deployment"]!, s);
    expectPerformed(out.Training!, s);
  });

  it("keeps ongoing maintenance, and completed and planned contributions in one job, apart", () => {
    const { out } = run(job("Currently maintaining the order service.", "Built the order service in Node.js.", "Planning to add Kafka consumers next quarter."), {
      Maintenance: "Currently maintaining the order service.",
      "Node.js": "Built the order service in Node.js",
      Kafka: "add Kafka consumers",
    });
    expectPerformed(out.Maintenance!, "Currently maintaining the order service.");
    expectPerformed(out["Node.js"]!, "Built the order service in Node.js.");
    expectNotDemonstrated(out.Kafka!, "planned", "Planning to add Kafka consumers next quarter.");
  });

  it("lets separately supported performed work establish the capability while the preparation citation stays planned", () => {
    const entry = job("Deployed the billing service to Kubernetes with Helm.", "Planned to deploy the service to Kubernetes and completed deployment training.");
    const base = structuredClone(mockResponse("analyze-profile-compact")) as ProfileAnalysisCompactLlm;
    base.quotes.push(
      { id: "v4-p", source: "employment", source_name: "work-1", text: "Deployed the billing service to Kubernetes with Helm" } as Quote,
      { id: "v4-f", source: "employment", source_name: "work-1", text: "deploy the service to Kubernetes" } as Quote,
    );
    base.capabilities.push({ name: "Kubernetes deployment", requirement_ids: [], status: DEMONSTRATED, quote_ids: ["v4-p", "v4-f"], note: null });
    const result = adaptCompactProfileAnalysis(ProfileAnalysisCompactLlmSchema.parse(base), parsedProfile({ work_experience: [entry] }), requirements());
    const cap = result.capabilities.find((c) => c.name === "Kubernetes deployment")!;
    expect(cap.status).toBe(DEMONSTRATED);
    expect(cap.profile_evidence.map((e) => e.qualifier)).toEqual(["performed", "planned"]);
    expect(cap.profile_evidence[1]!.qualifier_note).toContain("completed deployment training");
    expect(result.strengths.join("\n")).toContain(`Kubernetes deployment (described in user-provided work experience: ${LABEL}; not independently verified)`);
    const html = evidenceHtml(result);
    expect(html).toMatch(/Your résumé describes this in your work experience/);
    expect(html).toMatch(/describes this as planned or intended work/);
  });
});
