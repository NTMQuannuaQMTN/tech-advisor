import type {
  BaselineReport,
  Recommendation,
  StructuredReport,
} from "../schemas/recommendation.ts";
import { CRITERIA } from "../schemas/recommendation.ts";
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

function renderRecommendation(rec: Recommendation, report: StructuredReport): string {
  const gapsById = new Map(report.gaps.map((g) => [g.id, g]));
  const gapLines = rec.targeted_gap_ids.map((id) => {
    const g = gapsById.get(id);
    return g ? `${id}: ${g.capability}` : id;
  });
  const scoreRows = CRITERIA.map((c) => {
    const adj = rec.score_adjustments.find((a) => a.criterion === c);
    const note = adj ? `lowered from ${adj.from}: ${adj.reason}` : "";
    return `| ${c} | ${WEIGHTS[c]}% | ${rec.scores[c]} | ${cell(note)} |`;
  }).join("\n");
  return `### ${rec.rank}. ${esc(rec.title)}

${esc(rec.summary)}

**Why this fits you.** ${esc(rec.why_recommended)}

- **Targets gaps:** ${esc(gapLines.join("; "))}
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

<details><summary>Rubric scores (weighted ${rec.weighted_score} / 5 — a relative ranking aid, not a measure of employability)</summary>

| Criterion | Weight | Score | Adjustment |
|---|---:|---:|---|
${scoreRows}

${esc(rec.score_rationale)}

</details>
`;
}

export function renderStructuredMarkdown(report: StructuredReport): string {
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

  const recs =
    report.recommendations.length === 0
      ? "_No project passed validation. See rejected candidates below._"
      : report.recommendations.map((r) => renderRecommendation(r, report)).join("\n");

  const rejected =
    report.rejected_candidates.length === 0
      ? "_None._"
      : report.rejected_candidates.map((r) => `- **${esc(r.title)}** (${r.candidate_id}): ${esc(r.reasons.join("; "))}`).join("\n");

  return `# Project Recommendations — ${esc(report.profile_id)}

${banner}

## 1. Profile summary

- **Target roles:** ${esc(report.target_roles.join(", "))}
- **Time budget:** ${report.time_budget.hours_per_week} h/week × ${report.time_budget.weeks} weeks = ${report.time_budget.total_hours} hours
- **Self-reported experience band (heuristic):** ${report.experience_band}
- **Model:** ${esc(report.model)}

## 2. Target-role requirements (from the supplied job descriptions only)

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

## 5. Ranked project recommendations

${recs}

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
          .join("\n");
  return `## Output ${label}\n\n${body}`;
}
