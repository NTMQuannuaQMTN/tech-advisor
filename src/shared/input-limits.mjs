// Input capacity, shared by the browser and schema. Planning policies live in services/.
export const MAX_PROJECTS = 20;
export const MAX_SKILLS = 50;
export const MAX_PROJECT_DESCRIPTION_CHARS = 10000;
export const MAX_PROJECT_TEXT_CHARS = 40000;
// Work experience (employment) entries: kept separate from personal projects, never truncated.
export const MAX_WORK_ENTRIES = 15;
export const MAX_WORK_DESCRIPTION_CHARS = 10000;
export const MAX_WORK_TEXT_CHARS = 40000;
export function workTextSize(entries) {
  return entries.reduce(
    (total, e) => total + (e.employer || "").length + (e.role || "").length + (e.period || "").length + (e.description || "").length,
    0,
  );
}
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
