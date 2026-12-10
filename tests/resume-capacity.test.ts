import { describe, expect, it } from "vitest";
import {
  buildIntakeRequest,
  draftResume,
  type IntakeFields,
} from "../src/web/intake.mjs";
import {
  ProfileSchema,
  MAX_PROJECT_DESCRIPTION_CHARS,
} from "../src/schemas/profile.ts";
import { buildProfileAnalysisPrompt } from "../src/services/analyze-profile.ts";
import { baseProfile } from "./helpers.ts";

const f = (): IntakeFields => ({
  reviewed: true,
  role: "Backend engineer intern",
  education: "Computer Science undergraduate",
  hours: 8,
  weeks: 4,
  interests: "Backend systems",
  constraints: "Free tools only",
  jobDescription:
    "Build backend APIs with TypeScript and PostgreSQL, write tests and document design decisions.",
  skillEntries: [
    { name: "SvelteKit", self_assessed_level: "intermediate" },
    { name: "Custom DSL", self_assessed_level: "beginner" },
  ],
  projects: [
    {
      name: "Math Teacher",
      description:
        "Built an interactive solver. ".repeat(100) + "FINAL_DETAIL_ALPHA",
      technologies: ["FastAPI"],
      evidence: ["Implemented step-by-step feedback."],
    },
    {
      name: "Tech Advisor",
      description:
        "Built a career project planner. ".repeat(100) + "FINAL_DETAIL_BETA",
      technologies: ["SvelteKit"],
      evidence: [],
    },
  ],
});

describe("realistic résumé capacity", () => {
  it('separates adjacent name-and-stack headings without blank lines and retains every contribution',()=>{
    const text=['Projects',...Array.from({length:6},(_,i)=>[`Portfolio Project ${i+1} | SvelteKit, PostgreSQL`,`• Built feature ${i+1} with user-facing tests and documented behavior.`]).flat()].join('\n');
    const projects=draftResume(text).projects;
    expect(projects).toHaveLength(6);
    for(let i=0;i<6;i++){
      expect(projects[i]?.name).toBe(`Portfolio Project ${i+1}`);
      expect(projects[i]?.description).toContain(`Built feature ${i+1}`);
      expect(projects[i]?.technologies).toEqual(['SvelteKit','PostgreSQL']);
    }
  });
  it("preserves multiple projects above 1500 characters, custom skills and individual skill levels through schema and analysis input", () => {
    const input = f();
    const profile = ProfileSchema.parse(buildIntakeRequest(input).profile);
    expect(profile.existing_projects).toHaveLength(2);
    for (let i = 0; i < 2; i++)
      expect(profile.existing_projects[i]?.description).toBe(
        input.projects![i]!.description,
      );
    expect(profile.skills).toEqual(input.skillEntries);
    const prompt = buildProfileAnalysisPrompt(profile, []).user;
    expect(prompt).toContain("FINAL_DETAIL_ALPHA");
    expect(prompt).toContain("FINAL_DETAIL_BETA");
    expect(prompt).toContain("Custom DSL");
  });
  it("accepts the shared 10000-character boundary and rejects one over it without truncation", () => {
    const p = ProfileSchema.parse(baseProfile());
    const project = p.existing_projects[0]!;
    expect(
      ProfileSchema.safeParse({
        ...p,
        existing_projects: [
          {
            ...project,
            description: "x".repeat(MAX_PROJECT_DESCRIPTION_CHARS),
          },
        ],
      }).success,
    ).toBe(true);
    const over = {
      ...project,
      description: "x".repeat(MAX_PROJECT_DESCRIPTION_CHARS + 1),
    };
    expect(
      ProfileSchema.safeParse({ ...p, existing_projects: [over] }).success,
    ).toBe(false);
    expect(() => buildIntakeRequest({ ...f(), projects: [over] })).toThrow(
      /10,000/,
    );
    expect(over.description).toHaveLength(10001);
  });
  it("keeps finite aggregate capacity and rejects duplicated projects, empty cards and excessive lists", () => {
    const project = f().projects![0]!;
    const many = Array.from({ length: 5 }, (_, i) => ({
      ...project,
      name: "Project " + i,
      description: "x".repeat(9000),
    }));
    expect(() => buildIntakeRequest({ ...f(), projects: many })).toThrow(
      /40,000/,
    );
    expect(
      ProfileSchema.safeParse({
        ...baseProfile(),
        existing_projects: many.map((p) => ({
          ...p,
          technologies: [],
          evidence: [],
          repository_url: null,
        })),
      }).success,
    ).toBe(false);
    expect(() =>
      buildIntakeRequest({
        ...f(),
        projects: [project, { ...project, name: project.name.toUpperCase() }],
      }),
    ).toThrow(/distinct name/);
    expect(() =>
      buildIntakeRequest({ ...f(), projects: [{ name: "", description: "" }] }),
    ).toThrow(/name/);
    expect(() =>
      buildIntakeRequest({
        ...f(),
        projects: Array.from({ length: 21 }, (_, i) => ({
          name: "P" + i,
          description: "A project",
        })),
      }),
    ).toThrow(/20 project/);
    expect(() =>
      buildIntakeRequest({
        ...f(),
        skillEntries: Array.from({ length: 51 }, (_, i) => ({
          name: "Skill " + i,
          self_assessed_level: "beginner",
        })),
      }),
    ).toThrow(/50 skills/);
  });
  it("extracts unfamiliar skills and separate explicitly headed projects without losing late content", () => {
    const text = [
      "Computer Science undergraduate",
      "Technical Skills",
      "Frameworks: SvelteKit, Bun, Drizzle",
      "Custom Capability",
      "Projects",
      "Project: Math Teacher",
      f().projects![0]!.description,
      "",
      "Project: Tech Advisor",
      f().projects![1]!.description,
      "Education",
      "BSc",
    ].join("\n");
    const draft = draftResume(text);
    expect(draft.skills).toEqual(
      expect.arrayContaining([
        "SvelteKit",
        "Bun",
        "Drizzle",
        "Custom Capability",
      ]),
    );
    expect(draft.projects.map((p) => p.name)).toEqual([
      "Math Teacher",
      "Tech Advisor",
    ]);
    expect(draft.projects[0]?.description).toContain("FINAL_DETAIL_ALPHA");
    expect(draft.projects[1]?.description).toContain("FINAL_DETAIL_BETA");
    expect(draft.projects[1]?.description).not.toContain("Education");
  });
  it("does not infer skill levels or fabricate project evidence from extraction", () => {
    const draft = draftResume(
      "Skills: Bun, Drizzle\nProjects\nProject: Demo\nBuilt a queue.",
    );
    expect(draft.projects[0]?.evidence).toEqual([]);
    expect(() =>
      buildIntakeRequest({
        ...f(),
        skillEntries: draft.skills.map((name) => ({
          name,
          self_assessed_level: "",
        })),
      }),
    ).toThrow(/level/);
  });
});
