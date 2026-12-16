export const MAX_PROJECTS: number;
export const MAX_SKILLS: number;
export const MAX_PROJECT_DESCRIPTION_CHARS: number;
export const MAX_PROJECT_TEXT_CHARS: number;
export const MAX_WORK_ENTRIES: number;
export const MAX_WORK_DESCRIPTION_CHARS: number;
export const MAX_WORK_TEXT_CHARS: number;
export function workTextSize(
  entries: Array<{ employer?: string | null; role?: string | null; period?: string | null; description?: string }>,
): number;
export function projectTextSize(
  projects: Array<{
    name?: string;
    description?: string;
    technologies?: string[];
    evidence?: string[];
    repository_url?: string | null;
  }>,
): number;
