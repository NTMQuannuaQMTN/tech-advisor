// Work experience (employment) preservation and compact-analysis label validation.
// Synthetic fixtures only: the employers, people and projects below are invented. No network, no credentials.
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { capabilityLabelProblem, EVIDENCE_STATUS_TOKENS } from "../src/schemas/analysis-labels.ts";
import { JobAnalysisLlmSchema, StructuredReportSchema } from "../src/schemas/recommendation.ts";
import { ProfileSchema, workLabel, type Profile } from "../src/schemas/profile.ts";
import { ProfileAnalysisCompactLlmSchema, type ProfileAnalysisCompactLlm } from "../src/schemas/shortlist.ts";
import { postProcessJobAnalysis } from "../src/services/analyze-jobs.ts";
import {
  adaptCompactProfileAnalysis,
  buildCompactProfileAnalysisPrompt,
  formatProfileQuote,
} from "../src/services/analyze-profile-compact.ts";
import { WORK_EXPERIENCE_RULES, buildProfileAnalysisPrompt, workEntryFingerprint } from "../src/services/analyze-profile.ts";
import { LlmSession, createMockTransport, loadLlmConfig, type LlmRequest, type LlmTransport } from "../src/services/llm.ts";
import { buildCandidatePrompt, runStructuredPipeline } from "../src/services/recommend.ts";
import { buildConceptPrompt, runShortlist } from "../src/services/shortlist.ts";
import { validateStructuredReport } from "../src/services/validate-recommendations.ts";
import { ProfileAnalysisError } from "../src/utils/errors.ts";
import { buildIntakeRequest, draftResume } from "../src/web/intake.mjs";
import { renderEvidence, renderStrengths } from "../src/web/report-view.mjs";
import { createWebServer } from "../src/web/server.ts";
import { baseJobs, baseProfile, mockResponse, parsedProfile } from "./helpers.ts";

const MOCK_DIR = "examples/mock-llm/plan-v1/student-001";
const quiet = { logger: () => {}, sleep: async () => {} };

/* A synthetic résumé laid out like a two-column PDF export: "Employer   Dates" then "Role   Location", bullets that
 * wrap onto continuation lines, one ongoing role with planned work, and team wording. */
const SYNTHETIC_RESUME = `Alex Example
Education
B.Sc. Computer Science, Example University
Experience
Northwind Robotics   Jan 2025 – Jun 2025
Software Engineer Intern   Remote
•   Coordinating changes as part of a five-person product team through Git feature branches, pull requests, peer reviews and joint
debugging sessions.
•   Integrated REST APIs to retrieve inventory data with error handling and retries for failed requests.
Blue Harbor Labs   Aug 2025 – Present
Backend Developer (part-time)   Hanoi
•   Currently maintaining the order service written in Node.js.
•   Planning to migrate the service to Kubernetes next quarter.
Projects
Trail Mapper | TypeScript, React
- Built a hiking-trail map with offline caching.
Technical Skills
Languages: TypeScript, Python, SQL
`;

function intakeFields(overrides: Record<string, unknown> = {}) {
  const draft = draftResume(SYNTHETIC_RESUME);
  return {
    reviewed: true,
    role: "Backend Software Engineer Intern",
    education: draft.education || "Undergraduate",
    skillEntries: draft.skills.map((name) => ({ name, self_assessed_level: "intermediate" })),
    hours: 8,
    weeks: 4,
    projects: draft.projects,
    experience: draft.experience,
    interests: "backend systems",
    constraints: "",
    jobDescription: "We are hiring a backend intern who writes tested Node.js services, uses Git and pull requests, and integrates REST APIs.",
    ...overrides,
  };
}

function requirements() {
  return postProcessJobAnalysis(JobAnalysisLlmSchema.parse(mockResponse("analyze-jobs")), baseJobs().jobs).requirements;
}

const WORK = [
  {
    employer: "Northwind Robotics",
    role: "Software Engineer Intern",
    period: "Jan 2025 – Jun 2025",
    description:
      "•   Coordinating changes as part of a five-person product team through Git feature branches, pull requests, peer reviews and joint\ndebugging sessions.\n•   Integrated REST APIs to retrieve inventory data with error handling and retries for failed requests.",
  },
  {
    employer: "Blue Harbor Labs",
    role: "Backend Developer (part-time)",
    period: "Aug 2025 – Present",
    description: "•   Currently maintaining the order service written in Node.js.\n•   Planning to migrate the service to Kubernetes next quarter.",
  },
];
const profileWithWork = (): Profile => parsedProfile({ work_experience: WORK });
/* What intake drafts from SYNTHETIC_RESUME: the same entries, with each heading line whose location went into no field
 * ("Software Engineer Intern   Remote") kept verbatim at the start of the description instead of being discarded. */
const DRAFTED_WORK = [
  { ...WORK[0]!, description: `Software Engineer Intern   Remote\n${WORK[0]!.description}` },
  { ...WORK[1]!, description: `Backend Developer (part-time)   Hanoi\n${WORK[1]!.description}` },
];

/** The recorded compact fixture, plus employment quotes and a capability citing them (verbatim text). */
function compactWithEmployment(extraQuotes: ProfileAnalysisCompactLlm["quotes"] = []): ProfileAnalysisCompactLlm {
  const base = structuredClone(mockResponse("analyze-profile-compact")) as ProfileAnalysisCompactLlm;
  base.quotes.push(
    { id: "w1", source: "employment", source_name: "work-1", text: "through Git feature branches, pull requests, peer reviews and joint debugging sessions" },
    { id: "w2", source: "employment", source_name: "work-1", text: "Integrated REST APIs to retrieve inventory data with error handling" },
    ...extraQuotes,
  );
  base.capabilities.push(
    { name: "Git collaboration workflow", requirement_ids: [], status: "demonstrated_from_user_description", quote_ids: ["w1"], note: null },
    { name: "REST API integration with error handling", requirement_ids: ["req-1"], status: "demonstrated_from_user_description", quote_ids: ["w2"], note: null },
  );
  return ProfileAnalysisCompactLlmSchema.parse(base);
}

/** Records every request; returns `override(stage)` when given, otherwise the recorded fixtures. */
function recordingTransport(override: (stage: string) => unknown = () => undefined) {
  const requests: LlmRequest[] = [];
  const mock = createMockTransport(MOCK_DIR);
  const transport: LlmTransport = async (req, config) => {
    requests.push(req);
    const body = override(req.stage);
    if (body !== undefined) return { text: typeof body === "string" ? body : JSON.stringify(body), stopReason: "end_turn", usage: null, model: "m" };
    return mock(req, config);
  };
  return { requests, transport };
}
const session = (transport: LlmTransport) => new LlmSession(loadLlmConfig({}), transport, quiet);

/** A saved-run-like compact response whose gap names are evidence-status tokens (the SWE/AI failure shape). */
function statusTokenCompact(): unknown {
  const base = structuredClone(mockResponse("analyze-profile-compact")) as ProfileAnalysisCompactLlm;
  for (const g of base.gaps) g.capability = g.classification;
  return base;
}

describe("résumé intake keeps work experience", () => {
  it("retains both the Experience and the Projects sections (1)", () => {
    const draft = draftResume(SYNTHETIC_RESUME);
    expect(draft.projects.map((p) => p.name)).toEqual(["Trail Mapper"]);
    expect(draft.experience.map((w) => [w.employer, w.role, w.period])).toEqual([
      ["Northwind Robotics", "Software Engineer Intern", "Jan 2025 – Jun 2025"],
      ["Blue Harbor Labs", "Backend Developer (part-time)", "Aug 2025 – Present"],
    ]);
    // Wrapped bullet lines stay inside their entry, in the résumé's own words.
    expect(draft.experience[0]!.description).toBe(DRAFTED_WORK[0]!.description);
    expect(draft.experience[1]!.description).toBe(DRAFTED_WORK[1]!.description);
    // Employment is not folded into personal projects.
    expect(draft.projects.some((p) => /Northwind|Blue Harbor/.test(p.description))).toBe(false);
  });

  it("suggests skills without levels: nothing is upgraded from employment text (4)", () => {
    const draft = draftResume(SYNTHETIC_RESUME);
    expect(draft.skills).toEqual(expect.arrayContaining(["TypeScript", "Git"]));
    // draftResume returns names only; the user chooses every self-assessed level before generating.
    expect(draft.skills.every((s) => typeof s === "string")).toBe(true);
    expect(() => buildIntakeRequest(intakeFields({ skillEntries: [{ name: "Git", self_assessed_level: "" }] }))).toThrow(/self-assessed level/);
  });

  it("carries employer, role, dates and verbatim text through form submission and profile validation (3)", () => {
    const request = buildIntakeRequest(intakeFields());
    const profile = ProfileSchema.parse(request.profile);
    expect(profile.work_experience).toEqual(DRAFTED_WORK);
    expect(profile.existing_projects.map((p) => p.name)).toEqual(["Trail Mapper"]);
  });

  it("rejects incomplete or oversized work entries with clear errors instead of dropping them", () => {
    expect(() => buildIntakeRequest(intakeFields({ experience: [{ employer: "", role: "", description: "Did things." }] }))).toThrow(
      /employer or a role/,
    );
    expect(() => buildIntakeRequest(intakeFields({ experience: [{ employer: "Acme", role: null, description: "  " }] }))).toThrow(/Describe work experience 1/);
    expect(() => buildIntakeRequest(intakeFields({ experience: [{ employer: "Acme", description: "x".repeat(10001) }] }))).toThrow(/no text was truncated/);
    const many = Array.from({ length: 16 }, (_, i) => ({ employer: `Co ${i}`, description: "Built tools." }));
    expect(() => buildIntakeRequest(intakeFields({ experience: many }))).toThrow(/at most 15/);
    const big = Array.from({ length: 5 }, (_, i) => ({ employer: `Co ${i}`, description: "y".repeat(9000) }));
    expect(() => buildIntakeRequest(intakeFields({ experience: big }))).toThrow(/Combined work experience text exceeds 40,000/);
    // The schema enforces the same rules for any client.
    expect(ProfileSchema.safeParse({ ...baseProfile(), work_experience: [{ employer: null, role: null, period: null, description: "x" }] }).success).toBe(false);
    expect(ProfileSchema.safeParse({ ...baseProfile(), work_experience: [{ ...WORK[0], salary: 1 }] }).success).toBe(false);
  });
});

describe("work experience reaches the analysis request", () => {
  it("sends employment-only Git, debugging and API error-handling evidence in the actual compact-analysis request (2)", async () => {
    const profile = ProfileSchema.parse(buildIntakeRequest(intakeFields()).profile);
    const { requests, transport } = recordingTransport();
    await runShortlist(session(transport), profile, baseJobs(), { mode: "mock" });
    const analysis = requests.find((r) => r.stage === "analyze-profile-compact")!;
    // The complete entry text, JSON-encoded inside the untrusted profile block (the \n of the wrapped line included).
    expect(analysis.user).toContain(JSON.stringify(DRAFTED_WORK[0]!.description));
    expect(analysis.user).toContain("Coordinating changes as part of a five-person product team through Git feature branches, pull requests, peer reviews and joint");
    expect(analysis.user).toContain("Integrated REST APIs to retrieve inventory data with error handling and retries for failed requests.");
    expect(analysis.user).toContain('"work_experience"');
    expect(analysis.user).toContain('"ref": "work-1"');
    expect(analysis.user).toContain('"employer": "Northwind Robotics"');
    expect(analysis.user).toContain('"role": "Software Engineer Intern"');
    expect(analysis.system).toContain(WORK_EXPERIENCE_RULES);
    // Employment stays separate from personal projects in what the model sees.
    const block = analysis.user.slice(analysis.user.indexOf('"existing_projects"'));
    expect(block.indexOf('"existing_projects"')).toBeLessThan(block.indexOf('"work_experience"'));
    // The concept request sees it too (complete text, not a keyword list).
    const concepts = requests.find((r) => r.stage === "generate-concepts")!;
    expect(concepts.user).toContain("Planning to migrate the service to Kubernetes next quarter.");
  });

  it("reaches the legacy analysis and candidate prompts as complete text", () => {
    const profile = profileWithWork();
    const legacy = buildProfileAnalysisPrompt(profile, requirements());
    expect(legacy.user).toContain("Integrated REST APIs to retrieve inventory data with error handling and retries for failed requests.");
    expect(legacy.system).toContain(WORK_EXPERIENCE_RULES);
    const analysis = adaptCompactProfileAnalysis(compactWithEmployment(), profile, requirements());
    expect(buildCandidatePrompt(profile, requirements(), analysis).user).toContain("Currently maintaining the order service written in Node.js.");
    expect(buildConceptPrompt(profile, requirements(), analysis).user).toContain('"role": "Software Engineer Intern"');
  });

  it("keeps planned and team wording verbatim and instructs the model on both distinctions (4)", () => {
    const { system, user } = buildCompactProfileAnalysisPrompt(profileWithWork(), requirements());
    expect(user).toContain("Planning to migrate the service to Kubernetes next quarter.");
    expect(user).toContain("Coordinating changes as part of a five-person product team");
    expect(system).toMatch(/ongoing, planned or intended .* is not completed work/);
    expect(system).toMatch(/team participation, not sole ownership/);
    expect(system).toMatch(/never treat the absence of a mention as proof that the developer lacks it/);
  });
});

describe("employment evidence through the compact adapter", () => {
  it("keeps provenance: employment quotes become labelled employment evidence, separate from projects (3)", () => {
    const profile = profileWithWork();
    const result = adaptCompactProfileAnalysis(compactWithEmployment(), profile, requirements());
    const git = result.capabilities.find((c) => c.name === "Git collaboration workflow")!;
    expect(git.status).toBe("demonstrated_from_user_description");
    // The citation keeps its entry identity (ref + fingerprint of the analysed entry); the label is display wording.
    expect(git.profile_evidence).toEqual([
      {
        source: "employment",
        source_name: "work-1",
        excerpt: "through Git feature branches, pull requests, peer reviews and joint debugging sessions",
        work_ref: "work-1",
        work_entry_sha256: workEntryFingerprint(WORK[0]!),
        source_label: "Software Engineer Intern at Northwind Robotics (Jan 2025 – Jun 2025)",
        passage: "Coordinating changes as part of a five-person product team through Git feature branches, pull requests, peer reviews and joint debugging sessions.",
        qualifier: "performed",
        qualifier_note: null,
      },
    ]);
    expect(workLabel(WORK[0]!)).toBe("Software Engineer Intern at Northwind Robotics");
    const api = result.capabilities.find((c) => c.name === "REST API integration with error handling")!;
    expect(api.requirement_ids).toEqual(["req-1"]);
    expect(result.strengths).toContain(
      "Git collaboration workflow (described in user-provided work experience: Software Engineer Intern at Northwind Robotics (Jan 2025 – Jun 2025); not independently verified)",
    );
    expect(formatProfileQuote(git.profile_evidence[0]!)).toBe(
      "Work experience “Software Engineer Intern at Northwind Robotics (Jan 2025 – Jun 2025)” [work-1]: “through Git feature branches, pull requests, peer reviews and joint debugging sessions”",
    );
    // Rendered as work experience, never as a project, and never as verified.
    const html = renderStrengths({ capabilities: result.capabilities });
    expect(html).toContain("Work: Software Engineer Intern at Northwind Robotics (Jan 2025 – Jun 2025)");
    expect(html.replace(/not independently verified/g, "")).not.toMatch(/verified/i);
  });

  it("does not let a quote rewrite team work as sole ownership or planned work as done (4)", () => {
    const profile = profileWithWork();
    const compact = compactWithEmployment([
      { id: "w3", source: "employment", source_name: "work-1", text: "Led the engineering team's Git workflow" }, // not in the text
      { id: "w4", source: "employment", source_name: "work-2", text: "Migrated the service to Kubernetes" }, // planned, not done
    ]);
    compact.capabilities.push(
      { name: "Team leadership", requirement_ids: [], status: "demonstrated_from_user_description", quote_ids: ["w3"], note: null },
      { name: "Kubernetes", requirement_ids: [], status: "demonstrated_from_user_description", quote_ids: ["w4"], note: null },
    );
    const result = adaptCompactProfileAnalysis(compact, profile, requirements());
    for (const name of ["Team leadership", "Kubernetes"]) {
      const cap = result.capabilities.find((c) => c.name === name)!;
      expect(cap.profile_evidence).toEqual([]);
      expect(cap.status).toBe("not_evidenced");
    }
    expect(result.warnings.join("\n")).toMatch(/Capability "Team leadership": removed profile evidence not found in the profile/);
  });

  it("handles dangling and wrongly scoped employment references explicitly (8)", () => {
    const profile = profileWithWork();
    const compact = compactWithEmployment([
      { id: "w5", source: "employment", source_name: "work-9", text: "Integrated REST APIs" }, // no such entry
      { id: "w6", source: "employment", source_name: "work-2", text: "Integrated REST APIs to retrieve inventory data" }, // text is from work-1
      { id: "w7", source: "employment", source_name: "Northwind", text: "Integrated REST APIs" }, // neither ref nor label
    ]);
    compact.capabilities.push(
      { name: "API integration (dangling)", requirement_ids: ["req-404"], status: "demonstrated_from_user_description", quote_ids: ["w5", "w99"], note: null },
      { name: "API integration (wrong entry)", requirement_ids: [], status: "demonstrated_from_user_description", quote_ids: ["w6"], note: null },
      { name: "API integration (bare employer)", requirement_ids: [], status: "demonstrated_from_user_description", quote_ids: ["w7"], note: null },
    );
    compact.gaps.push({ id: "gap-9", capability: "Message queues", requirement_ids: ["req-404"], classification: "not_evidenced", quote_ids: ["w5"], why: "x", confidence: "low", priority: "low" });
    const result = adaptCompactProfileAnalysis(compact, profile, requirements());
    for (const name of ["API integration (dangling)", "API integration (wrong entry)", "API integration (bare employer)"]) {
      expect(result.capabilities.find((c) => c.name === name)!.profile_evidence).toEqual([]);
      expect(result.capabilities.find((c) => c.name === name)!.status).toBe("not_evidenced");
    }
    expect(result.capabilities.find((c) => c.name === "API integration (dangling)")!.requirement_ids).toEqual([]);
    expect(result.gaps.some((g) => g.id === "gap-9")).toBe(false);
    const w = result.warnings.join("\n");
    expect(w).toMatch(/unknown quote id\(s\) w99/);
    expect(w).toMatch(/ignored unknown requirement id\(s\) req-404/);
    expect(w).toMatch(/Dropped gap gap-9 \("Message queues"\): it references no known requirement/);
  });

  it("accepts employment evidence for 'described' capabilities in report validation", async () => {
    const profile = profileWithWork();
    const result = adaptCompactProfileAnalysis(compactWithEmployment(), profile, requirements());
    const mockReport = await runStructuredPipeline(session(createMockTransport(MOCK_DIR)), parsedProfile(), baseJobs(), { mode: "mock" });
    const report = StructuredReportSchema.parse({ ...structuredClone(mockReport), capabilities: result.capabilities });
    const issues = validateStructuredReport(report, { jobIds: ["job-001", "job-002"], budgetHours: 32 });
    expect(issues.filter((i) => /marked demonstrated/.test(i))).toEqual([]);
    const html = renderEvidence(
      { ...report, gaps: [{ ...report.gaps[0]!, requirement_ids: ["req-1"] }] },
      { ...report.recommendations[0]!, targeted_gap_ids: [report.gaps[0]!.id], supporting_job_ids: ["job-001", "job-002"] },
    );
    expect(html).not.toMatch(/<script/);
  });
});

describe("profiles without work experience", () => {
  it("still validate, build the same request shape and produce prompts without employment content (5)", async () => {
    const profile = parsedProfile();
    expect(profile.work_experience).toBeUndefined();
    const request = buildIntakeRequest(intakeFields({ experience: [] }));
    expect("work_experience" in (request.profile as object)).toBe(false);
    const { system, user } = buildCompactProfileAnalysisPrompt(profile, requirements());
    expect(system).not.toContain("work_experience");
    expect(user).not.toContain("work_experience");
    const run = await runShortlist(session(createMockTransport(MOCK_DIR)), profile, baseJobs(), { mode: "mock" });
    expect(run.shortlist.concepts.length).toBeGreaterThan(0);
  });
});

describe("compact-analysis labels", () => {
  it("rejects empty and status-only labels, with case, spacing and punctuation variations (6)", () => {
    for (const bad of ["", "   ", "not_evidenced", " Not Evidenced ", "CLAIMED-ONLY", '"unknown"', "Unknown.", "partially demonstrated", "demonstrated_from_user_description"]) {
      expect(capabilityLabelProblem(bad), JSON.stringify(bad)).not.toBeNull();
    }
    expect(EVIDENCE_STATUS_TOKENS).toEqual(expect.arrayContaining(["not_evidenced", "claimed_only", "unknown", "partially_demonstrated", "demonstrated_from_user_description"]));
  });

  it("accepts real capability phrases, including ones that contain status words (7)", () => {
    for (const ok of ["C++", "Handling unknown inputs", "Unknown-format log parsing", "Claimed-only skills audit", "Evidence of testing", "Go"]) {
      expect(capabilityLabelProblem(ok), ok).toBeNull();
    }
    const valid = mockResponse("analyze-profile-compact");
    expect(ProfileAnalysisCompactLlmSchema.safeParse(valid).success).toBe(true);
    // Statuses are still validated in their own field.
    const badStatus = structuredClone(valid) as ProfileAnalysisCompactLlm;
    (badStatus.capabilities[0] as { status: string }).status = "verified";
    expect(ProfileAnalysisCompactLlmSchema.safeParse(badStatus).success).toBe(false);
  });

  it("stops status-token analysis before concept generation, within the existing bounded attempts (6)", async () => {
    const { requests, transport } = recordingTransport((stage) => (stage === "analyze-profile-compact" ? statusTokenCompact() : undefined));
    const s = session(transport);
    const err = await runShortlist(s, parsedProfile(), baseJobs(), { mode: "mock" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProfileAnalysisError);
    expect((err as Error).message).toMatch(/no project ideas were generated/);
    expect((err as Error).message).toMatch(/evidence status "not_evidenced", not a skill or capability name/);
    const stages = requests.map((r) => r.stage);
    expect(stages).not.toContain("generate-concepts");
    // One job analysis plus the session's existing parse attempts (default 2); nothing added.
    expect(stages).toEqual(["analyze-jobs", "analyze-profile-compact", "analyze-profile-compact"]);
    expect(s.allowance().calls_used).toBe(3);
  });

  it("cannot be bypassed by calling the adapter directly with unvalidated output", () => {
    expect(() => adaptCompactProfileAnalysis(statusTokenCompact() as ProfileAnalysisCompactLlm, parsedProfile(), requirements())).toThrow(ProfileAnalysisError);
  });
});

describe("web: unusable analysis is a distinct, recoverable error", () => {
  const servers: http.Server[] = [];
  afterEach(async () => {
    while (servers.length) await new Promise<void>((r) => servers.pop()!.close(() => r()));
  });

  it("returns 502 analysis_invalid from /api/shortlist and records no concept request", async () => {
    const mockDir = mkdtempSync(path.join(tmpdir(), "cps-mock-"));
    cpSync(MOCK_DIR, mockDir, { recursive: true });
    writeFileSync(path.join(mockDir, "analyze-profile-compact.json"), JSON.stringify(statusTokenCompact()));
    const output = mkdtempSync(path.join(tmpdir(), "cps-out-"));
    const forbiddenFetch = (async () => {
      throw new Error("network disabled in tests");
    }) as unknown as typeof fetch;
    const server = createWebServer({ env: {}, outputRoot: output, mockDir, fetchImpl: forbiddenFetch });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const res = await fetch(`${base}/api/shortlist`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ profile: baseProfile(), jobs: baseJobs(), mock: true }),
    });
    expect(res.status).toBe(502);
    const body = (await res.json()) as { code: string; error: string };
    expect(body.code).toBe("analysis_invalid");
    expect(body.error).toMatch(/You can try again/);
    const { readdirSync } = await import("node:fs");
    const run = readdirSync(output).find((d) => d.endsWith("-shortlist"))!;
    const raw = JSON.parse(readFileSync(path.join(output, run, "raw-llm-outputs.json"), "utf8")) as { stage: string }[];
    expect(raw.map((r) => r.stage)).not.toContain("generate-concepts");
    const meta = JSON.parse(readFileSync(path.join(output, run, "run-metadata.json"), "utf8")) as { outcome: string };
    expect(meta.outcome).toBe("failed");
  });
});
