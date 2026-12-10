export const MAX_PROJECTS: number;
export const MAX_SKILLS: number;
export const MAX_PROJECT_DESCRIPTION_CHARS: number;
export const MAX_PROJECT_TEXT_CHARS: number;
export function projectTextSize(
  projects: Array<{
    name?: string;
    description?: string;
    technologies?: string[];
    evidence?: string[];
    repository_url?: string | null;
  }>,
): number;
