import {
  MAX_PROJECTS,
  MAX_SKILLS,
  MAX_PROJECT_DESCRIPTION_CHARS,
  MAX_PROJECT_TEXT_CHARS,
  MAX_WORK_ENTRIES,
  MAX_WORK_DESCRIPTION_CHARS,
  MAX_WORK_TEXT_CHARS,
  projectTextSize,
  workTextSize,
} from "../shared/input-limits.mjs";
export {
  MAX_PROJECTS,
  MAX_SKILLS,
  MAX_PROJECT_DESCRIPTION_CHARS,
  MAX_PROJECT_TEXT_CHARS,
  MAX_WORK_ENTRIES,
  MAX_WORK_DESCRIPTION_CHARS,
  MAX_WORK_TEXT_CHARS,
  projectTextSize,
  workTextSize,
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
    /^(technical skills|skills|technologies|ky nang|projects|selected projects|personal projects|academic projects|du an|education|hoc van|experience|work experience|professional experience|relevant experience|employment|employment history|work history|internships?|kinh nghiem|kinh nghiem lam viec|certifications|interests|awards|achievements|summary|profile)\s*(?::\s*(.*))?$/,
  );
  if (!m) return null;
  return {
    kind: /skills|technologies|ky nang/.test(m[1])
      ? "skills"
      : /projects|du an/.test(m[1])
        ? "projects"
        : /experience|employment|work history|internship|kinh nghiem/.test(m[1])
          ? "experience"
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
// ---- Work experience ------------------------------------------------------------------------------------------
// Entries are kept as written: the body (bullets and their wrapped lines) is copied verbatim into `description`,
// so tense ("currently", "planning to") and team wording ("within a 6-member team") reach the analysis unchanged.
// Header lines are split into employer / role / period only as a suggestion; the user reviews every field.
const MONTH = "(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\\.?";
const DATE = `(?:${MONTH}\\s+\\d{4}|\\d{1,2}[/.]\\d{4}|\\d{4})`;
const PERIOD_RE = new RegExp(
  `(${DATE}\\s*(?:[–—-]|to)\\s*(?:${DATE}|present|current|now|nay|hien tai)|${DATE})`,
  "i",
);
const ROLE_RE =
  /\b(intern(ship)?|engineer|developer|programmer|associate|founder|co-founder|cto|ceo|coo|manager|lead|analyst|scientist|researcher|assistant|designer|consultant|architect|officer|specialist|technician|tutor|teacher|teaching|volunteer|member|president|head|director|contractor|freelancer?|trainee|apprentice|administrator|coordinator)\b/i;
const ORG_RE =
  /(@|\b(group|club|society|lab|labs|inc|ltd|llc|gmbh|company|corp|corporation|university|college|school|institute|foundation|association|studio|agency|organization|organisation|department|faculty)\b)/i;
const BULLET_RE = /^[-*•◦▪‣·]\s*/;
const SENTENCE_END_RE = /[.!?;]["')\]]?$/;
// A date set apart as its own column ("Example Labs  Jan 2024 – Jun 2024", "Jan 2024 – Jun 2024 | Example Labs"),
// not a date inside prose ("Shipped the release in Mar 2024", "Release calendar 2023 – 2024"). The whole date or
// range found by PERIOD_RE must start the line or follow a column separator, and end the line or precede one.
const COLUMN_BEFORE_RE = /(?:^|\s{2,}|\t|\s*[|｜·,]\s*|\s+[–—]\s+)$/;
const COLUMN_AFTER_RE = /^(?:$|\s{2,}|\t|\s*[|｜·,]\s*|\s+[–—]\s+)/;
function columnDated(line) {
  const m = PERIOD_RE.exec(line);
  if (!m) return false;
  return COLUMN_BEFORE_RE.test(line.slice(0, m.index)) && COLUMN_AFTER_RE.test(line.slice(m.index + m[1].length));
}
// The previous line plainly continues ("…with retries and", "…finished in", "…Node.js,"), so the next line is its
// wrapped continuation whatever it looks like.
const CONTINUES_RE =
  /(?:[,(/&+–-]|\b(?:and|or|with|for|to|of|the|a|an|in|on|by|at|from|into|using|via|as|that|which|including|across))$/i;
function splitHeader(line) {
  return line
    .split(/\s{2,}|\s+[|｜]\s+|\s+[—–]\s+|\t/)
    .map((s) => s.trim())
    .filter(Boolean);
}
function parseHeader(headerLines) {
  let period = null;
  const lines = [];
  for (const line of headerLines) {
    let rest = line;
    const m = rest.match(PERIOD_RE);
    let hadPeriod = false;
    if (m && period === null) {
      period = m[1].trim();
      rest = rest.replace(m[1], " ");
      hadPeriod = true;
    }
    lines.push({ line, hadPeriod, parts: splitHeader(rest).filter((p) => !/^[,|–—-]+$/.test(p)) });
  }
  const parts = lines.flatMap((l) => l.parts);
  // A part naming an organisation ("Robotics Group @ Example University", "Chess Club") is not a role, even if it contains a role word.
  const plainRole = parts.findIndex((p) => ROLE_RE.test(p) && !ORG_RE.test(p));
  const roleIndex = plainRole >= 0 ? plainRole : parts.findIndex((p) => ROLE_RE.test(p));
  const role = roleIndex >= 0 ? parts[roleIndex] : null;
  const others = parts.filter((_, i) => i !== roleIndex);
  // The first remaining part is taken as the employer. Anything else (usually a location) is not put in a field.
  const employer = others[0] ?? null;
  const short = (v) => (v && v.length <= 120 ? v : null);
  const fields = { employer: short(employer), role: short(role), period: short(period) };
  const placed = new Set([fields.employer, fields.role].filter(Boolean));
  // Header lines with text that went into no field are kept, verbatim, at the start of the description.
  const unplaced = lines.filter((l) => l.parts.some((p) => !placed.has(p)) || (l.hadPeriod && !fields.period)).map((l) => l.line);
  return { fields, unplaced };
}
/**
 * Splits the Experience section into entries without relying on sentence punctuation.
 *
 * A new entry starts only at a short heading-shaped block (1–3 non-bullet lines, not lowercase-initial, no sentence
 * ending) that carries a date in its own column and some other text, and that is followed by a bullet, a sentence or
 * the end of the section. A line the previous line plainly continues ("…and", "…in", "…,") never starts an entry.
 * An undated heading-shaped block that names a role or an organisation is ambiguous: it stays with the current entry,
 * unchanged, and a specific review warning names it. No text is dropped or invented either way.
 */
function parseExperience(lines) {
  const entries = [];
  const warnings = [];
  let header = [],
    body = [];
  const flush = () => {
    if (header.length || body.some((s) => s.trim())) {
      const { fields, unplaced } = parseHeader(header);
      const description = [...unplaced, ...body].join("\n").trim();
      entries.push({
        ...fields,
        // With no body text, the header itself is the only description there is.
        description: description || header.join("\n").trim(),
      });
    }
    header = [];
    body = [];
  };
  const items = lines.map((s) => s.trim()).filter(Boolean);
  const isBullet = (l) => BULLET_RE.test(l);
  const headingShaped = (l) => !isBullet(l) && l.length <= 120 && !SENTENCE_END_RE.test(l) && !/^\p{Ll}/u.test(l);
  const textBesidesDate = (l) => /\p{L}/u.test(l.replace(PERIOD_RE, " ").replace(/[|｜·,–—-]/g, " "));
  for (let i = 0; i < items.length; i++) {
    const line = items[i];
    if (isBullet(line)) {
      body.push(line);
      continue;
    }
    if (body.length === 0) {
      // Still in the current entry's heading, unless the line is clearly prose.
      if (header.length > 0 && !headingShaped(line)) body.push(line);
      else header.push(line);
      continue;
    }
    const previous = body[body.length - 1];
    if (CONTINUES_RE.test(previous) || !headingShaped(line)) {
      body.push(line);
      continue;
    }
    const block = [line];
    let j = i + 1;
    while (j < items.length && block.length < 3 && headingShaped(items[j])) block.push(items[j++]);
    const after = items[j];
    const cleanEnd = after === undefined || isBullet(after) || !headingShaped(after);
    const dated =
      block.some((l) => columnDated(l) && textBesidesDate(l)) ||
      (block.some(columnDated) && block.some((l) => !columnDated(l)));
    if (cleanEnd && dated) {
      flush();
      header.push(...block);
    } else {
      if ((after === undefined || isBullet(after)) && block.some((l) => ROLE_RE.test(l) || ORG_RE.test(l))) {
        const current = parseHeader(header).fields;
        const owner = current.employer || current.role || "the previous entry";
        warnings.push(
          `Work experience: ${block.map((l) => `“${l}”`).join(" / ")} may begin a separate job, but ${block.length > 1 ? "these lines have" : "this line has"} no dates, so ${block.length > 1 ? "they were" : "it was"} kept in the entry for “${owner}”. Check this entry and split it if needed.`,
        );
      }
      body.push(...block);
    }
    i = j - 1;
  }
  flush();
  return { entries, warnings };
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
    projectLines = [],
    experienceLines = [];
  for (const line of lines) {
    const h = sectionHeading(line);
    if (h) {
      active = h.kind;
      if (h.remainder)
        (active === "skills"
          ? skillsLines
          : active === "projects"
            ? projectLines
            : active === "experience"
              ? experienceLines
              : []
        ).push(h.remainder);
      continue;
    }
    if (active === "skills") skillsLines.push(line);
    if (active === "projects") projectLines.push(line);
    if (active === "experience") experienceLines.push(line);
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
  const { entries: experience, warnings: experienceWarnings } =
    parseExperience(experienceLines);
  return {
    skills,
    education: education.length <= 120 ? education : "",
    projects,
    experience,
    projectName: projects[0]?.name || "",
    projectDescription: projectLines.join("\n").trim(),
    warnings: [
      ...(projects.length
        ? [
            "Check project boundaries against the full résumé. Add, split or merge entries as needed; extraction is a draft.",
          ]
        : [
            "No project section was recognized. Add any missing projects manually using the full résumé text.",
          ]),
      ...(experience.length
        ? [
            "Check each work entry's employer, role and dates; the description keeps the résumé's wording.",
          ]
        : []),
      ...experienceWarnings,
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
  const work = (f.experience ?? []).map((w, i) => {
    const clean = (v) => (typeof v === "string" && v.trim() ? v.trim() : null);
    const entry = {
      employer: clean(w.employer),
      role: clean(w.role),
      period: clean(w.period),
      description: (w.description || "").trim(),
    };
    if (!entry.employer && !entry.role)
      throw new Error(`Give work experience ${i + 1} an employer or a role, or remove the empty entry.`);
    for (const [label, v] of [["employer", entry.employer], ["role", entry.role], ["dates", entry.period]])
      if (v && v.length > 120)
        throw new Error(`Work experience ${i + 1}: the ${label} must be at most 120 characters.`);
    if (!entry.description)
      throw new Error(`Describe work experience ${i + 1}, or remove the empty entry.`);
    if (entry.description.length > MAX_WORK_DESCRIPTION_CHARS)
      throw new Error(
        `Work experience ${i + 1} exceeds 10,000 characters. Edit or split it; no text was truncated.`,
      );
    return entry;
  });
  if (work.length > MAX_WORK_ENTRIES)
    throw new Error(`Use at most ${MAX_WORK_ENTRIES} work experience entries.`);
  if (workTextSize(work) > MAX_WORK_TEXT_CHARS)
    throw new Error(
      "Combined work experience text exceeds 40,000 characters. Edit before generating; no text was truncated.",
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
      // Only when entries exist, so profiles without work experience keep exactly their previous shape.
      ...(work.length ? { work_experience: work } : {}),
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
