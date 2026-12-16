// Read-only rendering helpers for one recommendation in a saved structured report.
// They never change the report, never call the network, and return HTML in which every
// report- or user-derived string is escaped. Only fixed tags and class names are emitted.

export function escapeHtml(value) {
  return String(value ?? "").replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
  );
}

/** Capability statuses as stored in the report. Self-reported experience is never "verified". */
export const CAPABILITY_STATUS_LABELS = {
  demonstrated_from_user_description: "Described in your résumé (self-reported, not independently verified)",
  claimed_only: "Listed as a skill; no project in your résumé describes using it",
  not_evidenced: "Not evidenced in the supplied résumé",
  unknown: "Unclear from the supplied résumé",
};

/** Gap classifications as stored in the report. */
export const GAP_CLASSIFICATION_LABELS = {
  not_evidenced: "Not evidenced in the supplied résumé",
  claimed_only: "Listed as a skill, without a described project",
  partially_demonstrated: "Partly described in your résumé",
  unknown: "Unclear from the supplied résumé",
};

const REQUIREMENT_ORIGIN_LABELS = {
  explicit: "stated in the job description",
  inferred: "inferred from the job description",
};

export const EVIDENCE_UNAVAILABLE = "Supporting evidence is unavailable in this saved report.";
export const EVIDENCE_PARTIAL = "Only part of the evidence can be shown.";
export const EVIDENCE_BROKEN_LINKS = "Some links in this saved report point to entries that are missing.";
export const EVIDENCE_UNMATCHED_JOB_QUOTES =
  "Some job requirements have no quotation consistently linked to the job descriptions this suggestion cites, so they are left out.";
export const EVIDENCE_OTHER_JOBS = "Requirements that come only from job descriptions this suggestion doesn’t cite are left out.";
export const EVIDENCE_NO_CITED_JOBS = "This suggestion doesn’t record which of your supplied job descriptions support it.";
export const EVIDENCE_NO_RESUME_LINK = "No résumé evidence is linked to these job requirements in this saved report.";
export const EVIDENCE_NO_RESUME_QUOTE = "No résumé quotation is recorded for this.";

const asArray = (v) => (Array.isArray(v) ? v : []);
const isText = (v) => typeof v === "string" && v.trim() !== "";
const norm = (s) => s.replace(/\s+/g, " ").trim().toLowerCase();
const own = (table, key) => (typeof key === "string" && Object.hasOwn(table, key) ? table[key] : null);

/**
 * Deliverables of one recommendation. Accepts the plan-v1 shape ({deliverable, how_to_verify})
 * and plain strings; skips entries without deliverable text.
 */
export function deliverablesOf(rec) {
  const out = [];
  for (const d of asArray(rec?.portfolio_deliverables)) {
    if (isText(d)) out.push({ deliverable: d, howToVerify: null });
    else if (d && isText(d.deliverable)) out.push({ deliverable: d.deliverable, howToVerify: isText(d.how_to_verify) ? d.how_to_verify : null });
  }
  return out;
}

export function renderDeliverables(rec) {
  const items = deliverablesOf(rec);
  if (items.length === 0) return "";
  return (
    "<h4>What you’ll have to show</h4>" +
    '<p class="help">Suggested completion criteria for the core project. This app has not verified that these deliverables are complete.</p>' +
    '<ul class="deliverables">' +
    items
      .map(
        (d) =>
          '<li><p><span class="deliverable-label">What you’ll have:</span> ' +
          escapeHtml(d.deliverable) +
          "</p>" +
          (d.howToVerify
            ? '<p><span class="deliverable-label">How to check it works:</span> ' + escapeHtml(d.howToVerify) + "</p>"
            : "") +
          "</li>",
      )
      .join("") +
    "</ul>"
  );
}

const textSet = (v) => new Set(asArray(v).filter(isText));

/**
 * Evidence linked to one recommendation, resolved only through explicit stored references:
 *   recommendation.targeted_gap_ids   -> gaps[].id
 *   gap.requirement_ids               -> job_analysis[].id
 *   recommendation.supporting_job_ids -> the jobs this suggestion cites ("cited jobs")
 *   requirement id                    -> capabilities[].requirement_ids  (profile excerpts + status)
 *
 * Scoping: within a targeted gap, a requirement is eligible only for cited jobs that every stored
 * reference agrees on: the requirement's supporting_job_ids, a job quotation in its evidence, and
 * the gap's relevant_job_ids. Only quotations from those agreeing jobs are shown. A requirement
 * whose references name a cited job but disagree is left out and reported as a partial state; one
 * that only concerns uncited jobs is left out as out of scope. Capabilities are reached only
 * through eligible requirements. Gap-level generated notes cannot be scoped to jobs and are not
 * used. Nothing is substituted for a missing or excluded link; nothing is matched by name.
 *
 * status: "available" (usable evidence, no broken or inconsistent links), "partial" (usable
 * evidence plus broken or inconsistent links) or "unavailable" (no usable evidence).
 */
export function resolveEvidence(report, rec) {
  const gapsById = new Map();
  for (const g of asArray(report?.gaps)) if (g && isText(g.id) && !gapsById.has(g.id)) gapsById.set(g.id, g);
  const reqsById = new Map();
  for (const q of asArray(report?.job_analysis)) if (q && isText(q.id) && !reqsById.has(q.id)) reqsById.set(q.id, q);
  const capabilities = asArray(report?.capabilities).filter((c) => c && typeof c === "object");
  const citedJobs = textSet(rec?.supporting_job_ids);

  const shownReqs = new Set();
  const shownCaps = new Set();
  const shownJobExcerpts = new Set();
  const shownResumeExcerpts = new Set();
  const missingGaps = new Set();
  const missingRequirements = new Set();
  const eligibleRequirements = new Set();
  const inconsistentRequirements = new Set();
  const otherJobRequirements = new Set();
  const areas = [];

  for (const gapId of textSet(rec?.targeted_gap_ids)) {
    const gap = gapsById.get(gapId);
    if (!gap) {
      missingGaps.add(gapId);
      continue;
    }
    const gapJobs = textSet(gap.relevant_job_ids);
    const area = {
      label: isText(gap.capability) ? gap.capability : "A targeted skill area",
      classificationLabel: own(GAP_CLASSIFICATION_LABELS, gap.classification),
      confidence: own({ low: "low", medium: "medium", high: "high" }, gap.confidence),
      requirements: [],
      requirementsShownAbove: [],
      capabilities: [],
      capabilitiesShownAbove: [],
    };
    const areaReqIds = new Set();
    for (const reqId of textSet(gap.requirement_ids)) {
      const req = reqsById.get(reqId);
      if (!req) {
        missingRequirements.add(reqId);
        continue;
      }
      const reqJobs = textSet(req.supporting_job_ids);
      const quotes = asArray(req.evidence).filter((e) => e && isText(e.excerpt) && isText(e.job_id));
      const quotedJobs = new Set(quotes.map((e) => e.job_id));
      const agreeing = new Set([...citedJobs].filter((j) => reqJobs.has(j) && quotedJobs.has(j) && gapJobs.has(j)));
      const namesCitedJob = [...citedJobs].some((j) => reqJobs.has(j) || quotedJobs.has(j));
      const fullyConsistent = [...citedJobs].every((j) => agreeing.has(j) || (!reqJobs.has(j) && !quotedJobs.has(j)));
      if (!fullyConsistent) inconsistentRequirements.add(reqId);
      if (agreeing.size === 0) {
        if (!namesCitedJob) otherJobRequirements.add(reqId);
        continue;
      }
      eligibleRequirements.add(reqId);
      areaReqIds.add(reqId);
      const name = isText(req.name) ? req.name : "A job requirement";
      if (shownReqs.has(reqId)) {
        area.requirementsShownAbove.push(name);
        continue;
      }
      shownReqs.add(reqId);
      const excerpts = [];
      for (const e of quotes.filter((q) => agreeing.has(q.job_id))) {
        const key = `${e.job_id}\u0000${norm(e.excerpt)}`;
        if (shownJobExcerpts.has(key)) continue;
        shownJobExcerpts.add(key);
        excerpts.push({ jobId: e.job_id, text: e.excerpt });
      }
      area.requirements.push({
        name,
        origin: own(REQUIREMENT_ORIGIN_LABELS, req.requirement_type),
        excerpts,
        excerptsShownAbove: excerpts.length === 0,
      });
    }
    if (areaReqIds.size === 0) continue; // a classification alone is not evidence
    for (const [index, cap] of capabilities.entries()) {
      if (!asArray(cap.requirement_ids).some((id) => areaReqIds.has(id))) continue;
      const name = isText(cap.name) ? cap.name : "A related capability";
      if (shownCaps.has(index)) {
        area.capabilitiesShownAbove.push(name);
        continue;
      }
      shownCaps.add(index);
      const excerpts = [];
      let excerptsShownAbove = false;
      for (const ev of asArray(cap.profile_evidence)) {
        if (!ev || !isText(ev.excerpt) || (ev.source !== "project" && ev.source !== "skill" && ev.source !== "employment")) continue;
        const work = ev.source === "employment";
        // Work evidence: shown by its display label; identified by its entry ref, so entries that read the same stay apart.
        const sourceName = work && isText(ev.source_label) ? ev.source_label : isText(ev.source_name) ? ev.source_name : null;
        const identity = work && isText(ev.work_ref) ? ev.work_ref : (sourceName ?? "");
        const key = `${ev.source}\u0000${norm(identity)}\u0000${norm(ev.excerpt)}`;
        if (shownResumeExcerpts.has(key)) {
          excerptsShownAbove = true;
          continue;
        }
        shownResumeExcerpts.add(key);
        excerpts.push({
          source: ev.source,
          sourceName,
          text: ev.excerpt,
          ...(work
            ? {
                qualifier: ev.qualifier === "planned" || ev.qualifier === "uncertain" ? ev.qualifier : "performed",
                // A performed passage about related work (training, a plan) does not show this capability.
                notShown: ev.shows_capability === false,
                // Reports written before entry refs existed cannot say which entry a label meant.
                entryUnrecorded: !isText(ev.work_ref),
              }
            : {}),
        });
      }
      area.capabilities.push({
        name,
        statusLabel: own(CAPABILITY_STATUS_LABELS, cap.status) ?? "Evidence status not recorded",
        excerpts,
        excerptsShownAbove: excerpts.length === 0 && excerptsShownAbove,
        note: isText(cap.note) ? cap.note : null,
      });
    }
    areas.push(area);
  }
  for (const id of eligibleRequirements) otherJobRequirements.delete(id);
  const broken = missingGaps.size + missingRequirements.size + inconsistentRequirements.size > 0;
  return {
    status: areas.length === 0 ? "unavailable" : broken ? "partial" : "available",
    areas,
    citedJobCount: citedJobs.size,
    missingGaps: missingGaps.size,
    missingRequirements: missingRequirements.size,
    inconsistentRequirements: inconsistentRequirements.size,
    otherJobRequirements: otherJobRequirements.size,
  };
}

function jobSourceLabel(jobId, jobLabels) {
  const title = jobLabels && Object.hasOwn(jobLabels, jobId) && isText(jobLabels[jobId]) ? jobLabels[jobId] : null;
  return title ? `Supplied job description: ${title}` : `Supplied job description (${jobId})`;
}

function quote(text, source) {
  return "<figure><blockquote><p>“" + escapeHtml(text) + "”</p></blockquote><figcaption>" + escapeHtml(source) + "</figcaption></figure>";
}

function workCaption(e) {
  const where = e.sourceName ? `your work experience “${e.sourceName}”` : "your work experience";
  const caption =
    e.qualifier === "planned"
      ? `Your résumé describes this as planned or intended work in ${where}, not completed work`
      : e.qualifier === "uncertain"
        ? `Your résumé mentions this in ${where}; whether this work was done is unclear from the text`
        : e.notShown
          ? `Your résumé describes this in ${where}, but it reports related work, not this capability being carried out`
          : `Your résumé describes this in ${where}`;
  return e.entryUnrecorded ? `${caption} (this older report did not record which work entry)` : caption;
}

function renderArea(area, jobLabels) {
  let html = '<section class="evidence-area"><h5>' + escapeHtml(area.label) + "</h5>";
  html += "<h6>Relevant job context</h6><ul>";
  for (const r of area.requirements) {
    html += '<li><span class="evidence-name">' + escapeHtml(r.name) + "</span>" + (r.origin ? " (" + escapeHtml(r.origin) + ")" : "");
    if (r.excerpts.length) html += r.excerpts.map((e) => quote(e.text, jobSourceLabel(e.jobId, jobLabels))).join("");
    else if (r.excerptsShownAbove) html += '<p class="help">Its job excerpt is quoted above.</p>';
    html += "</li>";
  }
  for (const name of area.requirementsShownAbove) html += '<li><span class="evidence-name">' + escapeHtml(name) + "</span> (shown above)</li>";
  html += "</ul><h6>What the supplied résumé shows</h6>";
  if (area.capabilities.length || area.capabilitiesShownAbove.length) {
    html += "<ul>";
    for (const c of area.capabilities) {
      html += '<li><span class="evidence-name">' + escapeHtml(c.name) + ":</span> " + escapeHtml(c.statusLabel);
      html += c.excerpts
        .map((e) =>
          quote(
            e.text,
            e.source === "project"
              ? e.sourceName
                ? `Your résumé describes this in the project “${e.sourceName}”`
                : "Your résumé describes this in a project"
              : e.source === "employment"
                ? workCaption(e)
                : "Listed among your skills",
          ),
        )
        .join("");
      if (c.excerptsShownAbove) html += '<p class="help">Its résumé excerpt is quoted above.</p>';
      else if (c.excerpts.length === 0) html += '<p class="help">' + escapeHtml(EVIDENCE_NO_RESUME_QUOTE) + "</p>";
      if (c.note) html += '<p class="evidence-note">Analysis note (generated, not a quotation): ' + escapeHtml(c.note) + "</p>";
      html += "</li>";
    }
    for (const name of area.capabilitiesShownAbove) html += '<li><span class="evidence-name">' + escapeHtml(name) + "</span> (shown above)</li>";
    html += "</ul>";
  } else {
    html += '<p class="help">' + escapeHtml(EVIDENCE_NO_RESUME_LINK) + "</p>";
  }
  if (area.classificationLabel)
    html +=
      '<p class="evidence-note">Generated assessment of your résumé for this area (not evidence by itself): ' +
      escapeHtml(area.classificationLabel) +
      (area.confidence ? " · analysis confidence " + escapeHtml(area.confidence) : "") +
      "</p>";
  return html + "</section>";
}

const help = (text) => '<p class="help">' + escapeHtml(text) + "</p>";

/** Expandable "evidence behind this suggestion" section for one recommendation. */
export function renderEvidence(report, rec, options = {}) {
  const ev = resolveEvidence(report, rec);
  let html = '<details class="evidence"><summary>The evidence behind this suggestion</summary>';
  const brokenLinks = ev.missingGaps + ev.missingRequirements > 0;
  const unmatched = ev.inconsistentRequirements > 0;
  if (ev.status === "unavailable") {
    html += help(EVIDENCE_UNAVAILABLE);
    if (ev.citedJobCount === 0) html += help(EVIDENCE_NO_CITED_JOBS);
    else {
      if (brokenLinks) html += help(EVIDENCE_BROKEN_LINKS);
      if (unmatched) html += help(EVIDENCE_UNMATCHED_JOB_QUOTES);
      if (ev.otherJobRequirements > 0) html += help(EVIDENCE_OTHER_JOBS);
    }
    return html + "</details>";
  }
  html +=
    '<p class="help">Quotations are copied from the job descriptions and résumé you supplied. Résumé quotations are related, self-reported context that the analysis linked to these requirements; finding them there does not verify ability or show that each quotation supports each requirement. Job requirements are relevant context for each skill area this project targets; the project does not necessarily cover every one.</p>';
  if (ev.status === "partial")
    html +=
      '<p class="evidence-notice"><strong>' +
      escapeHtml(EVIDENCE_PARTIAL) +
      "</strong>" +
      (brokenLinks ? " " + escapeHtml(EVIDENCE_BROKEN_LINKS) : "") +
      (unmatched ? " " + escapeHtml(EVIDENCE_UNMATCHED_JOB_QUOTES) : "") +
      "</p>";
  if (ev.otherJobRequirements > 0) html += help(EVIDENCE_OTHER_JOBS);
  return html + ev.areas.map((a) => renderArea(a, options.jobLabels)).join("") + "</details>";
}

/* ------------------------------------------------------------------------------------------
 * Profile summary ("What you bring" / "Skills to develop"), rendered from the report's structured
 * capabilities and gaps. Internal ids ("req-3", "gap-7") are removed from what the reader sees, job ids
 * become job titles, and the self-reported caveat is stated once instead of on every line. Reports
 * without structured data fall back to their stored summary strings, with ids removed.
 * ---------------------------------------------------------------------------------------- */

export const PROFILE_STRENGTHS_NOTE =
  "From the projects and work experience described in your résumé. These are your own descriptions, not independently verified.";
export const PROFILE_GAPS_NOTE = "Skills the job descriptions ask for that your résumé doesn’t yet show, most important first.";

/** Short badges for gap classifications (the full wording is GAP_CLASSIFICATION_LABELS). */
export const GAP_BADGES = {
  not_evidenced: "Not in your résumé",
  claimed_only: "Listed as a skill only",
  partially_demonstrated: "Partly shown",
  unknown: "Unclear",
};
const PRIORITY_HEADINGS = { high: "High priority", medium: "Medium priority", low: "Low priority" };
const PRIORITY_ORDER = ["high", "medium", "low"];
const ID_GROUP = /\s*\(\s*(?:req|gap)-\d+(?:\s*[,;/&]\s*(?:and\s+)?(?:req|gap)-\d+)*\s*\)/gi;
const LEADING_GAP_ID = /^\s*gap-\d+\s*:\s*/i;

/** Removes internal requirement/gap ids from display text and replaces job ids with job titles. */
export function readableText(text, jobLabels) {
  let out = String(text ?? "").replace(LEADING_GAP_ID, "").replace(ID_GROUP, "");
  if (jobLabels && typeof jobLabels === "object") {
    const ids = Object.keys(jobLabels).filter((id) => isText(id) && isText(jobLabels[id]));
    ids.sort((a, b) => b.length - a.length);
    for (const id of ids) out = out.split(id).join(jobLabels[id]);
  }
  return out.replace(/\s{2,}/g, " ").trim();
}

function strengthsOf(report) {
  const caps = asArray(report?.capabilities).filter(
    (c) => c && typeof c === "object" && c.status === "demonstrated_from_user_description" && isText(c.name),
  );
  return caps.map((c) => {
    const projects = [];
    for (const e of asArray(c.profile_evidence)) {
      if (!e || !isText(e.source_name)) continue;
      // Work entries are labelled as such, so employment stays distinguishable from personal projects.
      // Only performed work counts as a strength; planned or uncertain passages are shown with the evidence instead.
      const performedWork =
        e.source === "employment" && (e.qualifier === undefined || e.qualifier === "performed") && e.shows_capability !== false;
      const where =
        e.source === "project" ? e.source_name : performedWork ? `Work: ${isText(e.source_label) ? e.source_label : e.source_name}` : null;
      if (where && !projects.includes(where)) projects.push(where);
    }
    return { name: c.name, projects };
  });
}

function gapsOf(report) {
  return asArray(report?.gaps)
    .filter((g) => g && typeof g === "object" && isText(g.capability))
    .map((g) => ({
      name: g.capability,
      classification: isText(g.classification) ? g.classification : null,
      priority: PRIORITY_ORDER.includes(g.priority) ? g.priority : null,
      confidence: isText(g.confidence) ? g.confidence : null,
      jobIds: asArray(g.relevant_job_ids).filter(isText),
      why: isText(g.why_it_matters) ? g.why_it_matters : null,
    }));
}

function plainList(items, jobLabels) {
  const texts = asArray(items).filter(isText).map((t) => readableText(t, jobLabels)).filter(isText);
  return texts.length ? "<ul>" + texts.map((t) => "<li>" + escapeHtml(t) + "</li>").join("") + "</ul>" : "<p class=\"help\">None recorded.</p>";
}

function jobTitle(jobId, jobLabels) {
  return jobLabels && Object.hasOwn(jobLabels, jobId) && isText(jobLabels[jobId]) ? jobLabels[jobId] : jobId;
}

export function renderStrengths(report, options = {}) {
  const strengths = strengthsOf(report);
  if (strengths.length === 0) return plainList(report?.profile_summary?.strengths, options.jobLabels);
  return (
    '<p class="help">' +
    escapeHtml(PROFILE_STRENGTHS_NOTE) +
    '</p><ul class="profile-list">' +
    strengths
      .map(
        (s) =>
          '<li><span class="profile-name">' +
          escapeHtml(readableText(s.name, options.jobLabels)) +
          "</span>" +
          (s.projects.length
            ? '<span class="profile-meta">Shown in: ' + s.projects.map(escapeHtml).join(" · ") + "</span>"
            : "") +
          "</li>",
      )
      .join("") +
    "</ul>"
  );
}

export function renderGaps(report, options = {}) {
  const gaps = gapsOf(report);
  if (gaps.length === 0) return plainList(report?.profile_summary?.potential_gaps, options.jobLabels);
  const groups = [...PRIORITY_ORDER, null]
    .map((p) => ({ priority: p, items: gaps.filter((g) => g.priority === p) }))
    .filter((grp) => grp.items.length > 0);
  // "Asked for in" only distinguishes anything when the gaps span more than one job description.
  const showJobs = new Set(gaps.flatMap((g) => g.jobIds)).size > 1;
  const sentence = (t) => (/[.!?…)"”’]$/.test(t) ? t : t + ".");
  let html = '<p class="help">' + escapeHtml(PROFILE_GAPS_NOTE) + "</p>";
  for (const grp of groups) {
    html +=
      '<h5 class="profile-group">' +
      escapeHtml(grp.priority ? PRIORITY_HEADINGS[grp.priority] : "Other") +
      '</h5><ul class="profile-list">';
    for (const g of grp.items) {
      const badge = own(GAP_BADGES, g.classification);
      const jobs = [...new Set(g.jobIds.map((id) => jobTitle(id, options.jobLabels)))];
      const meta = [];
      if (showJobs && jobs.length) meta.push("Asked for in: " + jobs.join(" · "));
      if (g.confidence) meta.push(g.confidence + " confidence");
      html +=
        '<li><span class="profile-name">' +
        escapeHtml(readableText(g.name, options.jobLabels)) +
        "</span>" +
        (badge
          ? ' <span class="profile-badge profile-badge-' + escapeHtml(g.classification) + '">' + escapeHtml(badge) + "</span>"
          : "") +
        (meta.length ? '<span class="profile-meta">' + escapeHtml(meta.join(" · ")) + "</span>" : "") +
        (g.why && isText(readableText(g.why, options.jobLabels))
          ? '<span class="profile-why">' + escapeHtml(sentence(readableText(g.why, options.jobLabels))) + "</span>"
          : "") +
        "</li>";
    }
    html += "</ul>";
  }
  return html;
}

export function renderUncertainties(report, options = {}) {
  return plainList(report?.profile_summary?.uncertainties, options.jobLabels);
}
