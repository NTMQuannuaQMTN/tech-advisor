import { CRITERIA, StructuredReportSchema, type StructuredReport } from "../schemas/recommendation.ts";
import { formatZodIssues } from "../utils/files.ts";
import {
  findHiringProbabilityClaims,
  findUnsupportedSkillClaims,
  isNearDuplicateTitle,
  weightedScore,
} from "./rules.ts";

export interface ValidationContext {
  jobIds: string[];
  budgetHours: number;
}

/**
 * Programmatic validation of a finished structured report. Returns a list of issues;
 * an empty list means the report is valid. Independent of the ranking code path so it
 * also catches bugs or hand-edited reports.
 */
export function validateStructuredReport(input: unknown, ctx: ValidationContext): string[] {
  const parsed = StructuredReportSchema.safeParse(input);
  if (!parsed.success) return formatZodIssues(parsed.error).map((i) => `schema: ${i}`);
  const report: StructuredReport = parsed.data;
  const issues: string[] = [];
  const jobIds = new Set(ctx.jobIds);
  const reqIds = new Set(report.job_analysis.map((r) => r.id));
  const gapIds = new Set(report.gaps.map((g) => g.id));

  for (const req of report.job_analysis) {
    for (const ev of req.evidence) {
      if (!jobIds.has(ev.job_id)) issues.push(`requirement ${req.id} cites unknown job id "${ev.job_id}"`);
    }
  }
  for (const gap of report.gaps) {
    for (const j of gap.relevant_job_ids) if (!jobIds.has(j)) issues.push(`gap ${gap.id} cites unknown job id "${j}"`);
    for (const r of gap.requirement_ids) if (!reqIds.has(r)) issues.push(`gap ${gap.id} cites unknown requirement "${r}"`);
  }
  for (const cap of report.capabilities) {
    if (cap.status === "demonstrated_from_user_description" && !cap.profile_evidence.some((e) => e.source === "project")) {
      issues.push(`capability "${cap.name}" is marked demonstrated without user-described project evidence`);
    }
  }

  const recs = report.recommendations;
  recs.forEach((rec, i) => {
    const label = `recommendation #${rec.rank} ("${rec.title}")`;
    if (rec.rank !== i + 1) issues.push(`${label}: ranks must be consecutive from 1 (found ${rec.rank} at position ${i + 1})`);
    for (const j of rec.supporting_job_ids) if (!jobIds.has(j)) issues.push(`${label}: unknown job id "${j}"`);
    for (const g of rec.targeted_gap_ids) if (!gapIds.has(g)) issues.push(`${label}: unknown gap id "${g}"`);
    for (const c of CRITERIA) {
      const s = rec.scores[c];
      if (!Number.isInteger(s) || s < 1 || s > 5) issues.push(`${label}: score ${c}=${s} outside integer range 1-5`);
    }
    const expected = weightedScore(rec.scores);
    if (rec.weighted_score !== expected) {
      issues.push(`${label}: weighted_score ${rec.weighted_score} does not match calculated ${expected}`);
    }
    if (!(rec.estimated_hours > 0)) issues.push(`${label}: estimated_hours must be positive`);
    if (rec.estimated_hours > ctx.budgetHours && !rec.feasibility_warnings.some((w) => /budget/i.test(w))) {
      issues.push(`${label}: ${rec.estimated_hours}h exceeds the ${ctx.budgetHours}h budget without a feasibility warning`);
    }
  });

  for (let i = 0; i < recs.length; i++) {
    for (let j = i + 1; j < recs.length; j++) {
      const a = recs[i]!;
      const b = recs[j]!;
      if (a.candidate_id === b.candidate_id || isNearDuplicateTitle(a.title, b.title)) {
        issues.push(`duplicate recommendations: "${a.title}" and "${b.title}"`);
      }
    }
  }

  const narrative = [
    ...report.profile_summary.strengths,
    ...report.profile_summary.potential_gaps,
    ...report.gaps.map((g) => g.why_it_matters),
    ...recs.flatMap((r) => [
      r.title,
      r.summary,
      r.why_recommended,
      r.score_rationale,
      ...r.core_features,
      ...r.tradeoffs,
      ...r.portfolio_deliverables.map((d) => `${d.deliverable} ${d.how_to_verify}`),
    ]),
  ].join("\n");
  for (const claim of findUnsupportedSkillClaims(narrative)) issues.push(`unsupported verified-skill claim: "${claim}"`);
  for (const claim of findHiringProbabilityClaims(narrative)) issues.push(`invented hiring probability/guarantee: "${claim}"`);

  return issues;
}
