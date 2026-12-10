import {
  MAX_PROJECTS,
  MAX_SKILLS,
  MAX_PROJECT_DESCRIPTION_CHARS,
  MAX_PROJECT_TEXT_CHARS,
  projectTextSize,
} from "../shared/input-limits.mjs";
export {
  MAX_PROJECTS,
  MAX_SKILLS,
  MAX_PROJECT_DESCRIPTION_CHARS,
  MAX_PROJECT_TEXT_CHARS,
  projectTextSize,
};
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

const fold = (s) =>
  s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().trim();
function sectionHeading(line) {
  const clean = fold(line.replace(/^#{1,6}\s*/, ""));
  const m = clean.match(
    /^(technical skills|skills|technologies|ky nang|projects|selected projects|personal projects|academic projects|du an|education|hoc van|experience|work experience|employment|certifications|interests|awards|achievements|summary|profile)\s*(?::\s*(.*))?$/,
  );
  if (!m) return null;
  return {
    kind: /skills|technologies|ky nang/.test(m[1])
      ? "skills"
      : /projects|du an/.test(m[1])
        ? "projects"
        : "other",
    remainder: line.includes(":")
      ? line.slice(line.indexOf(":") + 1).trim()
      : "",
  };
}
function parseProjects(lines) {
  const out = [];
  let current = [];
  const flush = () => {
    if (current.some((s) => s.trim())) {
      const first = current.find((s) => s.trim()) || "";
      const heading = first
        .replace(/^\s*(?:#{1,6}\s+|\d+[.)]\s+|project\s*:\s*)/i, "")
        .trim();
      const [name, ...stack] = heading.split(/\s*[|｜]\s*/);
      out.push({
        name: name.length <= 120 ? name : "",
        description: current.join("\n").trim(),
        technologies: stack.join(', ').split(',').map(s=>s.trim()).filter(Boolean),
        evidence: [],
        repository_url: null,
      });
    }
    current = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i],
      next = lines.slice(i + 1).find((s) => s.trim()) || "";
    const explicit = /^(?:#{1,6}\s+|\d+[.)]\s+|project\s*:\s*)/i.test(line);
    const title =
      line &&
      line.length <= 120 &&
      !/^[-*•]/.test(line) &&
      !/[.!?;:]$/.test(line) &&
      !/^(built|implemented|developed|created|designed|led|used|deployed|tested|technologies|tech stack|stack|tools|languages|frameworks|role|link|github|demo|duration|team)\b/i.test(
        line,
      ) &&
      (i === 0 || !lines[i - 1]?.trim() || /\s[|｜]\s/.test(line)) &&
      /^(?:[-*•]|built\b|implemented\b|developed\b|created\b|designed\b)/i.test(
        next,
      );
    if (current.some((s) => s.trim()) && (explicit || title)) flush();
    current.push(line);
  }
  flush();
  return out;
}
export function draftResume(text) {
  if (!text.trim())
    throw new Error(
      "No readable text found. For a scanned PDF, paste its text instead.",
    );
  if (text.length > MAX_RESUME_CHARS)
    throw new Error(
      "This résumé is too long. Paste the relevant sections (up to 40,000 characters).",
    );
  const lines = text.split(/\r?\n/).map((s) => s.trim());
  let active = "other";
  const skillsLines = [],
    projectLines = [];
  for (const line of lines) {
    const h = sectionHeading(line);
    if (h) {
      active = h.kind;
      if (h.remainder)
        (active === "skills"
          ? skillsLines
          : active === "projects"
            ? projectLines
            : []
        ).push(h.remainder);
      continue;
    }
    if (active === "skills") skillsLines.push(line);
    if (active === "projects") projectLines.push(line);
  }
  const detected = SKILLS.filter((skill) =>
    new RegExp(
      "(?<![\\p{L}\\p{N}])" +
        skill.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") +
        "(?![\\p{L}\\p{N}])",
      "iu",
    ).test(text),
  );
  const listed = skillsLines
    .flatMap((line) =>
      line
        .replace(/^[-*•]\s*/, "")
        .replace(
          /^(?:programming languages|languages|frameworks|libraries|tools|databases|cloud|devops|other|backend|frontend)\s*:\s*/i,
          "",
        )
        .split(/[,;|•]/),
    )
    .map((s) => s.trim())
    .filter(Boolean);
  const skills = [
    ...new Map(
      [...listed, ...detected].map((s) => [s.toLowerCase(), s]),
    ).values(),
  ];
  const education =
    lines.find((s) =>
      /\b(bachelor|master|b\.sc|bsc|undergraduate|computer science|high school)\b/i.test(
        s,
      ),
    ) || "";
  const projects = parseProjects(projectLines);
  return {
    skills,
    education: education.length <= 120 ? education : "",
    projects,
    projectName: projects[0]?.name || "",
    projectDescription: projectLines.join("\n").trim(),
    warnings: projects.length
      ? [
          "Check project boundaries against the full résumé. Add, split or merge entries as needed; extraction is a draft.",
        ]
      : [
          "No project section was recognized. Add any missing projects manually using the full résumé text.",
        ],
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
    hours >= 1 &&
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
  const entries =
    f.skillEntries ??
    [
      ...new Set(
        (f.skills || "")
          .split(/[,\n]/)
          .map((s) => s.trim())
          .filter(Boolean),
      ),
    ].map((name) => ({ name, self_assessed_level: f.level }));
  if (entries.length > MAX_SKILLS)
    throw new Error(
      "Use at most 50 skills; remove less relevant entries before generating.",
    );
  const skills = entries.map((s, i) => {
    if (!s.name.trim() || s.name.trim().length > 120)
      throw new Error(`Skill ${i + 1} needs a name of 1–120 characters.`);
    if (
      !["beginner", "intermediate", "advanced"].includes(s.self_assessed_level)
    )
      throw new Error(`Choose a self-assessed level for skill ${i + 1}.`);
    return { name: s.name.trim(), self_assessed_level: s.self_assessed_level };
  });
  if (new Set(skills.map((s) => s.name.toLowerCase())).size !== skills.length)
    throw new Error(
      "Each skill should appear once; merge duplicate skill entries.",
    );
  const projects = (
    f.projects ??
    ((f.projectDescription || "").trim()
      ? [
          {
            name: f.projectName,
            description: f.projectDescription,
            technologies: [],
            evidence: [],
            repository_url: null,
          },
        ]
      : [])
  ).map((p, i) => {
    if (!p.name.trim())
      throw new Error(
        `Give project ${i + 1} a name, or remove the empty entry.`,
      );
    if (!p.description.trim())
      throw new Error(`Describe project ${i + 1}, or remove the empty entry.`);
    if (p.description.trim().length > MAX_PROJECT_DESCRIPTION_CHARS)
      throw new Error(
        `Project ${i + 1} exceeds 10,000 characters. Edit or split it into distinct projects; no text was truncated.`,
      );
    return {
      name: p.name.trim(),
      description: p.description.trim(),
      technologies: (p.technologies || []).map((s) => s.trim()).filter(Boolean),
      evidence: (p.evidence || []).map((s) => s.trim()).filter(Boolean),
      repository_url: p.repository_url?.trim() || null,
    };
  });
  if (projects.length > MAX_PROJECTS)
    throw new Error("Use at most 20 project entries.");
  if (
    new Set(projects.map((p) => p.name.toLowerCase())).size !== projects.length
  )
    throw new Error(
      "Each project needs a distinct name; merge duplicate entries.",
    );
  if (projectTextSize(projects) > MAX_PROJECT_TEXT_CHARS)
    throw new Error(
      "Combined project text exceeds 40,000 characters. Edit before generating; no text was truncated.",
    );
  return {
    kind: "structured",
    mock: false,
    profile: {
      id: "resume-profile",
      education_level: f.education.trim(),
      target_roles: [f.role.trim()],
      skills,
      existing_projects: projects,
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
    },
    jobs: {
      jobs: [
        {
          id: "job-001",
          title: f.role.trim(),
          company: "User-provided posting",
          description: f.jobDescription.trim(),
          source_url: null,
        },
      ],
    },
  };
}
