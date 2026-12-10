export const MAX_RESUME_BYTES: number;
export const MAX_RESUME_CHARS: number;
export function validateResumeFile(file: { name: string; size: number }): void;
export function draftResume(text: string): {
  skills: string[];
  education: string;
  projectName: string;
  projectDescription: string;
};
export interface IntakeFields {
  reviewed: boolean;
  role: string;
  education: string;
  skills: string;
  level: string;
  hours: string | number;
  weeks: string | number;
  projectName: string;
  projectDescription: string;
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
