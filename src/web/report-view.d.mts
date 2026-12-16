export function escapeHtml(value: unknown): string;
export const CAPABILITY_STATUS_LABELS: Readonly<Record<string, string>>;
export const GAP_CLASSIFICATION_LABELS: Readonly<Record<string, string>>;
export const EVIDENCE_UNAVAILABLE: string;
export const EVIDENCE_PARTIAL: string;
export const EVIDENCE_BROKEN_LINKS: string;
export const EVIDENCE_UNMATCHED_JOB_QUOTES: string;
export const EVIDENCE_OTHER_JOBS: string;
export const EVIDENCE_NO_CITED_JOBS: string;
export const EVIDENCE_NO_RESUME_LINK: string;
export const EVIDENCE_NO_RESUME_QUOTE: string;

export interface DeliverableView {
  deliverable: string;
  howToVerify: string | null;
}
export function deliverablesOf(rec: unknown): DeliverableView[];
export function renderDeliverables(rec: unknown): string;

export interface EvidenceArea {
  label: string;
  classificationLabel: string | null;
  confidence: string | null;
  requirements: {
    name: string;
    origin: string | null;
    excerpts: { jobId: string; text: string }[];
    excerptsShownAbove: boolean;
  }[];
  requirementsShownAbove: string[];
  capabilities: {
    name: string;
    statusLabel: string;
    excerpts: {
      source: "project" | "skill" | "employment";
      sourceName: string | null;
      text: string;
      /** Work evidence only: how the source passage qualifies it, and whether an older report lacks the entry ref. */
      qualifier?: "performed" | "planned" | "uncertain";
      entryUnrecorded?: boolean;
    }[];
    excerptsShownAbove: boolean;
    note: string | null;
  }[];
  capabilitiesShownAbove: string[];
}
export interface ResolvedEvidence {
  /** "unavailable": nothing usable; "partial": usable evidence plus missing or inconsistent links. */
  status: "available" | "partial" | "unavailable";
  areas: EvidenceArea[];
  citedJobCount: number;
  missingGaps: number;
  missingRequirements: number;
  /** Requirements whose stored job references disagree for a cited job. */
  inconsistentRequirements: number;
  /** Requirements left out because they concern only jobs the recommendation does not cite. */
  otherJobRequirements: number;
}
export function resolveEvidence(
  report: unknown,
  rec: unknown,
): ResolvedEvidence;
export function renderEvidence(report: unknown, rec: unknown, options?: { jobLabels?: Record<string, string> }): string;

export const PROFILE_STRENGTHS_NOTE: string;
export const PROFILE_GAPS_NOTE: string;
export const GAP_BADGES: Readonly<Record<string, string>>;
export function readableText(text: unknown, jobLabels?: Record<string, string>): string;
export function renderStrengths(report: unknown, options?: { jobLabels?: Record<string, string> }): string;
export function renderGaps(report: unknown, options?: { jobLabels?: Record<string, string> }): string;
export function renderUncertainties(report: unknown, options?: { jobLabels?: Record<string, string> }): string;
