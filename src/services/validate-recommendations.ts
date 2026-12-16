import {
  AnyStructuredReportSchema,
  CRITERIA,
  type AnyStructuredReport,
  type StructuredReport,
  type StructuredReportV1,
} from "../schemas/recommendation.ts";
import { formatZodIssues } from "../utils/files.ts";
import { normalizeForMatch } from "../utils/text.ts";
import {
  MAX_FIRST_TASK_HOURS,
  PLANNING_TARGET_FRACTION,
  computeBufferPercent,
  formatHours,
  roundHours,
  sumMilestoneHours,
} from "./plan.ts";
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

const EPS = 1e-9;

/**
 * Programmatic validation of a finished structured report (schema v1 or v2). Returns a list of
 * issues; an empty list means the report is valid. Independent of the ranking code path so it
 * also catches bugs or hand-edited reports.
 */
export function validateStructuredReport(input: unknown, ctx: ValidationContext): string[] {
  const parsed = AnyStructuredReportSchema.safeParse(input);
  if (!parsed.success) return formatZodIssues(parsed.error).map((i) => `schema: ${i}`);
  const report = parsed.data;
  const issues = commonChecks(report, ctx);
  if (report.schema_version === "2") {
    issues.push(...planChecks(report, ctx));
    if (report.selection) issues.push(...selectionChecks(report));
  } else issues.push(...legacyBudgetChecks(report, ctx));
  return issues;
}

/**
 * A report produced for one user-selected concept holds at most that concept's plan. It must not look like a
 * ranked list of fully evaluated alternatives.
 */
function selectionChecks(report: StructuredReport): string[] {
  const issues: string[] = [];
  const sel = report.selection!;
  if (report.recommendations.length > 1) {
    issues.push(`selection: a report for one selected concept must hold at most one plan (found ${report.recommendations.length})`);
  }
  for (const rec of report.recommendations) {
    if (rec.candidate_id !== sel.concept_id) {
      issues.push(`selection: plan "${rec.title}" (${rec.candidate_id}) is not the selected concept ${sel.concept_id}`);
    }
  }
  return issues;
}

function commonChecks(report: AnyStructuredReport, ctx: ValidationContext): string[] {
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
    if (
      cap.status === "demonstrated_from_user_description" &&
      // Work evidence counts only when its passage describes performed work (older reports record no qualifier).
      !cap.profile_evidence.some((e) => e.source === "project" || (e.source === "employment" && (e.qualifier ?? "performed") === "performed" && e.shows_capability !== false))
    ) {
      issues.push(`capability "${cap.name}" is marked demonstrated without user-described project or performed work evidence`);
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
      ...("first_task" in r ? [r.first_task.title, r.first_task.done_when] : []),
    ]),
  ].join("\n");
  for (const claim of findUnsupportedSkillClaims(narrative)) issues.push(`unsupported verified-skill claim: "${claim}"`);
  for (const claim of findHiringProbabilityClaims(narrative)) issues.push(`invented hiring probability/guarantee: "${claim}"`);
  return issues;
}

/** Schema v1 had a single hour estimate; it only needed a warning when over budget. */
function legacyBudgetChecks(report: StructuredReportV1, ctx: ValidationContext): string[] {
  const issues: string[] = [];
  for (const rec of report.recommendations) {
    if (rec.estimated_hours > ctx.budgetHours && !rec.feasibility_warnings.some((w) => /budget/i.test(w))) {
      issues.push(`recommendation #${rec.rank} ("${rec.title}"): ${rec.estimated_hours}h exceeds the ${ctx.budgetHours}h budget without a feasibility warning`);
    }
  }
  return issues;
}

/** Plan-v1 contract re-checks: arithmetic, hard budget, target warning, first task, stretch separation. */
function planChecks(report: StructuredReport, ctx: ValidationContext): string[] {
  const issues: string[] = [];
  if (report.planning_policy.target_fraction !== PLANNING_TARGET_FRACTION) {
    issues.push(`planning_policy.target_fraction ${report.planning_policy.target_fraction} differs from the policy ${PLANNING_TARGET_FRACTION}`);
  }
  const available = roundHours(ctx.budgetHours);
  const budgetUsable = Number.isFinite(available) && available > 0;
  if (!budgetUsable) {
    issues.push(`validation budget ${ctx.budgetHours} is not a positive number of hours; time-plan arithmetic cannot be checked`);
  }
  if (roundHours(report.time_budget.total_hours) !== available) {
    issues.push(`time_budget.total_hours ${report.time_budget.total_hours} differs from the profile's ${available}h`);
  }
  for (const rec of report.recommendations) {
    const label = `recommendation #${rec.rank} ("${rec.title}")`;
    const p = rec.plan;
    const milestoneTotal = sumMilestoneHours(rec.milestones);
    if (p.available_hours !== available) issues.push(`${label}: plan.available_hours ${p.available_hours} ≠ ${available}`);
    if (p.target_fraction !== PLANNING_TARGET_FRACTION) issues.push(`${label}: plan.target_fraction ${p.target_fraction} ≠ ${PLANNING_TARGET_FRACTION}`);
    if (p.target_core_hours !== roundHours(available * PLANNING_TARGET_FRACTION)) {
      issues.push(`${label}: plan.target_core_hours ${p.target_core_hours} ≠ ${roundHours(available * PLANNING_TARGET_FRACTION)}`);
    }
    if (p.core_hours !== milestoneTotal) issues.push(`${label}: plan.core_hours ${p.core_hours} ≠ core milestone total ${milestoneTotal}`);
    if (rec.estimated_hours !== p.core_hours) issues.push(`${label}: estimated_hours ${rec.estimated_hours} ≠ plan.core_hours ${p.core_hours}`);
    if (p.core_hours > available + EPS) issues.push(`${label}: core hours ${formatHours(p.core_hours)} exceed the ${formatHours(available)}h available`);
    if (p.buffer_hours !== Math.max(0, roundHours(available - p.core_hours))) {
      issues.push(`${label}: plan.buffer_hours ${p.buffer_hours} ≠ available − core (${formatHours(available - p.core_hours)})`);
    }
    // Recomputed from authoritative values only (validation budget + checked milestone total), never
    // from the report's own available/core/buffer fields, which may themselves be wrong.
    const expectedPercent = budgetUsable ? computeBufferPercent(available, milestoneTotal) : null;
    if (expectedPercent !== null && p.buffer_percent !== expectedPercent) {
      issues.push(
        `${label}: plan.buffer_percent ${p.buffer_percent} ≠ ${expectedPercent} ` +
          `(buffer ${formatHours(Math.max(0, available - milestoneTotal))}h of ${formatHours(available)}h available, ` +
          `from the profile budget and the core milestone total)`,
      );
    }
    const within = p.core_hours <= p.target_core_hours + EPS;
    if (p.within_target !== within) issues.push(`${label}: plan.within_target is ${p.within_target} but core vs target says ${within}`);
    if (!within) {
      if (!rec.feasibility_warnings.some((w) => /planning target/i.test(w))) issues.push(`${label}: above the planning target without a buffer warning`);
      if (rec.scores.feasibility > 3) issues.push(`${label}: above the planning target but feasibility ${rec.scores.feasibility} presents it as comfortable`);
    }

    const ids = rec.milestones.map((m) => m.id);
    if (new Set(ids).size !== ids.length) issues.push(`${label}: duplicate milestone ids`);
    if (rec.milestones.some((m) => !(m.estimated_hours > 0))) issues.push(`${label}: a core milestone has no positive hours`);
    const ft = rec.first_task;
    const linked = rec.milestones.find((m) => m.id === ft.milestone_id);
    if (!linked) issues.push(`${label}: first task references unknown milestone "${ft.milestone_id}"`);
    if (!(ft.estimated_hours > 0) || ft.estimated_hours > MAX_FIRST_TASK_HOURS + EPS) {
      issues.push(`${label}: first task estimate ${ft.estimated_hours}h must be > 0 and ≤ ${MAX_FIRST_TASK_HOURS}h`);
    }
    if (linked && ft.estimated_hours > linked.estimated_hours + EPS) issues.push(`${label}: first task longer than its milestone ${linked.id}`);
    if (ft.estimated_hours > p.core_hours + EPS) issues.push(`${label}: first task longer than the core plan`);
    if (ft.title.trim() === "" || ft.done_when.trim() === "") issues.push(`${label}: first task is incomplete`);

    const coreSet = new Set(rec.core_features.map(normalizeForMatch));
    for (const s of rec.stretch_features) {
      if (coreSet.has(normalizeForMatch(s))) issues.push(`${label}: stretch item "${s}" is also a core feature`);
    }
    if (rec.scope_boundaries.every((b) => b.trim() === "")) issues.push(`${label}: no scope boundaries`);
  }
  return issues;
}
