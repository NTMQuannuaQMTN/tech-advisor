/**
 * Ready-to-start plan contract ("plan-v1"). See docs/planning-contract.md.
 *
 * Code, not the model, computes available hours, the planning target, core hours and buffer.
 * These checks are STRUCTURAL: they prove the numbers and references are consistent. They cannot
 * prove an estimate is realistic or that a task is genuinely useful.
 */
import type { CoreMilestone, LlmCandidate, PlanSummary } from "../schemas/recommendation.ts";
import { normalizeForMatch, textSimilarity } from "../utils/text.ts";
import { describeMention, findStretchMentions, type CoreText, type StretchMention } from "./stretch-separation.ts";

export const PLAN_CONTRACT_VERSION = "plan-v1";
/** Planning target for core work as a fraction of available hours. A target, not a quota or a validated estimate. */
export const PLANNING_TARGET_FRACTION = 0.7;
/** Largest allowed difference between the model's core estimate and its core milestone total (hours). */
export const HOURS_TOLERANCE = 0.25;
export const MAX_FIRST_TASK_HOURS = 2;
/** Work that belongs inside the core estimate besides implementation. Missing kinds produce a warning. */
export const EXPECTED_WORK_TYPES = ["setup", "testing", "documentation", "demo"] as const;
/** Similarity at or above which a stretch item is treated as the same item as a core feature. */
const STRETCH_CORE_SIMILARITY = 0.6;
const EPS = 1e-9;

export function roundHours(h: number): number {
  return Math.round(h * 100) / 100;
}

/** Formats hours without float noise: 3.3000000000000003 -> "3.3", 4.5 -> "4.5", 10 -> "10". */
export function formatHours(h: number): string {
  return String(roundHours(h));
}

export function sumMilestoneHours(milestones: Pick<CoreMilestone, "estimated_hours">[]): number {
  return roundHours(milestones.reduce((s, m) => s + m.estimated_hours, 0));
}

/**
 * Buffer as a whole percentage of the available hours: round-half-up of
 * (available − core) / available × 100, computed on exact hundredths of an hour (all plan hours are
 * rounded to 2 decimals), so float noise cannot move a value across a .5 boundary. Floored at 0:
 * an over-budget plan has no buffer (the hard-budget violation is reported separately, never hidden).
 * Returns null when either input is not finite or the available hours do not round to a positive number.
 */
export function computeBufferPercent(availableHours: number, coreHours: number): number | null {
  if (!Number.isFinite(availableHours) || !Number.isFinite(coreHours)) return null;
  const available = roundHours(availableHours);
  if (!(available > 0)) return null;
  const availableCents = Math.round(available * 100);
  const bufferCents = Math.round(roundHours(available - roundHours(coreHours)) * 100);
  if (bufferCents <= 0) return 0;
  return Math.floor((200 * bufferCents + availableCents) / (2 * availableCents));
}

export function buildPlanSummary(
  availableHours: number,
  coreHours: number,
  modelEstimatedCoreHours: number,
  stretchEstimatedHours: number | null,
): PlanSummary {
  const available = roundHours(availableHours);
  const core = roundHours(coreHours);
  const target = roundHours(available * PLANNING_TARGET_FRACTION);
  const buffer = roundHours(available - core);
  return {
    available_hours: available,
    target_fraction: PLANNING_TARGET_FRACTION,
    target_core_hours: target,
    core_hours: core,
    buffer_hours: Math.max(0, buffer),
    buffer_percent: computeBufferPercent(available, core) ?? 0,
    within_target: core <= target + EPS,
    model_estimated_core_hours: modelEstimatedCoreHours,
    stretch_estimated_hours: stretchEstimatedHours,
  };
}

// Heuristics for first-task quality. Deliberately narrow: they catch obviously vague tasks, not every weak one.
const STUDY_ONLY = /^(learn|study|research|explore|understand|review|read up on|get familiar|familiari[sz]e|think about|plan|brainstorm)\b/i;
const EVERYTHING = /\b(set ?up|configure|install|build|create|do)\s+(everything|it all|all of it|the (whole|entire|full) (project|stack|app|application|system))\b/i;
const OBSERVABLE =
  /\b(file|files|commit|committed|test|tests|passes|passing|pass|returns|prints|runs|shows|output|outputs|readme|note|notes|document|table|tables|endpoint|screenshot|repo|repository|branch|script|diagram|log|logs|migration|schema|request|response|status|responds|exists|created|pushed|query|row|rows|container|page|command|index|build succeeds|compiles)\b/i;
const MIN_DONE_WHEN_CHARS = 15;

export interface PlanCheck {
  /** Rejection reasons (contract violations). */
  reasons: string[];
  warnings: string[];
  /** Core hours above the planning target (within the hard budget). */
  aboveTarget: boolean;
  /** Expected kinds of work no core milestone covers. */
  missingWorkTypes: string[];
  /** Computed plan, when the hours are usable. */
  plan: PlanSummary | null;
  /** Every stretch mention found in core text, with its classification (for transparency and tests). */
  stretchMentions: StretchMention[];
}

/** Applies the plan-v1 contract to one generated candidate. Pure and deterministic. */
export function checkCandidatePlan(c: LlmCandidate, availableHours: number): PlanCheck {
  const reasons: string[] = [];
  const warnings: string[] = [];

  // --- Milestones: unique ids, positive hours -------------------------------------------------
  const ids = c.milestones.map((m) => m.id.trim());
  if (ids.some((id) => id === "")) reasons.push("a core milestone has no id");
  const dupIds = ids.filter((id, i) => id !== "" && ids.indexOf(id) !== i);
  if (dupIds.length > 0) reasons.push(`duplicate milestone id(s): ${[...new Set(dupIds)].join(", ")}`);
  const nonPositive = c.milestones.filter((m) => !(m.estimated_hours > 0));
  if (nonPositive.length > 0) {
    reasons.push(`core milestone(s) without a positive hour estimate: ${nonPositive.map((m) => m.id || m.title).join(", ")}`);
  }
  const coreHours = sumMilestoneHours(c.milestones);
  const ft = c.first_task;

  // --- Core hours must equal the core milestone total (no double counting) ---------------------
  if (!(c.estimated_hours > 0)) reasons.push("non-positive core time estimate");
  const mismatch = Math.abs(c.estimated_hours - coreHours) > HOURS_TOLERANCE;
  if (mismatch && ft && ft.estimated_hours > 0 && Math.abs(c.estimated_hours - (coreHours + ft.estimated_hours)) <= HOURS_TOLERANCE) {
    reasons.push(
      `first-task hours appear to be counted twice: core estimate ${formatHours(c.estimated_hours)}h = milestone total ` +
        `${formatHours(coreHours)}h + first task ${formatHours(ft.estimated_hours)}h (the first task must be part of a milestone)`,
    );
  } else if (mismatch) {
    reasons.push(
      `core estimate ${formatHours(c.estimated_hours)}h disagrees with the core milestone total ${formatHours(coreHours)}h`,
    );
  }

  // --- Hard budget and planning target --------------------------------------------------------
  const available = roundHours(availableHours);
  const target = roundHours(available * PLANNING_TARGET_FRACTION);
  let aboveTarget = false;
  if (coreHours > available + EPS) {
    reasons.push(`exceeds time budget (${formatHours(coreHours)}h core work vs ${formatHours(available)}h available)`);
  } else if (coreHours > target + EPS) {
    aboveTarget = true;
    warnings.push(
      `Core plan is ${formatHours(coreHours)}h of ${formatHours(available)}h available, above the ${Math.round(PLANNING_TARGET_FRACTION * 100)}% ` +
        `planning target (${formatHours(target)}h); only ${formatHours(available - coreHours)}h of buffer remains. Consider moving work to stretch.`,
    );
  }

  // --- Boundaries and work coverage -----------------------------------------------------------
  if (c.scope_boundaries.every((b) => b.trim() === "")) reasons.push("core scope has no stated boundaries (what is out of scope)");
  const covered = new Set(c.milestones.flatMap((m) => m.work_types));
  const missingWorkTypes = EXPECTED_WORK_TYPES.filter((w) => !covered.has(w));
  if (missingWorkTypes.length > 0) {
    warnings.push(`Core milestones include no ${missingWorkTypes.join("/")} work; the core estimate may leave it out.`);
  }

  // --- Stretch stays optional -------------------------------------------------------------------
  if (c.stretch_estimated_hours !== null && !(c.stretch_estimated_hours > 0)) {
    reasons.push("stretch estimate must be a positive number of hours or null");
  }
  // Core texts are checked field by field, so a decision is never scoped across two fields.
  const coreTexts: CoreText[] = [
    ...c.core_features.map((f, i) => ({ location: `core feature ${i + 1}`, text: f, markersOnly: true })),
    ...c.milestones.flatMap((m) => [
      { location: `milestone ${m.id.trim() || "(no id)"} title`, text: m.title },
      { location: `milestone ${m.id.trim() || "(no id)"}`, text: m.description },
    ]),
    ...c.portfolio_deliverables.flatMap((d, i) => [
      { location: `deliverable ${i + 1}`, text: d.deliverable },
      { location: `deliverable ${i + 1} verification`, text: d.how_to_verify },
    ]),
    ...(ft
      ? [
          { location: "first task", text: ft.title },
          { location: "first task completion condition", text: ft.done_when },
          ...ft.prerequisites.map((p, i) => ({ location: `first task prerequisite ${i + 1}`, text: p })),
        ]
      : []),
  ];
  // 1. A feature listed as both core and stretch is a contradiction, whatever the wording.
  const duplicated = new Set<string>();
  for (const s of c.stretch_features) {
    if (s.trim().length < 3) continue;
    const inCoreFeatures = c.core_features.some(
      (f) => normalizeForMatch(f) === normalizeForMatch(s) || textSimilarity(f, s) >= STRETCH_CORE_SIMILARITY,
    );
    if (inCoreFeatures) {
      duplicated.add(s);
      reasons.push(`stretch item "${s}" is also listed as core scope`);
    }
  }
  // 2. Mentions of stretch work in core text, classified per statement (see stretch-separation.ts).
  const stretchMentions = findStretchMentions(
    coreTexts,
    c.stretch_features.filter((s) => !duplicated.has(s)),
  );
  for (const m of stretchMentions) {
    const text = describeMention(m);
    if (text === null) continue;
    const target = m.outcome === "reject" ? reasons : warnings;
    if (!target.includes(text)) target.push(text);
  }

  // --- First task ----------------------------------------------------------------------------------
  if (ft === null) {
    reasons.push("missing first task");
  } else {
    const title = ft.title.trim();
    const done = ft.done_when.trim();
    if (title === "" || done === "" || ft.milestone_id.trim() === "") {
      reasons.push("first task is incomplete (it needs an action, a linked milestone and a completion condition)");
    } else {
      const linked = c.milestones.find((m) => m.id.trim() === ft.milestone_id.trim());
      if (!linked) reasons.push(`first task references unknown milestone "${ft.milestone_id}"`);
      if (!(ft.estimated_hours > 0)) {
        reasons.push("first task needs a positive hour estimate");
      } else {
        if (ft.estimated_hours > MAX_FIRST_TASK_HOURS + EPS) {
          reasons.push(`first task estimate ${formatHours(ft.estimated_hours)}h exceeds the ${MAX_FIRST_TASK_HOURS}-hour limit`);
        }
        if (linked && ft.estimated_hours > linked.estimated_hours + EPS) {
          reasons.push(
            `first task (${formatHours(ft.estimated_hours)}h) is longer than its milestone ${linked.id} (${formatHours(linked.estimated_hours)}h)`,
          );
        }
        if (coreHours > 0 && ft.estimated_hours > coreHours + EPS) {
          reasons.push(`first task (${formatHours(ft.estimated_hours)}h) is longer than the whole core plan (${formatHours(coreHours)}h)`);
        }
      }
      if (EVERYTHING.test(title)) {
        reasons.push(`first task is not a single concrete action ("${title}")`);
      } else if (STUDY_ONLY.test(title) && !OBSERVABLE.test(done)) {
        reasons.push(`first task is study-only without a concrete output ("${title}")`);
      }
      if (done.length < MIN_DONE_WHEN_CHARS || !OBSERVABLE.test(done)) {
        reasons.push(`first-task completion condition is not observable ("${done}")`);
      }
    }
  }

  const plan = coreHours > 0 && available > 0 ? buildPlanSummary(available, coreHours, c.estimated_hours, c.stretch_estimated_hours) : null;
  return { reasons, warnings, aboveTarget, missingWorkTypes, plan, stretchMentions };
}
