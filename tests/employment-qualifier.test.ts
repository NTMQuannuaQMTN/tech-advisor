// Employment-passage qualifiers, pass 3: future-intention scope across coordinated actions, and conservative
// completion overrides. Every test runs the complete path: a synthetic compact model response that declares the
// capability demonstrated → adaptCompactProfileAnalysis (evidence resolution + status) → strengths text →
// renderStrengths / renderEvidence. Synthetic fixtures only; no network, no credentials.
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

/** One synthetic job whose description is the given bullets. */
const job = (...bullets: string[]): WorkExperience => ({
  employer: "Blue Harbor Labs",
  role: "Backend Developer",
  period: "Aug 2025 – Present",
  description: bullets.map((b) => `• ${b}`).join("\n"),
});
const LABEL = "Backend Developer at Blue Harbor Labs (Aug 2025 – Present)";

/**
 * Runs the full path for one capability per excerpt (each declared demonstrated by the synthetic model response) and
 * returns, per excerpt: the resolved evidence, the capability status, and whether strengths / the report present it.
 */
function run(entry: WorkExperience, excerpts: Record<string, string>) {
  const base = structuredClone(mockResponse("analyze-profile-compact")) as ProfileAnalysisCompactLlm;
  const names = Object.keys(excerpts);
  names.forEach((name, i) => {
    base.quotes.push({ id: `v3-q${i}`, source: "employment", source_name: "work-1", text: excerpts[name]! } as Quote);
    base.capabilities.push({ name, requirement_ids: [], status: DEMONSTRATED, quote_ids: [`v3-q${i}`], note: null });
  });
  const result = adaptCompactProfileAnalysis(ProfileAnalysisCompactLlmSchema.parse(base), parsedProfile({ work_experience: [entry] }), requirements());
  const strengthsHtml = renderStrengths({ capabilities: result.capabilities });
  const out: Record<string, { status: string; qualifier?: string; passage?: string | null; note?: string | null; inStrengths: boolean; inStrengthsHtml: boolean }> = {};
  for (const name of names) {
    const cap = result.capabilities.find((c) => c.name === name)!;
    const ev = cap.profile_evidence[0];
    out[name] = {
      status: cap.status,
      qualifier: ev?.qualifier,
      passage: ev?.passage,
      note: ev?.qualifier_note,
      inStrengths: result.strengths.some((s) => s.startsWith(`${name} (`)),
      inStrengthsHtml: strengthsHtml.includes(`>${name}<`),
    };
  }
  return { result, out };
}

/** Planned or uncertain work: kept with its passage, never demonstrated, never a strength, never "lacks the skill". */
function expectNotDemonstrated(o: ReturnType<typeof run>["out"][string], qualifier: "planned" | "uncertain", passage: string) {
  expect(o).toMatchObject({ status: "unknown", qualifier, passage, inStrengths: false, inStrengthsHtml: false });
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
describe("reproductions", () => {
  const A = "Planning to build the API and deploy it to Kubernetes next quarter.";
  const B = "Planned to migrate the service to Kubernetes and have not completed the migration.";
  const C = "Planned to migrate the service to Kubernetes and completed an unrelated documentation update.";

  it("A: a future intention governs both coordinated actions (shortened and full excerpts)", () => {
    const { result, out } = run(job(A), {
      "Kubernetes deployment": "deploy it to Kubernetes",
      "API development": "build the API",
      "Kubernetes deployment (full)": A,
    });
    for (const name of ["Kubernetes deployment", "API development", "Kubernetes deployment (full)"]) expectNotDemonstrated(out[name]!, "planned", A);
    expect(out["Kubernetes deployment"]!.note).toMatch(/planned or intended work/);
    expect(result.strengths.join("\n")).not.toMatch(/Kubernetes/);
    expect(result.warnings.join("\n")).toMatch(/Capability "Kubernetes deployment": its work evidence describes planned or intended work/);
    const html = evidenceHtml(result);
    expect(html).toMatch(/describes this as planned or intended work in your work experience “Backend Developer at Blue Harbor Labs \(Aug 2025 – Present\)”, not completed work/);
  });

  it("B: a negated completion does not upgrade the planned migration (shortened and full excerpts)", () => {
    const { out } = run(job(B), { "Kubernetes migration": "migrate the service to Kubernetes", "Kubernetes migration (full)": B });
    for (const name of ["Kubernetes migration", "Kubernetes migration (full)"]) {
      expectNotDemonstrated(out[name]!, "planned", B);
      expect(out[name]!.note).not.toMatch(/later described as completed/);
    }
    expect(out["Kubernetes migration"]!.note).toMatch(/negated/);
    expect(out["Kubernetes migration"]!.note).toContain("have not completed the migration");
  });

  it("C: completion of unrelated work does not upgrade the cited task", () => {
    const { result, out } = run(job(C), {
      "Kubernetes migration": "migrate the service to Kubernetes",
      "Kubernetes migration (full)": C,
      "Technical writing": "completed an unrelated documentation update",
    });
    expectNotDemonstrated(out["Kubernetes migration"]!, "planned", C);
    expect(out["Kubernetes migration"]!.note).toMatch(/not about the cited work/);
    expect(out["Kubernetes migration"]!.note).not.toMatch(/later described as completed/);
    // The whole sentence mixes the planned migration with a completed, different task: advisory, passage retained.
    expectNotDemonstrated(out["Kubernetes migration (full)"]!, "uncertain", C);
    // The documentation update itself was completed: that quote may support its own capability.
    expect(out["Technical writing"]).toMatchObject({ status: DEMONSTRATED, qualifier: "performed", inStrengths: true });
    expect(result.strengths.join("\n")).not.toMatch(/Kubernetes/);
  });
});

/* ------------------------------------------------------------------------------------------------------------------ */
describe("future-intention scope", () => {
  it("keeps several coordinated planned actions planned", () => {
    const s = "Planning to design the schema, build the API and deploy it to Kubernetes.";
    const { out } = run(job(s), { "Schema design": "design the schema", "API development": "build the API", Kubernetes: "deploy it to Kubernetes" });
    for (const name of ["Schema design", "API development", "Kubernetes"]) expectNotDemonstrated(out[name]!, "planned", s);
  });

  it("keeps completed-first, planned-second actions distinguishable", () => {
    const s = "Built the API and plan to deploy it to Kubernetes next quarter.";
    const { out } = run(job(s), { "API development": "Built the API", Kubernetes: "deploy it to Kubernetes" });
    expect(out["API development"]).toMatchObject({ status: DEMONSTRATED, qualifier: "performed", passage: s, inStrengths: true, inStrengthsHtml: true });
    expectNotDemonstrated(out.Kubernetes!, "planned", s);
  });

  it("does not let a planned sentence make the rest of the entry planned", () => {
    const { out } = run(job("Built the order service in Node.js with integration tests.", "Planning to migrate the service to Kubernetes next quarter."), {
      "Node.js services": "Built the order service in Node.js with integration tests",
      Kubernetes: "migrate the service to Kubernetes",
    });
    expect(out["Node.js services"]).toMatchObject({ status: DEMONSTRATED, qualifier: "performed", inStrengths: true });
    expectNotDemonstrated(out.Kubernetes!, "planned", "Planning to migrate the service to Kubernetes next quarter.");
  });

  it("does not stretch a future intention across a contrast or a new sentence", () => {
    const s = "Planning to migrate the service to Kubernetes, but currently maintaining the order service.";
    const { out } = run(job(s), { Maintenance: "currently maintaining the order service" });
    expect(out.Maintenance).toMatchObject({ status: DEMONSTRATED, qualifier: "performed" });
  });
});

/* ------------------------------------------------------------------------------------------------------------------ */
describe("completion overrides are conservative", () => {
  it("does not treat clearly negated completion as completion", () => {
    const s = "Planned to migrate the service to Kubernetes but never finished the migration.";
    const { out } = run(job(s), { Kubernetes: "migrate the service to Kubernetes" });
    expectNotDemonstrated(out.Kubernetes!, "planned", s);
    expect(out.Kubernetes!.note).toMatch(/negated/);
  });

  it("does not treat conditional or future completion as completion", () => {
    for (const s of [
      "Will deploy the service to Kubernetes once the migration is completed.",
      "Planned to migrate the service to Kubernetes, and the migration will be completed in June.",
      "Planned to migrate the service to Kubernetes, and the migration would be completed if approved.",
    ]) {
      const { out } = run(job(s), { Kubernetes: s.startsWith("Will") ? "deploy the service to Kubernetes" : "migrate the service to Kubernetes" });
      expectNotDemonstrated(out.Kubernetes!, "planned", s);
      expect(out.Kubernetes!.note).toMatch(/conditional or hypothetical/);
    }
  });

  it("upgrades a genuinely planned task that the passage explicitly says was completed", () => {
    const s = "Planned to migrate the service to Kubernetes and completed the migration in May 2025.";
    const { out } = run(job(s), { Kubernetes: "migrate the service to Kubernetes", "Kubernetes (full)": s });
    for (const name of ["Kubernetes", "Kubernetes (full)"]) {
      expect(out[name]).toMatchObject({ status: DEMONSTRATED, qualifier: "performed", passage: s, inStrengths: true, inStrengthsHtml: true });
      expect(out[name]!.note).toMatch(/later described as completed/);
    }
    expect(out.Kubernetes!.note).toContain("completed the migration in May 2025");
  });

  it("keeps a completion that only refers back with a pronoun uncertain", () => {
    for (const s of [
      "Planned to migrate the service to Kubernetes and completed it in May 2025.",
      "Planning to migrate the service to Kubernetes, which was completed in May.",
    ]) {
      const { out } = run(job(s), { Kubernetes: "migrate the service to Kubernetes" });
      expectNotDemonstrated(out.Kubernetes!, "uncertain", s);
      expect(out.Kubernetes!.note).toMatch(/cannot be tied to the cited work/);
    }
  });

  it("accepts a passive completion that names the cited task, but not one that only shares a noun", () => {
    const named = "Planned to migrate the service to Kubernetes, and the migration was completed in May 2025.";
    expect(run(job(named), { Kubernetes: "migrate the service to Kubernetes" }).out.Kubernetes).toMatchObject({ status: DEMONSTRATED, qualifier: "performed" });
    const other = "Planned to migrate the service to Kubernetes and completed the service documentation.";
    const { out } = run(job(other), { Kubernetes: "migrate the service to Kubernetes" });
    expectNotDemonstrated(out.Kubernetes!, "planned", other);
    expect(out.Kubernetes!.note).toMatch(/not about the cited work/);
  });

  it("does not treat a negated action as work done", () => {
    const s = "Never deployed the service to Kubernetes.";
    const { out } = run(job(s), { Kubernetes: "deployed the service to Kubernetes" });
    expectNotDemonstrated(out.Kubernetes!, "uncertain", s);
    expect(out.Kubernetes!.note).toMatch(/negates this action/);
  });
});

/* ------------------------------------------------------------------------------------------------------------------ */
describe("positive controls", () => {
  it("keeps completed and planned bullets in the same job apart", () => {
    const { out } = run(job("Built the order service in Node.js.", "Planning to add Kafka consumers next quarter."), {
      "Node.js": "Built the order service in Node.js",
      Kafka: "add Kafka consumers",
    });
    expect(out["Node.js"]).toMatchObject({ status: DEMONSTRATED, qualifier: "performed", inStrengths: true });
    expectNotDemonstrated(out.Kafka!, "planned", "Planning to add Kafka consumers next quarter.");
  });

  it("treats legitimate ongoing work and ordinary non-future wording as performed", () => {
    const { out } = run(job("Currently maintaining the order service.", "Led sprint planning for a 5-person team.", "Built an alerting tool that will page on-call engineers."), {
      Maintenance: "Currently maintaining the order service.",
      "Agile planning": "Led sprint planning",
      Alerting: "Built an alerting tool that will page on-call engineers",
    });
    for (const name of ["Maintenance", "Agile planning", "Alerting"])
      expect({ name, ...out[name]! }).toMatchObject({ name, status: DEMONSTRATED, qualifier: "performed", inStrengths: true, inStrengthsHtml: true });
  });

  it("keeps ambiguous evidence advisory with its source passages, and never 'not evidenced'", () => {
    const { out } = run(job("Will deploy the service to Kubernetes in production.", "Helped deploy the service to Kubernetes for staging."), {
      Kubernetes: "deploy the service to Kubernetes",
    });
    expect(out.Kubernetes).toMatchObject({ status: "unknown", qualifier: "uncertain", inStrengths: false });
    expect(out.Kubernetes!.note).toMatch(/more than one passage/);
    // The candidate passages are kept in the explanation even though neither can be chosen.
    expect(out.Kubernetes!.note).toContain("Will deploy the service to Kubernetes in production.");
    expect(out.Kubernetes!.note).toContain("Helped deploy the service to Kubernetes for staging.");
  });

  it("lets valid performed evidence support a strength while another citation of the same capability is planned", () => {
    const entry = job("Deployed the billing service to Kubernetes with Helm.", "Planning to build the API and deploy it to Kubernetes next quarter.");
    const base = structuredClone(mockResponse("analyze-profile-compact")) as ProfileAnalysisCompactLlm;
    base.quotes.push(
      { id: "v3-p", source: "employment", source_name: "work-1", text: "Deployed the billing service to Kubernetes with Helm" } as Quote,
      { id: "v3-f", source: "employment", source_name: "work-1", text: "deploy it to Kubernetes" } as Quote,
    );
    base.capabilities.push({ name: "Kubernetes deployment", requirement_ids: [], status: DEMONSTRATED, quote_ids: ["v3-p", "v3-f"], note: null });
    const result = adaptCompactProfileAnalysis(ProfileAnalysisCompactLlmSchema.parse(base), parsedProfile({ work_experience: [entry] }), requirements());
    const cap = result.capabilities.find((c) => c.name === "Kubernetes deployment")!;
    expect(cap.status).toBe(DEMONSTRATED);
    expect(cap.profile_evidence.map((e) => e.qualifier)).toEqual(["performed", "planned"]);
    expect(result.strengths.join("\n")).toContain(`Kubernetes deployment (described in user-provided work experience: ${LABEL}; not independently verified)`);
    expect(renderStrengths({ capabilities: result.capabilities })).toContain(`Work: ${LABEL}`);
    const html = evidenceHtml(result);
    expect(html).toMatch(/Your résumé describes this in your work experience/);
    expect(html).toMatch(/describes this as planned or intended work/);
  });
});
