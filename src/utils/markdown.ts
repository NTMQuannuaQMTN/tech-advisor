import type {
  AnyStructuredReport,
  BaselineReport,
  GapReport,
  Recommendation,
  RecommendationV1,
  StructuredReport,
} from "../schemas/recommendation.ts";
import type { Shortlist } from "../schemas/shortlist.ts";
import { CRITERIA } from "../schemas/recommendation.ts";
import { formatHours } from "../services/plan.ts";
import { WEIGHTS } from "../services/rules.ts";

/** Escapes raw HTML so untrusted text renders as text. */
export function esc(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
function cell(text: string): string {
  return esc(text).replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}
function list(items: string[], empty = "_None._"): string {
  return items.length === 0 ? empty : items.map((i) => `- ${esc(i)}`).join("\n");
}

const STATUS_LABEL: Record<string, string> = {
  demonstrated_from_user_description: "Described in user's projects (unverified)",
  claimed_only: "Claimed skill only",
  not_evidenced: "Not evidenced",
  unknown: "Unknown",
};

function gapLines(rec: RecommendationV1 | Recommendation, gaps: GapReport[]): string[] {
  const gapsById = new Map(gaps.map((g) => [g.id, g]));
  return rec.targeted_gap_ids.map((id) => {
    const g = gapsById.get(id);
    return g ? `${id}: ${g.capability}` : id;
  });
}

function rubricDetails(rec: RecommendationV1 | Recommendation): string {
  const scoreRows = CRITERIA.map((c) => {
    const notes = rec.score_adjustments.filter((a) => a.criterion === c).map((a) => `lowered from ${a.from}: ${a.reason}`);
    return `| ${c} | ${WEIGHTS[c]}% | ${rec.scores[c]} | ${cell(notes.join("; "))} |`;
  }).join("\n");
  return `<details><summary>Rubric scores (weighted ${rec.weighted_score} / 5 — a relative ranking aid, not a measure of employability)</summary>

| Criterion | Weight | Score | Adjustment |
|---|---:|---:|---|
${scoreRows}

${esc(rec.score_rationale)}

</details>`;
}

/** Schema-v1 recommendation, rendered exactly as before the planning contract. */
function renderLegacyRecommendation(rec: RecommendationV1, report: AnyStructuredReport): string {
  return `### ${rec.rank}. ${esc(rec.title)}

${esc(rec.summary)}

**Why this fits you.** ${esc(rec.why_recommended)}

- **Targets gaps:** ${esc(gapLines(rec, report.gaps).join("; "))}
- **Supported by jobs:** ${esc(rec.supporting_job_ids.join(", "))}
- **Matches interests:** ${rec.matched_interests.length ? esc(rec.matched_interests.join(", ")) : "—"}
- **Required technical skills:** ${esc(rec.technologies.join(", "))}
- **Difficulty:** ${rec.difficulty}
- **Estimated effort:** ~${rec.estimated_hours} hours of a ${report.time_budget.total_hours}-hour budget (${report.time_budget.hours_per_week} h/week × ${report.time_budget.weeks} weeks)

**MVP scope (core features)**
${list(rec.core_features)}

**Stretch features**
${list(rec.stretch_features)}

**Suggested milestones**
${rec.milestones.map((m, i) => `${i + 1}. **${esc(m.title)}** (~${m.estimated_hours}h): ${esc(m.description)}`).join("\n")}

**Portfolio deliverables**
${rec.portfolio_deliverables.map((d) => `- ${esc(d.deliverable)} — _verify:_ ${esc(d.how_to_verify)}`).join("\n")}

**Trade-offs**
${list(rec.tradeoffs)}

**Feasibility notes**
${list(rec.feasibility_warnings)}

${rubricDetails(rec)}
`;
}

/**
 * Plan section for one schema-v2 recommendation: time plan, first task, core scope and
 * boundaries, core milestones, completion criteria, then optional stretch work.
 */
export function renderPlanRecommendation(
  rec: Recommendation,
  report: Pick<StructuredReport, "gaps" | "time_budget"> & Partial<Pick<StructuredReport, "selection">>,
): string {
  const p = rec.plan;
  const tb = report.time_budget;
  const pct = Math.round(p.target_fraction * 100);
  const role = report.selection ? " — your selected project" : rec.rank === 1 ? " — start here" : " — alternative";
  const linked = rec.milestones.find((m) => m.id === rec.first_task.milestone_id);
  const stretchHours =
    p.stretch_estimated_hours === null ? "not estimated" : `~${formatHours(p.stretch_estimated_hours)}`;
  const targetLine = p.within_target
    ? `Core work is within the ${pct}% planning target (${formatHours(p.target_core_hours)} h).`
    : `⚠ Core work is **above** the ${pct}% planning target (${formatHours(p.target_core_hours)} h): little buffer for setbacks. Consider moving work to stretch.`;
  const milestones = rec.milestones
    .map((m, i) => {
      const marker = m.id === rec.first_task.milestone_id ? " ← first task is part of this milestone" : "";
      return `${i + 1}. **${esc(m.id)} · ${esc(m.title)}** (~${formatHours(m.estimated_hours)} h · ${m.work_types.join(", ")}): ${esc(m.description)}${marker}`;
    })
    .join("\n");
  const prereqs = rec.first_task.prerequisites.length ? esc(rec.first_task.prerequisites.join("; ")) : "none stated";
  return `### ${rec.rank}. ${esc(rec.title)}${role}

${esc(rec.summary)}

**Why this fits you.** ${esc(rec.why_recommended)}

- **Targets gaps:** ${esc(gapLines(rec, report.gaps).join("; "))}
- **Supported by jobs:** ${esc(rec.supporting_job_ids.join(", "))}
- **Matches interests:** ${rec.matched_interests.length ? esc(rec.matched_interests.join(", ")) : "—"}
- **Required technical skills:** ${esc(rec.technologies.join(", "))}
- **Difficulty:** ${rec.difficulty}

**Time plan** _(estimates are proposed by the model; code only checks that they add up)_

| | Hours |
|---|---:|
| Available (${formatHours(tb.hours_per_week)} h/week × ${formatHours(tb.weeks)} weeks) | ${formatHours(p.available_hours)} |
| Core work (sum of core milestones; includes the first task) | ${formatHours(p.core_hours)} |
| Buffer (available − core) | ${formatHours(p.buffer_hours)} (${p.buffer_percent}%) |
| Optional stretch (outside core and buffer) | ${stretchHours} |

${targetLine}

**First task** (~${formatHours(rec.first_task.estimated_hours)} h, part of ${esc(rec.first_task.milestone_id)}${linked ? ` “${esc(linked.title)}”` : ""})

${esc(rec.first_task.title)}

- **Done when:** ${esc(rec.first_task.done_when)}
- **Prerequisites:** ${prereqs}

**Core scope (included)**
${list(rec.core_features)}

**Not in the core**
${list(rec.scope_boundaries)}

**Core milestones**
${milestones}

**Core is done when** (deliverables)
${rec.portfolio_deliverables.map((d) => `- ${esc(d.deliverable)} — _verify:_ ${esc(d.how_to_verify)}`).join("\n")}

**Optional stretch** (not needed to finish the core; ${stretchHours} h, not counted in core or buffer)
${list(rec.stretch_features)}

**Trade-offs**
${list(rec.tradeoffs)}

**Feasibility notes**
${list(rec.feasibility_warnings)}

${rubricDetails(rec)}
`;
}

function renderRecommendationsSection(report: AnyStructuredReport): string {
  if (report.recommendations.length === 0) {
    return "## 5. Ranked project recommendations\n\n_No project passed validation. See rejected candidates below._";
  }
  if (report.schema_version === "1") {
    const legacy = report.recommendations.map((r) => renderLegacyRecommendation(r, report)).join("\n");
    return `## 5. Ranked project recommendations

> **Legacy report (schema v1).** Generated before ready-to-start plans. It has no first task, scope
> boundaries, buffer or separate stretch estimate, and none are inferred here. Its single hour estimate
> was not split into core work, buffer and stretch.

${legacy}`;
  }
  if (report.selection) {
    const sel = report.selection;
    const rec = report.recommendations[0]!;
    return `## 5. Your selected project — validated plan

You chose **“${esc(sel.concept_title)}”** from a provisional shortlist of ${sel.shortlist_concept_count} concept${sel.shortlist_concept_count === 1 ? "" : "s"}. Only this concept was planned in full. Its plan passed the planning checks below; it was **not** compared or ranked against the other concepts, which were not planned.

Begin with its first task (~${formatHours(rec.first_task.estimated_hours)} h): ${esc(rec.first_task.title)}

${renderPlanRecommendation(rec, report)}`;
  }
  const first = report.recommendations[0]!;
  const others = report.recommendations.length - 1;
  return `## 5. Recommended project plan

**Start with #1, “${esc(first.title)}”.** Begin with its first task (~${formatHours(first.first_task.estimated_hours)} h): ${esc(first.first_task.title)}
${others > 0 ? `\n#1 ranked highest on the rubric; the ${others} alternative${others > 1 ? "s" : ""} below ${others > 1 ? "are" : "is a"} reasonable substitute${others > 1 ? "s" : ""} if it doesn't suit you. ` : "\n"}Rankings are a planning aid, not a prediction of hiring outcomes.

${report.recommendations.map((r) => renderPlanRecommendation(r, report)).join("\n")}`;
}

export function renderStructuredMarkdown(report: AnyStructuredReport): string {
  const banner = [
    report.synthetic_input ? "> **Synthetic data.** This report was generated from synthetic test inputs." : "",
    report.mode === "mock" ? "> **Mock run.** Generated from recorded fixture responses, not a live model call." : "",
  ]
    .filter(Boolean)
    .join("\n>\n");

  const reqRows = report.job_analysis
    .map(
      (r) =>
        `| ${r.id} | ${cell(r.name)} | ${r.category.replace(/_/g, " ")} | ${r.requirement_type} | ${cell(r.supporting_job_ids.join(", "))} (${cell(r.coverage)}) | ${cell(r.evidence.map((e) => `${e.job_id}: “${e.excerpt}”`).join(" · "))} |`,
    )
    .join("\n");

  const capRows = report.capabilities
    .map(
      (c) =>
        `| ${cell(c.name)} | ${STATUS_LABEL[c.status]} | ${cell(c.profile_evidence.map((e) => `${e.source_name}: “${e.excerpt}”`).join(" · ") || "—")} |`,
    )
    .join("\n");

  const gapRows = report.gaps
    .map(
      (g) =>
        `| ${g.id} | ${cell(g.capability)} | ${g.classification.replace(/_/g, " ")} | ${g.priority} | ${g.confidence} | ${cell(g.relevant_job_ids.join(", "))} | ${cell(g.why_it_matters)} |`,
    )
    .join("\n");

  const rejected =
    report.rejected_candidates.length === 0
      ? "selection" in report && report.selection
        ? "_Not applicable: only the selected concept was planned. The other shortlisted concepts were not planned or evaluated._"
        : "_None._"
      : report.rejected_candidates.map((r) => `- **${esc(r.title)}** (${r.candidate_id}): ${esc(r.reasons.join("; "))}`).join("\n");

  return `# Project Recommendations — ${esc(report.profile_id)}

${banner}

## 1. Profile summary

- **Target roles:** ${esc(report.target_roles.join(", "))}
- **Time budget:** ${report.time_budget.hours_per_week} h/week × ${report.time_budget.weeks} weeks = ${report.time_budget.total_hours} hours
- **Self-reported experience band (heuristic):** ${report.experience_band}
- **Model:** ${esc(report.model)}

## 2. Target-role requirements (from the supplied job descriptions only)

Each excerpt is checked to appear in the job text. That does not by itself prove the excerpt supports the listed requirement.

| ID | Requirement | Category | Type | Jobs | Evidence |
|---|---|---|---|---|---|
${reqRows}

## 3. Existing strengths

These come from the user's own descriptions and have not been independently verified.

${list(report.profile_summary.strengths, "_No capability is described in the user's projects._")}

<details><summary>Capability status detail</summary>

| Capability | Status | Profile evidence |
|---|---|---|
${capRows}

</details>

## 4. Potential capability gaps

| ID | Capability | Classification | Priority | Confidence | Jobs | Why it matters |
|---|---|---|---|---|---|---|
${gapRows}

**Uncertainties**

${list(report.profile_summary.uncertainties)}

${renderRecommendationsSection(report)}

## 6. Candidates not recommended

${rejected}

## 7. Limitations and uncertainty

${list(report.limitations)}

${report.warnings.length ? `<details><summary>Processing warnings (${report.warnings.length})</summary>\n\n${list(report.warnings)}\n\n</details>\n` : ""}`;
}

export function renderBaselineMarkdown(report: BaselineReport): string {
  return `# Baseline Recommendations — ${esc(report.profile_id)}

> Generic single-prompt baseline (no gap analysis, no ranking pipeline).${report.synthetic_input ? " Synthetic test inputs." : ""}${report.mode === "mock" ? " **Mock run.**" : ""}

**Prompt:** ${esc(report.prompt_template)}

**Model:** ${esc(report.model)}

${report.recommendations
  .map(
    (r, i) => `## ${i + 1}. ${esc(r.title)}

${esc(r.summary)}

**Why:** ${esc(r.why_recommended)}

- **Jobs:** ${esc(r.supporting_job_ids.join(", ") || "—")}
- **Technologies:** ${esc(r.technologies.join(", "))}
- **Difficulty:** ${r.difficulty}
- **Estimated effort:** ~${r.estimated_hours} hours

**Core features**
${list(r.core_features)}

**Stretch features**
${list(r.stretch_features)}

**Milestones**
${list(r.milestones)}

**Portfolio deliverables**
${list(r.portfolio_deliverables)}

**Trade-offs**
${list(r.tradeoffs)}
`,
  )
  .join("\n")}`;
}

/** Neutral display shape used for blind evaluation, so both systems render identically. */
export interface BlindRecommendation {
  title: string;
  summary: string;
  why_recommended: string;
  supporting_job_ids: string[];
  technologies: string[];
  estimated_hours: number;
  difficulty: string;
  core_features: string[];
  stretch_features: string[];
  milestones: string[];
  portfolio_deliverables: string[];
  tradeoffs: string[];
  /** Present only for outputs that contain a plan (schema-v2 structured). Never fabricated for others. */
  time_plan?: string;
  first_task?: string;
  scope_boundaries?: string[];
}

export function renderBlindRecommendations(label: string, recs: BlindRecommendation[]): string {
  const body =
    recs.length === 0
      ? "_This output contains no recommendations._"
      : recs
          .map(
            (r, i) => `### ${label}${i + 1}. ${esc(r.title)}

${esc(r.summary)}

**Why recommended:** ${esc(r.why_recommended)}

- **Related job IDs:** ${esc(r.supporting_job_ids.join(", ") || "—")}
- **Technologies:** ${esc(r.technologies.join(", "))}
- **Difficulty:** ${r.difficulty}
- **Estimated effort:** ~${r.estimated_hours} hours${r.time_plan ? `\n- **Time plan:** ${esc(r.time_plan)}` : ""}
${r.first_task ? `\n**First task:** ${esc(r.first_task)}\n` : ""}
**Core features**
${list(r.core_features)}
${r.scope_boundaries ? `\n**Not in the core**\n${list(r.scope_boundaries)}\n` : ""}
**Stretch features**
${list(r.stretch_features)}

**Milestones**
${list(r.milestones)}

**Portfolio deliverables**
${list(r.portfolio_deliverables)}

**Trade-offs**
${list(r.tradeoffs)}
`,
          )
          .join("\n");
  return `## Output ${label}\n\n${body}`;
}

/** Saved shortlist (provisional concepts). States plainly that nothing here has been planned or checked. */
export function renderShortlistMarkdown(shortlist: Shortlist): string {
  const gapsById = new Map(shortlist.gaps.map((g) => [g.id, g]));
  const jobsById = new Map(shortlist.jobs.map((j) => [j.id, j]));
  const banner = [
    shortlist.synthetic_input ? "> **Synthetic data.** This shortlist was generated from synthetic test inputs." : "",
    shortlist.mode === "mock" ? "> **Mock run.** Generated from recorded fixture responses, not a live model call." : "",
  ]
    .filter(Boolean)
    .join("\n>\n");
  const concepts = shortlist.concepts
    .map((c) => {
      const ext = c.extends_existing_project.project_name
        ? `\n- **Extends your project:** ${esc(c.extends_existing_project.project_name)} — ${esc(c.extends_existing_project.additional_scope ?? "no additional scope stated")}`
        : "";
      const status = c.selectable ? "can be planned" : `cannot be planned: ${esc(c.blocking_reasons.join("; "))}`;
      return `### ${c.model_order}. ${esc(c.title)} _(provisional · ${status})_

${esc(c.description)}

- **Intended outcome:** ${esc(c.outcome)}
- **Skill areas:** ${esc(c.targeted_gap_ids.map((id) => gapsById.get(id)?.capability ?? id).join("; ") || "—")}
- **Supported by jobs:** ${esc(c.supporting_job_ids.map((id) => jobsById.get(id)?.title ?? id).join("; ") || "—")}
- **Likely technologies:** ${esc(c.technologies.join(", "))}
- **Expected difficulty:** ${c.difficulty}${ext}
- **Why it may fit:** ${esc(c.fit)}
- **Key trade-off:** ${esc(c.key_tradeoff)}
- **Important uncertainty:** ${esc(c.key_uncertainty)}
${c.advisories.length ? `- **May not pass the full planning checks:** ${esc(c.advisories.join(" "))}\n` : ""}`;
    })
    .join("\n");
  return `# Provisional project shortlist — ${esc(shortlist.profile_id)}

${banner}

> **Provisional.** ${esc(shortlist.ordering_note)} Choose one concept to have it planned in full and checked.

- **Target roles:** ${esc(shortlist.target_roles.join(", "))}
- **Time budget:** ${shortlist.time_budget.hours_per_week} h/week × ${shortlist.time_budget.weeks} weeks = ${shortlist.time_budget.total_hours} hours
- **Model:** ${esc(shortlist.model)}

## Concepts

${concepts || "_No concepts were generated._"}

## Limitations

${list(shortlist.limitations)}

${shortlist.warnings.length ? `<details><summary>Processing warnings (${shortlist.warnings.length})</summary>\n\n${list(shortlist.warnings)}\n\n</details>\n` : ""}`;
}
