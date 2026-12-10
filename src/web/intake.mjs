// Local, deterministic suggestions only. Users review every field before generation.
export const MAX_RESUME_BYTES = 5 * 1024 * 1024;
export const MAX_RESUME_CHARS = 40000;
export function validateResumeFile(file) {
  if (!/\.(pdf|txt|md)$/i.test(file.name))
    throw new Error("Choose a PDF, TXT or Markdown résumé.");
  if (!file.size) throw new Error("This file is empty. Choose another résumé.");
  if (file.size > MAX_RESUME_BYTES)
    throw new Error("Your résumé must be 5 MB or smaller.");
}
const SKILLS = [
  "TypeScript",
  "JavaScript",
  "Python",
  "Java",
  "C++",
  "C#",
  "Go",
  "Rust",
  "React",
  "Next.js",
  "Node.js",
  "Express",
  "PostgreSQL",
  "MySQL",
  "SQLite",
  "SQL",
  "MongoDB",
  "Redis",
  "Docker",
  "Kubernetes",
  "Git",
  "Linux",
  "AWS",
  "Azure",
  "GCP",
  "FastAPI",
  "Django",
  "Flask",
  "PyTorch",
  "TensorFlow",
  "pandas",
  "NumPy",
  "HTML",
  "CSS",
  "Vue",
  "Svelte",
  "GraphQL",
  "REST API",
  "CI/CD",
];
export function draftResume(text) {
  if (!text.trim())
    throw new Error(
      "No readable text found. For a scanned PDF, paste its text instead.",
    );
  if (text.length > MAX_RESUME_CHARS)
    throw new Error(
      "This résumé is too long. Paste the relevant sections (up to 40,000 characters).",
    );
  const skills = SKILLS.filter((skill) => {
    const literal = skill.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(
      "(?<![\\p{L}\\p{N}])" + literal + "(?![\\p{L}\\p{N}])",
      "iu",
    ).test(text);
  });
  const lines = text.split(/\r?\n/).map((s) => s.trim());
  const education =
    lines.find((s) =>
      /\b(bachelor|master|b\.sc|bsc|undergraduate|computer science|high school)\b/i.test(
        s,
      ),
    ) || "";
  const projectStart = lines.findIndex((s) =>
    /^(?:selected |personal |academic )?projects\s*:?$/i.test(s),
  );
  let projects = [];
  if (projectStart >= 0) {
    for (const line of lines.slice(projectStart + 1)) {
      if (
        /^(education|skills|technical skills|experience|work experience|certifications|interests|awards)\s*:?$/i.test(
          line,
        )
      )
        break;
      projects.push(line);
    }
  }
  const projectLines = projects.filter(Boolean);
  return {
    skills,
    education: education.length <= 120 ? education : "",
    projectName: projectLines[0]?.length <= 120 ? projectLines[0] : "",
    projectDescription: projects.join("\n").trim(),
  };
}
export function buildIntakeRequest(f) {
  if (!f.reviewed)
    throw new Error(
      "Review your profile and agree to processing before generating.",
    );
  if (!f.role?.trim()) throw new Error("Add your target role.");
  if (!f.education?.trim())
    throw new Error("Add your education or career stage.");
  const hours = Number(f.hours),
    weeks = Number(f.weeks);
  if (!(
    hours > 0 &&
    hours <= 60 &&
    Number.isInteger(weeks) &&
    weeks >= 1 &&
    weeks <= 26 &&
    hours * weeks >= 4
  ))
    throw new Error(
      "Choose 1–60 hours per week and 1–26 whole weeks, with at least 4 hours in total.",
    );
  if (!f.jobDescription?.trim() || f.jobDescription.trim().length < 30)
    throw new Error("Paste a target job description (at least 30 characters).");
  if (!["beginner", "intermediate", "advanced"].includes(f.level))
    throw new Error("Choose your self-assessed skill level.");
  const skills = [
    ...new Set(
      f.skills
        .split(/[,\n]/)
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ];
  const project = f.projectDescription.trim();
  if (project && !f.projectName.trim())
    throw new Error("Give your existing project a name.");
  const profile = {
    id: "resume-profile",
    education_level: f.education.trim(),
    target_roles: [f.role.trim()],
    skills: skills.map((name) => ({ name, self_assessed_level: f.level })),
    existing_projects: project
      ? [
          {
            name: f.projectName.trim(),
            description: project,
            technologies: [],
            evidence: [],
            repository_url: null,
          },
        ]
      : [],
    interests: f.interests
      .split(/[,\n]/)
      .map((s) => s.trim())
      .filter(Boolean),
    available_hours_per_week: hours,
    project_duration_weeks: weeks,
    constraints: f.constraints
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean),
  };
  return {
    kind: "structured",
    mock: false,
    profile,
    jobs: {
      jobs: [
        {
          id: "target-job",
          title: f.role.trim(),
          company: "User-provided posting",
          description: f.jobDescription.trim(),
          source_url: null,
        },
      ],
    },
  };
}
