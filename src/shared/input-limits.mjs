// Input capacity, shared by the browser and schema. Planning policies live in services/.
export const MAX_PROJECTS = 20;
export const MAX_SKILLS = 50;
export const MAX_PROJECT_DESCRIPTION_CHARS = 10000;
export const MAX_PROJECT_TEXT_CHARS = 40000;
export function projectTextSize(projects) {
  return projects.reduce(
    (total, p) =>
      total +
      (p.name || "").length +
      (p.description || "").length +
      (p.technologies || []).reduce((n, s) => n + s.length, 0) +
      (p.evidence || []).reduce((n, s) => n + s.length, 0) +
      (p.repository_url || "").length,
    0,
  );
}
