import {
  validateResumeFile,
  draftResume,
  buildIntakeRequest,
  MAX_PROJECTS,
  MAX_SKILLS,
  MAX_PROJECT_DESCRIPTION_CHARS,
  projectTextSize,
} from "/intake.mjs";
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
  if (!response.ok)
    throw new Error(
      body.error || "The request could not be completed. Please try again.",
    );
  return body;
}
function markStale() {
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
  $("extractedText").textContent = "";
  $("extractedSection").hidden = true;
  error("fileError", "");
  updateProjectCounts();
}
function applyText(text, name) {
  const draft = draftResume(text);
  $("education").value = draft.education;
  for (const name of draft.skills) addSkill({ name, self_assessed_level: "" });
  for (const project of draft.projects) addProject(project);
  $("projectSection").open = true;
  $("extractedText").textContent = text;
  $("extractedSection").hidden = false;
  $("fileStatus").textContent = name + " · text ready to review";
  $("draftNote").textContent =
    `Suggested ${draft.skills.length} skill mentions and ${draft.projects.length} projects. ${draft.warnings.join(" ")} Add missing capabilities freely; suggestions are not verified.`;
  if (draft.skills.length > MAX_SKILLS || draft.projects.length > MAX_PROJECTS)
    error(
      "fileError",
      "More entries were detected than the form supports. Review the full extracted text and choose up to 50 skills and 20 projects.",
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
  document
    .querySelectorAll(".sample-trigger")
    .forEach((b) => (b.disabled = locked || !state.examples));
  $("resumeFile").disabled = state.busy;
  $("readText").disabled = locked;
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
function explain(text) {
  let out = String(text);
  for (const [id, label] of Object.entries(state.jobLabels).sort(
    (a, b) => b[0].length - a[0].length,
  ))
    out = out.replaceAll(id, label);
  return esc(out);
}
function renderResult(result, sample) {
  if (!result?.ok) throw new Error(result?.error || "No report was returned.");
  const offline = !sample && result.mode === "mock";
  const r = result.report;
  state.report = r;
  state.markdown = result.markdown;
  state.sample = sample;
  let html =
    '<div class="report-top"><p class="eyebrow">' +
    (sample
      ? "SAMPLE PLAN · SYNTHETIC PROFILE"
      : offline
        ? "OFFLINE FLOW CHECK · SAVED FIXTURES"
        : "YOUR NEXT CHAPTER") +
    "</p><h2>" +
    esc(
      sample
        ? "A little inspiration, made concrete."
        : offline
          ? "Your reviewed inputs reached the pipeline."
          : "Your next project starts here.",
    ) +
    "</h2><p>" +
    esc(
      sample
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
    esc(r.recommendations.length) +
    " project options</span></div></div>";
  if (r.recommendations.length === 0)
    html +=
      '<div class="card"><h3>No suitable projects this time</h3><p>No candidate passed the planning rules. Review your time budget and target role before trying again.</p></div>';
  for (const [i, c] of r.recommendations.entries()) {
    html +=
      '<article class="card recommendation"><p class="eyebrow">OPTION ' +
      String(i + 1).padStart(2, "0") +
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
    html += "</article>";
  }
  html +=
    '<details class="card"><summary>Strengths, gaps & limitations</summary><h4>What you bring</h4>' +
    list(r.profile_summary.strengths) +
    "<h4>Skills to develop</h4>" +
    list(r.profile_summary.potential_gaps) +
    "<h4>What remains uncertain</h4>" +
    list(r.profile_summary.uncertainties) +
    "<h4>Limitations</h4>" +
    list(r.limitations) +
    "</details>";
  if (r.warnings.length)
    html +=
      '<div class="warning-list">This report includes ' +
      r.warnings.length +
      " notes about evidence, feasibility or uncertainty. Review the limitations above and the full notes in the JSON download before choosing a project.</div>";
  html +=
    '<div class="result-actions"><button type="button" id="downloadPlan" class="secondary">Download plan ↓</button><button type="button" id="downloadJson" class="secondary">Download JSON ↓</button></div><p class="help">' +
    (sample
      ? "Sample output · no AI calls"
      : offline
        ? "Offline fixture replay · not a new résumé assessment"
        : "AI-generated advice · review scope and estimates before committing") +
    "</p>";
  $("output").innerHTML = html;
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
  $("output").focus({ preventScroll: true });
  if (window.innerWidth <= 680)
    $("output").scrollIntoView({ behavior: "smooth", block: "start" });
}
async function run(body, sample) {
  if (state.busy || state.reading) return;
  state.busy = true;
  syncButtons();
  error("formError", "");
  state.jobLabels = Object.fromEntries(
    body.jobs.jobs.map((j) => [j.id, j.title]),
  );
  const start = Date.now();
  $("output").innerHTML =
    '<div class="loading-result"><p class="eyebrow">' +
    (sample ? "PREPARING THE SAMPLE" : "CONNECTING THE DOTS") +
    "</p><h2>" +
    (sample ? "Opening an example plan…" : "Finding a useful next step…") +
    '</h2><p>We look at the target job, your profile and the available time, then check the project plans.</p><div class="progress-line"></div><p id="elapsed">Starting…</p><div id="liveProgress" class="live-progress"></div></div>';
  state.clock = setInterval(() => {
    if ($("elapsed"))
      $("elapsed").textContent =
        "Working · " + Math.floor((Date.now() - start) / 1000) + " seconds";
  }, 1000);
  state.poll = setInterval(async () => {
    try {
      const s = await api("/api/status");
      if ($("liveProgress"))
        $("liveProgress").textContent = s.log.some((x) =>
          x.includes("generate-candidates"),
        )
          ? "Preparing project scopes and checking the plans."
          : s.log.some((x) => x.includes("analyze-profile"))
            ? "Comparing your experience with the target role."
            : "Reviewing the target job and your profile.";
    } catch {
      /* Keep the original request in flight. */
    }
  }, 2000);
  try {
    const out = await api("/api/run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    renderResult(out.results.structured, sample);
    $("runStatus").textContent = sample
      ? "Sample ready. Upload your résumé to create your own plan."
      : state.config.offline_only
        ? "Offline workflow check finished using saved fixtures. No new career advice was generated."
        : "Plan ready in " +
          Math.round((Date.now() - start) / 1000) +
          " seconds. Nothing is sent again unless you generate another plan.";
  } catch (err) {
    error("formError", err.message);
    $("output").innerHTML =
      '<div class="card"><h2>Your plan couldn’t be completed</h2><p class="help">Your form is still here. Check the message in the form, then try again when you’re ready.</p></div>';
    $("runStatus").textContent = "No completed report was returned.";
  } finally {
    clearInterval(state.poll);
    clearInterval(state.clock);
    state.busy = false;
    syncButtons();
  }
}
$("advisorForm").addEventListener("submit", (e) => {
  e.preventDefault();
  try {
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
    f.reviewed = $("reviewed").checked;
    void run(buildIntakeRequest(f), false);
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
    $("generate").textContent = "Test plan flow (offline)";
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
