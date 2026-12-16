import { describeRunProgress } from '/progress.mjs';
import {
  validateResumeFile,
  draftResume,
  buildIntakeRequest,
  MAX_PROJECTS,
  MAX_SKILLS,
  MAX_PROJECT_DESCRIPTION_CHARS,
  MAX_WORK_ENTRIES,
  MAX_WORK_DESCRIPTION_CHARS,
  projectTextSize,
  workTextSize,
} from "/intake.mjs";
import { renderDeliverables, renderEvidence, renderGaps, renderStrengths, renderUncertainties } from "/report-view.mjs";
import { renderShortlist, renderPlanFailure, STALE_SHORTLIST } from "/shortlist-view.mjs";
const $ = (id) => document.getElementById(id);
const state = {
  config: null,
  examples: null,
  busy: false,
  reading: false,
  revision: 0,
  report: null,
  markdown: null,
  sample: false,
  jobLabels: {},
  poll: null,
  clock: null,
  // Current shortlist workflow. Authoritative context (inputs, analysis, limits) stays on the server;
  // this only holds what is needed to display it and to name it in a selection request.
  workflow: null,
  // Suggested PDF file name for what is on screen now (a plan or a shortlist); null when there is nothing to print.
  printName: null,
};
const esc = (s) =>
  String(s ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
const list = (items) =>
  "<ul>" + items.map((s) => "<li>" + esc(s) + "</li>").join("") + "</ul>";
function error(id, msg) {
  $(id).textContent = msg;
  $(id).hidden = !msg;
}
async function api(url, options) {
  const response = await fetch(url, options);
  const body = await response.json().catch(() => ({
    error: "The server returned an unreadable response. Please try again.",
  }));
  if (!response.ok) {
    const err = new Error(
      body.error || "The request could not be completed. Please try again.",
    );
    err.code = body.code;
    throw err;
  }
  return body;
}
function markStale() {
  const w = state.workflow;
  if (w && !w.sample && !w.stale) {
    w.stale = true;
    if (!state.report && $("output").querySelector(".concept"))
      showShortlist({ focus: false });
  }
  if (!state.report && w && !w.sample) {
    $("runStatus").textContent = STALE_SHORTLIST;
    return;
  }
  if (state.report)
    $("runStatus").textContent = state.sample
      ? "The sample uses a fixed synthetic profile, independent of your edits."
      : "Your inputs changed. The displayed plan uses your earlier inputs; generate again to update it.";
}

let rowCounter = 0;
const levels = (value) =>
  ["", "beginner", "intermediate", "advanced"]
    .map(
      (v) =>
        `<option value="${v}"${v === value ? " selected" : ""}>${v ? v[0].toUpperCase() + v.slice(1) : "Choose level"}</option>`,
    )
    .join("");
function readSkills() {
  return [...$("skillEntries").querySelectorAll(".skill-editor")].map(
    (row) => ({
      name: row.querySelector("[data-field=name]").value,
      self_assessed_level: row.querySelector("[data-field=level]").value,
    }),
  );
}
function readProjects() {
  return [...$("projectEntries").querySelectorAll(".project-editor")].map(
    (row) => ({
      name: row.querySelector("[data-field=name]").value,
      description: row.querySelector("[data-field=description]").value,
      technologies: row
        .querySelector("[data-field=technologies]")
        .value.split(/[,\n]/)
        .map((s) => s.trim())
        .filter(Boolean),
      evidence: row
        .querySelector("[data-field=evidence]")
        .value.split("\n")
        .map((s) => s.trim())
        .filter(Boolean),
      repository_url: row.querySelector("[data-field=url]").value || null,
    }),
  );
}
function readWork() {
  return [...$("workEntries").querySelectorAll(".work-editor")].map((row) => {
    const value = (field) => row.querySelector(`[data-field=${field}]`).value;
    return {
      employer: value("employer").trim() || null,
      role: value("role").trim() || null,
      period: value("period").trim() || null,
      description: value("description"),
    };
  });
}
function updateWorkCounts() {
  for (const row of $("workEntries").querySelectorAll(".work-editor"))
    row.querySelector(".description-count").textContent =
      row.querySelector("[data-field=description]").value.length.toLocaleString() + " / 10,000 characters";
  const work = readWork();
  $("workTotal").textContent = work.length
    ? work.length + " entries · " + workTextSize(work).toLocaleString() + " / 40,000 characters combined"
    : "";
  syncButtons();
}
function addWork(work = { employer: "", role: "", period: "", description: "" }) {
  if (readWork().length >= MAX_WORK_ENTRIES) {
    error("formError", `Use at most ${MAX_WORK_ENTRIES} work experience entries.`);
    return;
  }
  const n = ++rowCounter,
    row = document.createElement("fieldset");
  row.className = "project-editor work-editor";
  row.innerHTML = `<legend>Work experience</legend><button type="button" class="remove-entry" aria-label="Remove work experience">Remove entry</button><div class="field-row"><div><label for="work-employer-${n}">Employer or organization</label><input id="work-employer-${n}" data-field="employer" maxlength="120" value="${esc(work.employer || "")}"></div><div><label for="work-role-${n}">Role</label><input id="work-role-${n}" data-field="role" maxlength="120" value="${esc(work.role || "")}"></div></div><label for="work-period-${n}">Dates (optional)</label><input id="work-period-${n}" data-field="period" maxlength="120" value="${esc(work.period || "")}" placeholder="e.g. Jan 2025 – Jun 2025"><label for="work-description-${n}">What you did (as written in your résumé)</label><textarea id="work-description-${n}" data-field="description" rows="6" required>${esc(work.description || "")}</textarea><p class="help description-count"></p><p class="help">Self-reported, not independently verified.</p>`;
  row.querySelector("button").addEventListener("click", () => {
    row.remove();
    $("reviewed").checked = false;
    markStale();
    updateWorkCounts();
  });
  row.addEventListener("input", updateWorkCounts);
  $("workEntries").append(row);
  updateWorkCounts();
}
function updateProjectCounts() {
  for (const row of $("projectEntries").querySelectorAll(".project-editor"))
    row.querySelector(".description-count").textContent =
      row
        .querySelector("[data-field=description]")
        .value.length.toLocaleString() + " / 10,000 characters";
  $("projectTotal").textContent =
    readProjects().length +
    " projects · " +
    projectTextSize(readProjects()).toLocaleString() +
    " / 40,000 characters combined";
  syncButtons();
}
function addSkill(skill = { name: "", self_assessed_level: $("level").value }) {
  if (readSkills().length >= MAX_SKILLS) {
    error("formError", "Use at most 50 skills.");
    return;
  }
  const n = ++rowCounter,
    row = document.createElement("div");
  row.className = "skill-editor";
  row.innerHTML = `<div><label for="skill-name-${n}">Skill name</label><input id="skill-name-${n}" data-field="name" required maxlength="120" value="${esc(skill.name)}" placeholder="Any skill or capability"></div><div><label for="skill-level-${n}">Self-assessed level</label><select id="skill-level-${n}" data-field="level" required>${levels(skill.self_assessed_level || "")}</select></div><button type="button" class="remove-entry" aria-label="Remove skill">×</button>`;
  row.querySelector("button").addEventListener("click", () => {
    row.remove();
    $("reviewed").checked = false;
    markStale();
    syncButtons();
  });
  $("skillEntries").append(row);
  syncButtons();
}
function addProject(
  project = {
    name: "",
    description: "",
    technologies: [],
    evidence: [],
    repository_url: null,
  },
) {
  if (readProjects().length >= MAX_PROJECTS) {
    error("formError", "Use at most 20 projects.");
    return;
  }
  const n = ++rowCounter,
    row = document.createElement("fieldset");
  row.className = "project-editor";
  row.innerHTML = `<legend>Existing project</legend><button type="button" class="remove-entry" aria-label="Remove project">Remove project</button><label for="project-name-${n}">Project name</label><input id="project-name-${n}" data-field="name" maxlength="120" required value="${esc(project.name)}"><label for="project-description-${n}">Project description & your contribution</label><textarea id="project-description-${n}" data-field="description" rows="7" required>${esc(project.description)}</textarea><p class="help description-count"></p><details><summary>Technologies, supporting details & repository (optional)</summary><label for="project-tech-${n}">Project technologies (comma separated)</label><input id="project-tech-${n}" data-field="technologies" value="${esc((project.technologies || []).join(", "))}"><label for="project-evidence-${n}">Supporting details (one per line, up to 400 characters each)</label><textarea id="project-evidence-${n}" data-field="evidence" rows="3">${esc((project.evidence || []).join("\n"))}</textarea><p class="help">Describe concrete work you contributed. These remain self-reported, not independently verified.</p><label for="project-url-${n}">Repository URL</label><input id="project-url-${n}" data-field="url" type="url" value="${esc(project.repository_url || "")}"></details>`;
  row.querySelector("button").addEventListener("click", () => {
    row.remove();
    $("reviewed").checked = false;
    markStale();
    updateProjectCounts();
  });
  row.addEventListener("input", updateProjectCounts);
  $("projectEntries").append(row);
  updateProjectCounts();
}
$("addSkill").addEventListener("click", () => {
  addSkill();
  $("reviewed").checked = false;
  markStale();
});
$("addProject").addEventListener("click", () => {
  addProject();
  $("reviewed").checked = false;
  markStale();
});
$("addWork").addEventListener("click", () => {
  addWork();
  $("reviewed").checked = false;
  markStale();
});
$("level").addEventListener("change", () => {
  for (const select of $("skillEntries").querySelectorAll("select"))
    select.value = $("level").value;
});
function clearDraft() {
  markStale();
  state.revision++;
  $("reviewed").checked = false;
  $("education").value = "";
  $("level").value = "";
  $("skillEntries").replaceChildren();
  $("projectEntries").replaceChildren();
  $("workEntries").replaceChildren();
  $("extractedText").textContent = "";
  $("extractedSection").hidden = true;
  error("fileError", "");
  updateProjectCounts();
  updateWorkCounts();
}
function applyText(text, name) {
  const draft = draftResume(text);
  $("education").value = draft.education;
  for (const name of draft.skills) addSkill({ name, self_assessed_level: "" });
  for (const project of draft.projects) addProject(project);
  for (const work of draft.experience) addWork(work);
  $("projectSection").open = true;
  $("workSection").open = true;
  $("extractedText").textContent = text;
  $("extractedSection").hidden = false;
  $("fileStatus").textContent = name + " · text ready to review";
  $("draftNote").textContent =
    `Suggested ${draft.skills.length} skill mentions, ${draft.projects.length} projects and ${draft.experience.length} work experience entries. ${draft.warnings.join(" ")} Add missing capabilities freely; suggestions are not verified.`;
  if (draft.skills.length > MAX_SKILLS || draft.projects.length > MAX_PROJECTS)
    error(
      "fileError",
      "More entries were detected than the form supports. Review the full extracted text and choose up to 50 skills and 20 projects.",
    );
  if (draft.experience.length > MAX_WORK_ENTRIES)
    error(
      "fileError",
      `More work entries were detected than the form supports. Review the full extracted text and keep up to ${MAX_WORK_ENTRIES}.`,
    );
  if (draft.experience.some((w) => w.description.length > MAX_WORK_DESCRIPTION_CHARS))
    error(
      "fileError",
      "An extracted work entry exceeds 10,000 characters. Review its boundaries or edit it before generating. The full text is preserved.",
    );
  if (
    draft.projects.some(
      (p) => p.description.length > MAX_PROJECT_DESCRIPTION_CHARS,
    )
  )
    error(
      "fileError",
      "An extracted project exceeds 10,000 characters. Review its boundaries or edit it before generating. The full text is preserved.",
    );
}
async function readFile(file) {
  if (state.busy) return;
  clearDraft();
  const revision = state.revision;
  state.reading = true;
  syncButtons();
  $("fileStatus").textContent = "Reading your résumé locally…";
  let task;
  try {
    validateResumeFile(file);
    const bytes = new Uint8Array(await file.arrayBuffer());
    let text;
    if (/\.pdf$/i.test(file.name)) {
      if (new TextDecoder().decode(bytes.slice(0, 5)) !== "%PDF-")
        throw new Error(
          "This file is not a readable PDF. Choose another file or paste its text.",
        );
      const pdfjs = await import("/vendor/pdf.mjs");
      pdfjs.GlobalWorkerOptions.workerSrc = "/vendor/pdf.worker.mjs";
      task = pdfjs.getDocument({
        data: bytes,
        isEvalSupported: false,
        useWorkerFetch: false,
        disableFontFace: true,
      });
      const pdf = await task.promise;
      if (pdf.numPages > 10)
        throw new Error("Please use a résumé with 10 pages or fewer.");
      const parts = [];
      for (let p = 1; p <= pdf.numPages; p++) {
        const content = await (await pdf.getPage(p)).getTextContent();
        parts.push(
          content.items
            .map((item) =>
              "str" in item ? item.str + (item.hasEOL ? "\n" : " ") : "",
            )
            .join(""),
        );
      }
      text = parts.join("\n");
    } else {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      if (text.includes("\u0000"))
        throw new Error("Use a plain UTF-8 text file or a PDF.");
    }
    if (revision === state.revision) applyText(text, file.name);
  } catch (err) {
    if (revision === state.revision) {
      error(
        "fileError",
        err.name === "PasswordException"
          ? "This PDF needs a password. Export an unlocked copy or paste the text."
          : err.message,
      );
      $("fileStatus").textContent =
        "Your file was not processed. Choose another file or paste text.";
    }
  } finally {
    if (task) await task.destroy().catch(() => {});
    if (revision === state.revision) {
      state.reading = false;
      syncButtons();
    }
  }
}
function syncButtons() {
  const locked = state.busy || state.reading;
  $("advisorForm")
    .querySelectorAll("input,textarea,select,button")
    .forEach((el) => (el.disabled = locked));
  $("generate").disabled =
    locked || !(state.config?.live_available || state.config?.offline_only);
  $("addSkill").disabled = locked || readSkills().length >= MAX_SKILLS;
  $("addProject").disabled = locked || readProjects().length >= MAX_PROJECTS;
  $("addWork").disabled = locked || readWork().length >= MAX_WORK_ENTRIES;
  document
    .querySelectorAll(".sample-trigger")
    .forEach((b) => (b.disabled = locked || !state.examples));
  $("resumeFile").disabled = state.busy;
  $("readText").disabled = locked;
  document
    .querySelectorAll(".plan-concept")
    .forEach((b) => (b.disabled = locked || !!state.workflow?.stale));
  const back = $("backToShortlist");
  if (back) back.disabled = locked;
}
$("resumeFile").addEventListener("change", (e) => {
  if (e.target.files[0]) void readFile(e.target.files[0]);
});
for (const event of ["dragenter", "dragover"])
  $("dropzone").addEventListener(event, (e) => {
    e.preventDefault();
    $("dropzone").classList.add("dragging");
  });
for (const event of ["dragleave", "drop"])
  $("dropzone").addEventListener(event, (e) => {
    e.preventDefault();
    $("dropzone").classList.remove("dragging");
  });
$("dropzone").addEventListener("drop", (e) => {
  if (e.dataTransfer.files.length !== 1) {
    error("fileError", "Choose one résumé at a time.");
    return;
  }
  void readFile(e.dataTransfer.files[0]);
});
$("readText").addEventListener("click", () => {
  clearDraft();
  try {
    applyText($("resumeText").value, "Pasted résumé");
  } catch (err) {
    error("fileError", err.message);
  }
});
$("advisorForm").addEventListener("input", () => {
  $("reviewed").checked = false;
  markStale();
});
// The consent checkbox must remain checkable; editing any other field clears prior consent.
$("reviewed").addEventListener("input", (e) => e.stopPropagation());
function download(name, text, type) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
// Printing (the "Save as PDF" button or Cmd/Ctrl+P) shows only the plan or shortlist. Collapsed
// sections are opened so the PDF is complete, then restored afterwards. The page title
// becomes the browser's suggested PDF file name.
const printState = { active: false, opened: [], title: "" };
window.addEventListener("beforeprint", () => {
  if (!state.printName || printState.active) return;
  printState.active = true;
  printState.opened = [...$("output").querySelectorAll("details:not([open])")];
  for (const d of printState.opened) d.open = true;
  printState.title = document.title;
  document.title = state.printName;
});
window.addEventListener("afterprint", () => {
  if (!printState.active) return;
  printState.active = false;
  for (const d of printState.opened) d.open = false;
  printState.opened = [];
  document.title = printState.title;
});
function explain(text) {
  let out = String(text);
  for (const [id, label] of Object.entries(state.jobLabels).sort(
    (a, b) => b[0].length - a[0].length,
  ))
    out = out.replaceAll(id, label);
  return esc(out);
}
function renderResult(result, sample, view = {}) {
  if (!result?.ok) throw new Error(result?.error || "No report was returned.");
  const offline = !sample && result.mode === "mock";
  const r = result.report;
  // A plan for one idea the user selected: describe it as that project's validated plan, never as a ranking.
  const selected = r.selection ? r.selection : null;
  state.report = r;
  state.markdown = result.markdown;
  state.sample = sample;
  state.printName = sample ? "sample-project-plan" : "my-project-plan";
  let html =
    printMeta() +
    '<div class="report-top"><p class="eyebrow">' +
    (selected
      ? sample
        ? "SAMPLE PLAN · SYNTHETIC PROFILE · SELECTED IDEA"
        : offline
          ? "OFFLINE FLOW CHECK · SELECTED IDEA"
          : "YOUR SELECTED PROJECT · VALIDATED PLAN"
      : sample
        ? "SAMPLE PLAN · SYNTHETIC PROFILE"
        : offline
          ? "OFFLINE FLOW CHECK · SAVED FIXTURES"
          : "YOUR NEXT CHAPTER") +
    "</p><h2>" +
    esc(
      selected
        ? "Your selected idea, planned and checked."
        : sample
          ? "A little inspiration, made concrete."
          : offline
            ? "Your reviewed inputs reached the pipeline."
            : "Your next project starts here.",
    ) +
    "</h2><p>" +
    esc(
      selected
        ? (sample
            ? "This example uses a fixed synthetic student profile. It is not an analysis of your résumé. "
            : offline
              ? "This replays fixed model responses against the reviewed inputs; it is not a new assessment of your résumé. "
              : "") +
            "You chose this idea from a shortlist of " +
            selected.shortlist_concept_count +
            ". Its full plan passed the planning checks. It was not ranked against the other ideas, which were not planned."
        : sample
          ? "This example uses a fixed synthetic student profile. It is not an analysis of your résumé."
          : offline
            ? "This replays fixed model responses against the reviewed inputs. It tests the workflow and planning checks; it is not a new assessment of your résumé."
            : r.target_roles.join(" · "),
    ) +
    '</p><div class="report-tags"><span>' +
    esc(r.time_budget.hours_per_week) +
    " hours / week</span><span>" +
    esc(r.time_budget.weeks) +
    " weeks</span><span>" +
    (selected
      ? "Selected from " + esc(selected.shortlist_concept_count) + " ideas"
      : esc(r.recommendations.length) + " project options") +
    "</span></div></div>";
  if (r.recommendations.length === 0)
    html +=
      '<div class="card"><h3>No suitable projects this time</h3><p>No candidate passed the planning rules. Review your time budget and target role before trying again.</p></div>';
  for (const [i, c] of r.recommendations.entries()) {
    html +=
      '<article class="card recommendation"><p class="eyebrow">' +
      (selected ? "SELECTED PROJECT" : "OPTION " + String(i + 1).padStart(2, "0")) +
      " · " +
      esc(c.difficulty) +
      "</p><h3>" +
      esc(c.title) +
      "</h3><p>" +
      esc(c.summary) +
      "</p><div>" +
      c.technologies
        .map((t) => '<span class="tag">' + esc(t) + "</span>")
        .join("") +
      "</div><h4>Why this fits your direction</h4><p>" +
      explain(c.why_recommended) +
      "</p>";
    if (c.plan)
      html +=
        '<div class="metrics"><div class="metric"><b>' +
        esc(c.plan.core_hours) +
        'h</b><span>Core project</span></div><div class="metric"><b>' +
        esc(c.plan.buffer_hours) +
        'h</b><span>Time buffer</span></div><div class="metric"><b>' +
        esc(c.plan.buffer_percent) +
        "%</b><span>Breathing room</span></div></div>";
    if (c.first_task)
      html +=
        '<div class="first-task"><span>START HERE · ' +
        esc(c.first_task.estimated_hours) +
        (c.first_task.estimated_hours === 1 ? " HOUR" : " HOURS") +
        "</span><strong>" +
        esc(c.first_task.title) +
        "</strong><p>Done when: " +
        esc(c.first_task.done_when) +
        "</p>" +
        (c.first_task.prerequisites.length
          ? "<p>Before starting: " +
            esc(c.first_task.prerequisites.join("; ")) +
            "</p>"
          : "") +
        "</div>";
    html +=
      "<h4>Keep the core focused</h4>" +
      list(c.core_features) +
      renderDeliverables(c) +
      "<details><summary>Milestones & what stays out of scope</summary><ol>" +
      c.milestones
        .map(
          (m) =>
            "<li><strong>" +
            esc(m.title) +
            " · " +
            esc(m.estimated_hours) +
            "h</strong><br>" +
            esc(m.description) +
            "</li>",
        )
        .join("") +
      "</ol>" +
      list(c.scope_boundaries || []) +
      "</details>";
    if (c.stretch_features.length)
      html +=
        "<details><summary>Optional stretch work" +
        (c.plan?.stretch_estimated_hours
          ? " · " + esc(c.plan.stretch_estimated_hours) + "h extra"
          : "") +
        '</summary><p class="help">Outside the core plan and buffer. Only add these if you have time.</p>' +
        list(c.stretch_features) +
        "</details>";
    if (c.feasibility_warnings.length)
      html +=
        "<details><summary>Things to consider</summary>" +
        list(c.feasibility_warnings) +
        "</details>";
    html += renderEvidence(r, c, { jobLabels: state.jobLabels });
    html += "</article>";
  }
  html +=
    '<details class="card profile-summary"><summary>Strengths, gaps & limitations</summary><h4>What you bring</h4>' +
    renderStrengths(r, { jobLabels: state.jobLabels }) +
    "<h4>Skills to develop</h4>" +
    renderGaps(r, { jobLabels: state.jobLabels }) +
    "<h4>What remains uncertain</h4>" +
    renderUncertainties(r, { jobLabels: state.jobLabels }) +
    "<h4>Limitations</h4>" +
    list(r.limitations) +
    "</details>";
  if (r.warnings.length)
    html +=
      '<div class="warning-list">This report includes ' +
      r.warnings.length +
      " notes about evidence, feasibility or uncertainty. Review the limitations above and the full notes in the JSON download before choosing a project.</div>";
  html +=
    '<div class="result-actions">' +
    (view.backToShortlist
      ? '<button type="button" id="backToShortlist" class="secondary">← Back to the shortlist</button>'
      : "") +
    '<button type="button" id="downloadPdf" class="secondary">Save as PDF ↓</button><button type="button" id="downloadPlan" class="secondary">Download Markdown ↓</button><button type="button" id="downloadJson" class="secondary">Download JSON ↓</button></div>' +
    PDF_HELP +
    '<p class="help">' +
    (sample
      ? "Sample output · no AI calls"
      : offline
        ? "Offline fixture replay · not a new résumé assessment"
        : "AI-generated advice · review scope and estimates before committing") +
    "</p>";
  $("output").innerHTML = html;
  $("downloadPdf").addEventListener("click", () => window.print());
  if (view.backToShortlist)
    $("backToShortlist").addEventListener("click", () => showShortlist());
  $("downloadPlan").addEventListener("click", () =>
    download(
      sample ? "sample-project-plan.md" : "my-project-plan.md",
      state.markdown,
      "text/markdown",
    ),
  );
  $("downloadJson").addEventListener("click", () =>
    download(
      sample ? "sample-project-plan.json" : "my-project-plan.json",
      JSON.stringify(state.report, null, 2),
      "application/json",
    ),
  );
  showResultLayout();
  $("output").focus({ preventScroll: true });
  revealOutput();
}
function printMeta(suffix = "") {
  return (
    '<p class="print-only print-meta">Tech Advisor · ' +
    esc(new Date().toLocaleDateString(undefined, { year: "numeric", month: "long", day: "numeric" })) +
    esc(suffix) +
    "</p>"
  );
}
const PDF_HELP =
  '<p class="help result-actions-help">PDF opens your browser’s print dialog. Choose “Save as PDF” as the destination.</p>';
// Once there is a result (or one is on its way), the form and the result each take the full width, stacked,
// so the page scrolls as one column instead of a sticky result column trapping the scroll.
function showResultLayout() {
  document.querySelector(".workspace")?.classList.add("has-result");
}
// Bring the top of the result into view if it is off screen (the result sits below the full-width form).
function revealOutput() {
  const top = $("output").getBoundingClientRect().top;
  if (top < 0 || top > window.innerHeight * 0.6)
    $("output").scrollIntoView({ behavior: "smooth", block: "start" });
}
function startProgress(eyebrow, heading, text) {
  const start = Date.now();
  state.printName = null;
  showResultLayout();
  $("output").innerHTML =
    '<div class="loading-result"><p class="eyebrow">' +
    esc(eyebrow) +
    "</p><h2>" +
    esc(heading) +
    "</h2><p>" +
    esc(text) +
    '</p><div class="progress-line"></div><p id="elapsed">Starting…</p><div id="liveProgress" class="live-progress"></div></div>';
  revealOutput();
  state.clock = setInterval(() => {
    if ($("elapsed"))
      $("elapsed").textContent =
        "Working · " + Math.floor((Date.now() - start) / 1000) + " seconds";
  }, 1000);
  state.poll = setInterval(async () => {
    try {
      const s = await api("/api/status");
      if ($("liveProgress")) $("liveProgress").textContent = describeRunProgress(s.log, s.busy);
    } catch {
      /* Keep the original request in flight. */
    }
  }, 2000);
  return start;
}
function stopProgress() {
  clearInterval(state.poll);
  clearInterval(state.clock);
}
function showShortlist(options = {}) {
  const w = state.workflow;
  if (!w) return;
  state.report = null;
  state.markdown = null;
  state.sample = w.sample;
  state.printName = w.sample ? "sample-project-shortlist" : "my-project-shortlist";
  $("output").innerHTML =
    printMeta(" · Provisional shortlist") +
    renderShortlist(w.shortlist, {
    sample: w.sample,
    offline: !w.sample && w.mode === "mock",
    stale: w.stale,
    allowance: w.allowance,
    mode: w.mode,
    plannedConceptIds: Object.keys(w.planned),
    }) +
    '<div class="result-actions"><button type="button" id="downloadPdf" class="secondary">Save as PDF ↓</button></div>' +
    PDF_HELP;
  $("downloadPdf").addEventListener("click", () => window.print());
  for (const b of $("output").querySelectorAll(".plan-concept"))
    b.addEventListener("click", () => void selectConcept(b.dataset.conceptId));
  syncButtons();
  showResultLayout();
  if (options.focus !== false) {
    $("output").focus({ preventScroll: true });
    revealOutput();
  }
}
// Step 1: a provisional shortlist of ideas (job analysis, compact profile analysis, concepts).
async function run(body, sample) {
  if (state.busy || state.reading) return;
  state.busy = true;
  syncButtons();
  error("formError", "");
  const start = startProgress(
    sample ? "PREPARING THE SAMPLE" : "CONNECTING THE DOTS",
    sample ? "Opening an example shortlist…" : "Finding a few project ideas…",
    "We look at the target job, your profile and the available time, then suggest a short list of ideas. You choose one to plan in full.",
  );
  try {
    const out = await api("/api/shortlist", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ profile: body.profile, jobs: body.jobs, mock: body.mock }),
    });
    state.workflow = {
      id: out.workflow.id,
      mode: out.workflow.mode,
      shortlist: out.shortlist,
      sample,
      // The sample's fixed inputs; a user's own inputs are re-read from the form at selection time.
      inputs: sample ? { profile: body.profile, jobs: body.jobs } : null,
      stale: false,
      allowance: out.allowance,
      planned: {},
    };
    // Label results from the workflow's own job snapshot, never from the editable form.
    state.jobLabels = Object.fromEntries(out.shortlist.jobs.map((j) => [j.id, j.title]));
    showShortlist();
    $("runStatus").textContent = sample
      ? "Sample shortlist ready. Choose an idea to see its plan (no AI calls)."
      : out.workflow.mode === "mock"
        ? "Offline shortlist ready from saved fixtures. No new career advice was generated."
        : "Shortlist ready in " +
          Math.round((Date.now() - start) / 1000) +
          " seconds. Choose one idea to plan it in full.";
  } catch (err) {
    error("formError", err.message);
    $("output").innerHTML =
      '<div class="card"><h2>Your shortlist couldn’t be completed</h2><p class="help">Your form is still here. Check the message in the form, then try again when you’re ready.</p></div>';
    $("runStatus").textContent = "No shortlist was returned.";
  } finally {
    stopProgress();
    state.busy = false;
    syncButtons();
  }
}
// Step 2: one full plan for the idea the user selected, checked by the existing planning rules.
async function selectConcept(conceptId) {
  const w = state.workflow;
  if (!w || state.busy || state.reading) return;
  let inputs = w.inputs;
  if (!w.sample) {
    try {
      const req = buildIntakeRequest(readForm());
      inputs = { profile: req.profile, jobs: req.jobs };
    } catch {
      w.stale = true;
    }
  }
  if (w.stale) {
    showShortlist();
    $("runStatus").textContent = STALE_SHORTLIST;
    return;
  }
  const concept = w.shortlist.concepts.find((c) => c.concept_id === conceptId);
  state.busy = true;
  syncButtons();
  error("formError", "");
  const start = startProgress(
    w.sample ? "PREPARING THE SAMPLE" : "PLANNING YOUR SELECTED IDEA",
    "Building a full plan for “" + (concept?.title ?? "your idea") + "”…",
    w.mode === "mock"
      ? "Replaying a saved example plan, then running the planning checks. No AI calls are made."
      : "One AI request builds milestones, a time buffer and a first task; then the planning checks run. The other ideas are not planned.",
  );
  try {
    const out = await api("/api/select", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        workflow_id: w.id,
        concept_id: conceptId,
        profile: inputs.profile,
        jobs: inputs.jobs,
      }),
    });
    w.allowance = out.allowance;
    w.planned[conceptId] = true;
    state.jobLabels = Object.fromEntries(out.jobs.map((j) => [j.id, j.title]));
    if (out.ok) {
      renderResult({ ok: true, report: out.report, markdown: out.markdown, mode: out.mode }, w.sample, {
        backToShortlist: true,
      });
      $("runStatus").textContent = out.cached
        ? "This idea was already planned for this shortlist; showing the saved result (no new AI call)."
        : w.mode === "mock"
          ? "Plan ready from saved fixtures (no AI calls)."
          : "Plan ready in " + Math.round((Date.now() - start) / 1000) + " seconds.";
    } else {
      state.report = null;
      $("output").innerHTML =
        renderPlanFailure(out) +
        '<div class="result-actions"><button type="button" id="backToShortlist" class="secondary">← Back to the shortlist</button></div>';
      $("backToShortlist").addEventListener("click", () => showShortlist());
      $("runStatus").textContent = "The selected idea didn’t pass the planning checks, so no plan is shown.";
    }
  } catch (err) {
    const gone = ["workflow_superseded", "workflow_expired", "workflow_not_found", "inputs_changed"].includes(err.code);
    if (gone) w.stale = true;
    state.report = null;
    $("output").innerHTML =
      '<div class="card" role="alert"><h2>The plan couldn’t be created</h2><p>' +
      esc(err.message) +
      '</p></div><div class="result-actions"><button type="button" id="backToShortlist" class="secondary">← Back to the shortlist</button></div>';
    $("backToShortlist").addEventListener("click", () => showShortlist());
    $("runStatus").textContent = "No plan was created.";
  } finally {
    stopProgress();
    state.busy = false;
    syncButtons();
  }
}
function readForm() {
  const f = {};
  for (const id of [
    "role",
    "education",
    "level",
    "hours",
    "weeks",
    "interests",
    "constraints",
    "jobDescription",
  ])
    f[id] = $(id).value;
  f.skillEntries = readSkills();
  f.projects = readProjects();
  f.experience = readWork();
  f.reviewed = $("reviewed").checked;
  return f;
}
$("advisorForm").addEventListener("submit", (e) => {
  e.preventDefault();
  try {
    void run(buildIntakeRequest(readForm()), false);
  } catch (err) {
    error("formError", err.message);
  }
});
document.querySelectorAll(".sample-trigger").forEach((b) =>
  b.addEventListener("click", () => {
    const p = state.examples?.profiles.find(
      (p) => p.content.id === "student-001",
    )?.content;
    const j = state.examples?.jobs.find(
      (j) => j.file === state.examples.suggested_jobs["student-001"],
    )?.content;
    if (!p || !j) {
      error(
        "formError",
        "The sample is unavailable. You can still fill in your own profile.",
      );
      return;
    }
    void run({ kind: "structured", profile: p, jobs: j, mock: true }, true);
  }),
);
syncButtons();
try {
  [state.config, state.examples] = await Promise.all([
    api("/api/config"),
    api("/api/examples"),
  ]);
  if (state.config.offline_only) {
    $("generate").textContent = "Test shortlist flow (offline)";
    $("consentText").textContent =
      "I have reviewed these fields and agree to process them locally using saved test fixtures. No AI service is contacted. This checks the workflow and does not generate new career advice.";
  }
  $("availability").textContent = state.config.offline_only
    ? "Offline validation mode: saved model responses, no paid or external AI calls."
    : state.config.live_available
      ? state.config.max_cost_usd != null
        ? "Generation limit: US$" +
          state.config.max_cost_usd +
          " per run. AI processing can take a few minutes."
        : "AI processing can take a few minutes. No per-run cost ceiling is configured."
      : "Live generation is not configured in this preview. Explore a sample plan with no AI calls.";
} catch (err) {
  error("formError", "Could not load the advisor: " + err.message);
  $("availability").textContent = "The local server is unavailable.";
} finally {
  syncButtons();
}
