// Read-only rendering helpers for the provisional shortlist and for a selected plan's failure.
// They never change their inputs, never call the network, and return HTML in which every
// model- or user-derived string is escaped. Only fixed tags, class names and data attributes are emitted.
import { escapeHtml } from "./report-view.mjs";

export const SHORTLIST_HEADING = "Pick one idea to plan in full.";
export const SHORTLIST_EXPLANATION =
  "These are early project ideas, not plans. Nothing here has been estimated, scored or checked yet. Choose one idea and its full plan — milestones, time buffer and a first task — is generated and checked against the planning rules.";
export const STALE_SHORTLIST =
  "Your inputs changed after this shortlist was created. Create a new shortlist to plan with the new inputs.";
export const ADVISORY_HEADING = "May not pass the full planning checks";
export const PLAN_FAILURE_HEADING = "This idea didn’t pass the planning checks";
export const PLAN_FAILURE_EXPLANATION =
  "No plan is shown for it. You can choose another idea from the same shortlist (it shares this shortlist’s AI-call and spending limits) or create a new shortlist.";

const isText = (v) => typeof v === "string" && v.trim() !== "";
const asArray = (v) => (Array.isArray(v) ? v : []);

function allowanceLine(allowance, mode) {
  if (mode === "mock") return "Saved test responses are replayed for this shortlist; no AI calls are made.";
  if (!allowance || typeof allowance !== "object") return "";
  const calls = Number.isFinite(allowance.calls_used) && Number.isFinite(allowance.max_calls)
    ? `AI calls used for this shortlist so far: ${allowance.calls_used} of ${allowance.max_calls}.`
    : "";
  const cost =
    Number.isFinite(allowance.estimated_cost_usd) && Number.isFinite(allowance.max_cost_usd)
      ? ` Estimated spend: about US$${allowance.estimated_cost_usd.toFixed(4)} of the US$${allowance.max_cost_usd} limit.`
      : "";
  return (
    "Planning one idea makes one more AI request, usually a few minutes. It counts against the same limits as this shortlist; the limits are not reset. " +
    calls +
    cost
  );
}

/**
 * @param shortlist the server's shortlist object (stage "shortlist")
 * @param options {sample, offline, stale, allowance, mode, plannedConceptIds}
 */
export function renderShortlist(shortlist, options = {}) {
  const gaps = new Map(asArray(shortlist?.gaps).filter((g) => g && isText(g.id)).map((g) => [g.id, g]));
  const jobs = new Map(asArray(shortlist?.jobs).filter((j) => j && isText(j.id)).map((j) => [j.id, j]));
  const concepts = asArray(shortlist?.concepts).filter((c) => c && typeof c === "object");
  const planned = new Set(asArray(options.plannedConceptIds));
  const tb = shortlist?.time_budget ?? {};
  // Job ids in prose (e.g. "job-001") are shown as the snapshot's job titles, then escaped.
  const titled = [...jobs.values()].filter((j) => isText(j.title)).sort((a, b) => b.id.length - a.id.length);
  const prose = (text) => {
    let out = String(text ?? "");
    for (const j of titled) out = out.split(j.id).join(j.title);
    return escapeHtml(out);
  };
  const eyebrow = options.sample
    ? "SAMPLE SHORTLIST · SYNTHETIC PROFILE"
    : options.offline
      ? "OFFLINE FLOW CHECK · SAVED FIXTURES"
      : "PROVISIONAL SHORTLIST";
  let html =
    '<div class="report-top"><p class="eyebrow">' +
    eyebrow +
    "</p><h2>" +
    escapeHtml(SHORTLIST_HEADING) +
    "</h2><p>" +
    escapeHtml(
      options.sample
        ? "This example uses a fixed synthetic student profile. It is not an analysis of your résumé. " + SHORTLIST_EXPLANATION
        : SHORTLIST_EXPLANATION,
    ) +
    '</p><div class="report-tags"><span>' +
    escapeHtml(tb.hours_per_week) +
    " hours / week</span><span>" +
    escapeHtml(tb.weeks) +
    " weeks</span><span>" +
    concepts.length +
    (concepts.length === 1 ? " idea" : " ideas") +
    "</span></div></div>";
  if (options.stale) html += '<div class="concept-stale" role="status">' + escapeHtml(STALE_SHORTLIST) + "</div>";
  if (isText(shortlist?.ordering_note)) html += '<p class="shortlist-note">' + escapeHtml(shortlist.ordering_note) + "</p>";
  if (concepts.length === 0) {
    html +=
      '<div class="card"><h3>No project ideas this time</h3><p>No idea could be linked to a skill gap in the supplied job descriptions. Review your target role and job description before trying again.</p></div>';
  }
  if (concepts.length > 0) html += '<div class="concept-grid">';
  for (const [i, c] of concepts.entries()) {
    const selectable = c.selectable === true;
    html +=
      '<article class="card concept' +
      (selectable ? "" : " concept-blocked") +
      '"><p class="eyebrow">IDEA ' +
      String(i + 1).padStart(2, "0") +
      " · PROVISIONAL" +
      (isText(c.difficulty) ? " · expected " + escapeHtml(c.difficulty) : "") +
      "</p><h3>" +
      escapeHtml(c.title) +
      "</h3><p>" +
      prose(c.description) +
      "</p>";
    if (isText(c.outcome)) html += '<p class="concept-outcome"><strong>What you’d have at the end:</strong> ' + prose(c.outcome) + "</p>";
    html += "<div>" + asArray(c.technologies).map((t) => '<span class="tag">' + escapeHtml(t) + "</span>").join("") + "</div>";
    html += '<dl class="concept-facts">';
    const areas = asArray(c.targeted_gap_ids).map((id) => gaps.get(id)?.capability ?? "A skill area");
    if (areas.length) html += "<dt>Skill areas it targets</dt><dd>" + escapeHtml(areas.join("; ")) + "</dd>";
    const jobLabels = asArray(c.supporting_job_ids).map((id) => jobs.get(id)?.title ?? "A supplied job description");
    if (jobLabels.length) html += "<dt>Job descriptions it draws on</dt><dd>" + escapeHtml(jobLabels.join("; ")) + "</dd>";
    const ext = c.extends_existing_project;
    if (ext && isText(ext.project_name)) {
      html +=
        "<dt>Builds on your project</dt><dd>" +
        escapeHtml(ext.project_name) +
        (isText(ext.additional_scope) ? " — adds: " + escapeHtml(ext.additional_scope) : "") +
        "</dd>";
    }
    if (isText(c.fit)) html += "<dt>Why it may fit</dt><dd>" + prose(c.fit) + "</dd>";
    if (isText(c.key_tradeoff)) html += "<dt>Key trade-off</dt><dd>" + prose(c.key_tradeoff) + "</dd>";
    if (isText(c.key_uncertainty)) html += "<dt>Main uncertainty</dt><dd>" + prose(c.key_uncertainty) + "</dd>";
    html += "</dl>";
    const advisories = asArray(c.advisories).filter(isText);
    if (advisories.length) {
      html +=
        '<div class="concept-advisory"><strong>' +
        escapeHtml(ADVISORY_HEADING) +
        "</strong><ul>" +
        advisories.map((a) => "<li>" + prose(a) + "</li>").join("") +
        "</ul></div>";
    }
    if (!selectable) {
      const reasons = asArray(c.blocking_reasons).filter(isText);
      html +=
        '<p class="concept-blocked-note">This idea can’t be planned' +
        (reasons.length ? ": " + prose(reasons.join("; ")) : "") +
        ".</p>";
    } else {
      const id = escapeHtml(c.concept_id);
      const already = planned.has(c.concept_id);
      html +=
        '<button type="button" class="' +
        (already ? "secondary" : "primary") +
        ' plan-concept" data-concept-id="' +
        id +
        '"' +
        (options.stale ? " disabled" : "") +
        ">" +
        (already ? "View this idea’s result" : "Plan this project") +
        ' <span aria-hidden="true">↗</span></button>';
    }
    html += "</article>";
  }
  if (concepts.length > 0) html += "</div>";
  const line = allowanceLine(options.allowance, options.mode);
  if (line) html += '<p class="help shortlist-allowance">' + escapeHtml(line) + "</p>";
  return html;
}

/** Honest failure view for a selected idea whose full plan did not pass the checks. Never shows plan content. */
export function renderPlanFailure(result) {
  const reasons = asArray(result?.reasons).filter(isText);
  return (
    '<div class="card plan-failure" role="alert"><p class="eyebrow">SELECTED IDEA · NOT PLANNED</p><h2>' +
    escapeHtml(PLAN_FAILURE_HEADING) +
    "</h2>" +
    (isText(result?.title) ? "<p><strong>" + escapeHtml(result.title) + "</strong></p>" : "") +
    "<ul>" +
    (reasons.length ? reasons.map((r) => "<li>" + escapeHtml(r) + "</li>").join("") : "<li>No reason was recorded.</li>") +
    "</ul><p>" +
    escapeHtml(PLAN_FAILURE_EXPLANATION) +
    "</p></div>"
  );
}
