export const MAX_RESUME_BYTES: number;
export const MAX_RESUME_CHARS: number;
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
} from "../shared/input-limits.mjs";
export interface ReviewedWork {
  employer: string | null;
  role: string | null;
  period: string | null;
  description: string;
}
export interface ReviewedProject {
  name: string;
  description: string;
  technologies?: string[];
  evidence?: string[];
  repository_url?: string | null;
}
export function validateResumeFile(file: { name: string; size: number }): void;
export function draftResume(text: string): {
  skills: string[];
  education: string;
  projectName: string;
  projectDescription: string;
  projects: ReviewedProject[];
  experience: ReviewedWork[];
  warnings: string[];
};
export interface IntakeFields {
  reviewed: boolean;
  role: string;
  education: string;
  skills?: string;
  level?: string;
  skillEntries?: Array<{ name: string; self_assessed_level: string }>;
  hours: string | number;
  weeks: string | number;
  projectName?: string;
  projectDescription?: string;
  projects?: ReviewedProject[];
  experience?: Array<{ employer?: string | null; role?: string | null; period?: string | null; description?: string }>;
  interests: string;
  constraints: string;
  jobDescription: string;
}
export function buildIntakeRequest(fields: IntakeFields): {
  kind: "structured";
  mock: false;
  profile: unknown;
  jobs: unknown;
};
