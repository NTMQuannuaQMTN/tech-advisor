# AI Career-Focused Project Strategist: Recommendation Engine v0

A **local prototype** with a résumé-to-project-plan UI and the existing structured recommendation pipeline. There is no database, authentication or payments; do not expose this local server publicly.

## Résumé upload preview

Run `npm install` and `npm run web`, then open `http://localhost:3000` (or set `WEB_PORT` to a free port). The existing developer console is at `/console`.

- Read a text-based PDF (up to 10 pages), TXT or Markdown résumé locally in the browser (5 MB maximum). PDF.js and its worker are served locally; the new UI does not load scripts from a CDN.
- Review suggested education and skill mentions, choose individual self-assessed levels, and keep each existing project in its own editable entry. Add any custom capability, target role, job description and time budget. Extraction uses a small English keyword/header heuristic; it is not an AI résumé assessment. Missing or incorrect fields can be edited. Scanned/password-protected PDFs require an unlocked text-based copy or pasted text. DOCX is not supported.
- Generate with the existing configured provider only after consent. Only the reviewed profile and job description are sent; the raw résumé file and full extracted text are not sent or saved by intake. Pipeline reports and raw model outputs are saved under `outputs/web/`, so remove unnecessary personal information from the reviewed fields before generating.
- Results show core scope, milestones, the first task, optional stretch work, time buffer, uncertainties, and Markdown/JSON downloads. Planning, evidence and duplicate rules are unchanged. Intake supports 50 skills and 20 projects, with 10,000 characters per project description and 40,000 combined project-text characters. Both the browser and backend enforce the same bounds without silently truncating input.
- “Explore a sample” replays the existing synthetic student fixture offline. It is explicitly labelled and never presented as analysis of an uploaded résumé. With no provider credentials, live generation stays disabled and the sample still works. The original console remains a developer tool.

For end-to-end offline validation: `CPS_NO_DOTENV=1 WEB_OFFLINE_ONLY=1 WEB_PORT=4922 npm run web` (also clear inherited provider-key environment variables). Offline mode forces saved-fixture replay server-side, including requests asking for live mode, and skips provider model-list requests. The UI labels this as a flow check rather than new career advice. Use `tests/fixtures/resume/long-multiple-projects.pdf` and the matching synthetic job description in `tests/fixtures/resume/target-job.txt` for a compatible full-flow example. Arbitrary inputs may legitimately fail evidence checks against fixed responses; those checks are never bypassed.

## Shortlist first, then one full plan (web UI)

The main page now works in two steps. The legacy one-step `/api/run` endpoint, the developer console and the CLI are unchanged.

1. **Provisional shortlist** (`POST /api/shortlist`, 3 calls): job analysis → compact profile analysis → 5–7 compact
   project *ideas*. Each idea has a title, a short description, the intended outcome, targeted gaps, supporting jobs,
   likely technologies, whether it extends an existing project, and a brief fit, trade-off and uncertainty. Ideas have
   **no** hours, milestones, buffer, deliverables, stretch plan, first task or scores, and they are not ranked: they are
   listed in the model's order and labelled provisional. Ideas that cannot be grounded in an identified gap and a supplied
   job cannot be selected; signs that an idea may fail the full checks are shown as advisories only.
2. **One validated plan** (`POST /api/select`, 1 call): the user picks one idea. One full plan-v1 candidate is
   generated for it and goes through the unchanged checks (`evaluateCandidate` and the final report validation). The
   result is a schema-v2 report with a `selection` record and is described as the selected project's validated plan,
   not as the winner of a ranking. A plan that fails is shown as a failure with its reasons; no plan is shown for it.

Workflow rules:
- The server keeps the workflow: the validated input snapshot and its hashes, the processed analysis, the shortlist and
  **one LLM session**. The call limit and cost ceiling therefore cover the shortlist, every selection, retries and
  parse repairs together; a selection never gets a fresh allowance, and the limit check runs before every request.
- A selection sends only the workflow id, the concept id and the client's current inputs. The inputs are used only to
  reject a selection made after they changed (`409 inputs_changed`); the plan always uses the server's snapshot. Model,
  effort, mode, spend totals, analysis data and approval flags are not accepted from the client.
- A new shortlist supersedes the previous workflow (`409 workflow_superseded`); workflows expire after 2 hours
  (`410 workflow_expired`) and do not survive a server restart (`404 workflow_not_found`). Re-selecting an idea that was
  already planned returns the stored result without a new call.
- Files: `outputs/web/<stamp>-<profile>-shortlist/` holds `shortlist.{json,md}` and run records; each selection adds
  `plan-<n>-<concept>/` with `report.{json,md}` (or `plan-result.json` for a failed plan) and run records listing every
  call of the workflow so far.

The compact profile analysis (`analyze-profile-compact`) receives exactly the same complete profile as the original
stage. Each supporting profile passage is quoted once and referenced by id; gaps reference quotes instead of free-text
notes; prose is asked to be short. An explicit adapter converts it into the unchanged processed analysis and applies
the original verification, so unverifiable quotes are dropped and unsupported statuses downgraded as before. A gap's
`existing_profile_evidence` now lists only verified quotes (`Project “…”: “…”`).

## Purpose and hypothesis

> Given a developer's existing skills, projects, career goals and target job descriptions, an AI system can
> recommend more relevant, personalized, feasible and career-useful projects than a generic ChatGPT prompt.

This repo tests that hypothesis. It contains:

1. a **structured recommendation pipeline** (job analysis → profile analysis → gap analysis → candidate projects → deterministic ranking → validation),
2. a **generic baseline**: the same model, the same inputs and one simple prompt,
3. a **blind evaluation workflow** so humans can compare the two without knowing which is which.

## Architecture

```
profile.json ─┐
              ├─► [A] analyze-jobs ──► requirements (each with verbatim job excerpts)        LLM call 1
jobs.json ────┘        │ code: drop excerpts not found in the job text; compute coverage
                       ▼
                 [B+C] analyze-profile ──► capability status + prioritized gaps               LLM call 2
                       │ code: verify profile excerpts; downgrade unsupported "demonstrated" claims;
                       │       drop gaps citing unknown requirements; derive job evidence; sort
                       ▼
                 [D] generate-candidates ──► 5–7 candidates + proposed 1–5 criterion scores   LLM call 3
                       ▼
                 [E] rank (pure TypeScript) ──► rejection rules, penalties, weighted score, top 3 distinct
                       ▼
                 [F] validate (pure TypeScript) ──► schema, references, score math, budget, claims, duplicates
                       ▼
                 report.json + report.md + run-metadata.json + raw-llm-outputs.json
```

| Path | Role |
|---|---|
| `src/schemas/` | Zod schemas: profile, jobs, LLM outputs per stage, final reports |
| `src/services/llm.ts` | Provider transports (SoCLaaS, Anthropic, mock) and `LlmSession` (limits, retries, parsing, usage) |
| `src/runner.ts` | Shared run logic used by both the CLI and the web UI |
| `src/web/` | Local test UI: `server.ts` (node:http, no framework) + `index.html` |
| `src/services/analyze-jobs.ts` | Stage A, plus deterministic evidence verification |
| `src/services/analyze-profile.ts` | Stages B and C, plus deterministic status and gap checks |
| `src/services/recommend.ts` | Stage D prompt and pipeline orchestration |
| `src/services/rank.ts` | Stage E: rejection rules, penalties, selection |
| `src/services/rules.ts` | Weights, weighted-score formula, claim detectors, thresholds |
| `src/services/validate-recommendations.ts` | Stage F: final report validation |
| `src/evaluation/` | Baseline, rubric, blind packet, LLM judge, scoring |
| `src/utils/` | File I/O (no silent overwrites), Markdown rendering, text matching, errors |

### Why a structured pipeline, not an autonomous multi-agent system

The value we are testing is **traceable, constrained reasoning**: every gap cites job text, every
recommendation cites gaps, and every score is recomputed by code. A fixed three-call pipeline makes each
step inspectable, testable with fixtures, cheap (3 calls per run) and reproducible from saved raw outputs.
Agents that decide their own steps would add cost, nondeterminism and failure modes without testing
anything the hypothesis depends on. If the hypothesis holds, we can still add autonomy later where it pays off.

## Installation

Requires **Node.js ≥ 22.18**. Node runs the TypeScript sources directly (built-in type stripping), so
no `ts-node`/`tsx` is needed.

```bash
npm install
cp .env.example .env   # then fill in ANTHROPIC_API_KEY for live runs
```

Dependencies: `@anthropic-ai/sdk` and `zod` (runtime); `typescript`, `vitest` and `@types/node` (dev).
The SoCLaaS provider uses Node's built-in `fetch`, so it adds no dependency.

## LLM providers

`LLM_PROVIDER` selects the provider. Both pipeline and baseline always use the same provider and model.

| Provider | Credentials | Default model | Notes |
|---|---|---|---|
| `soclaas` | `SOCLAAS_API_KEY`, `SOCLAAS_BASE_URL` | `qwen3.8:27b` | NUS SoC LLM-as-a-Service (OpenAI-compatible). Prices per model come from `GET /v1/models`. |
| `anthropic` | `ANTHROPIC_API_KEY` | `claude-opus-5-5` | Claude API via the official SDK |

**SoCLaaS structured output.** SoCLaaS runs a shared vLLM server. At times it rejects JSON-schema-constrained
output because a different decoding engine is already loaded for other users' requests. With
`SOCLAAS_STRUCTURED_OUTPUT=auto` (the default), the transport then switches to putting the JSON Schema in the prompt
for the rest of that run. Zod validation and bounded parse retries still apply, and the switch is logged in
`run-metadata.json`. Set `schema` to never fall back, or `prompt` to always use the prompt mode (for example, to keep
both systems on the same mode).

JSON-schema decoding can also get stuck emitting whitespace (spaces and newlines are valid between JSON tokens) until
`LLM_MAX_OUTPUT_TOKENS`. On 2026-12-11 an `analyze-profile` call for a long resume produced about 15,000 characters of
valid JSON, then about 100,000 whitespace characters, and was truncated at 32,000 tokens. A raised limit would only
make that loop longer and more expensive. A response that hits the limit inside a run of at least 2,000 whitespace
characters is therefore treated as degenerate:
- With `auto`, the transport switches the rest of the run to the prompt mode, and the stage makes its next parse
  attempt. That attempt is still subject to `LLM_MAX_CALLS_PER_RUN`, `LLM_MAX_PARSE_ATTEMPTS` and `LLM_MAX_COST_USD`.
- With `schema`, or with no parse attempt left, the stage fails with an error that names the decoding loop instead of
  suggesting a higher limit.

The degenerate call is still paid for: it runs to the full output limit before the server returns it.

**Observed on SoCLaaS (`qwen3.8:27b`, effort `medium`, 2026-11-15, synthetic `student-001`):** one structured
run took ~5.5 min, 4.7K input + 19.5K output tokens, ~$0.05 at SoCLaaS-reported prices. One baseline run took
~1 min and ~$0.01. Most output tokens are the model's reasoning, so keep `LLM_MAX_OUTPUT_TOKENS` ≥ 32000 and
`LLM_TIMEOUT_MS` ≥ 600000.

## Environment configuration

See `.env.example`. All settings are optional except credentials for live runs.

| Variable | Default | Purpose |
|---|---|---|
| `ANTHROPIC_API_KEY` / `ANTHROPIC_AUTH_TOKEN` | — | Credentials (never logged; redacted from errors) |
| `LLM_MODEL` | `claude-opus-5-5` | Used for **both** pipeline and baseline. Never switched silently. |
| `LLM_EFFORT` | `medium` | Reasoning effort (`low`…`max`; blank omits it for models without effort support) |
| `LLM_MAX_OUTPUT_TOKENS` | `16000` | Per-call output cap |
| `LLM_MAX_CALLS_PER_RUN` | `6` | Hard cap on provider calls per CLI run, retries included |
| `LLM_MAX_INPUT_CHARS` | `60000` | Per-call prompt size limit |
| `LLM_MAX_RETRIES` | `2` | Transient-error retries (429/5xx/network), exponential backoff |
| `LLM_MAX_PARSE_ATTEMPTS` | `2` | Attempts when output is malformed / fails schema validation |
| `LLM_TIMEOUT_MS` | `300000` | Per-request timeout |
| `LLM_INPUT_PRICE_PER_MTOK`, `LLM_OUTPUT_PRICE_PER_MTOK` | unset | USD per million tokens. If unset, token usage is reported **without** cost estimates. |
| `LLM_MAX_COST_USD` | unset | Estimated cost ceiling per run. Requires pricing. |

## Input schemas

**Profile** (`src/schemas/profile.ts`; examples in `examples/profiles/`): `id`, `education_level`,
`target_roles[1..5]`, `skills[]` (name + `self_assessed_level`), `existing_projects[]` (name, description,
technologies, evidence, repository_url), `interests[]`, `available_hours_per_week` (0 < h ≤ 60),
`project_duration_weeks` (integer 1–26), `constraints[]`, and an optional `synthetic` flag.

- Unknown fields are **rejected**, so names, emails and similar personal data are not collected by accident.
- Empty `skills` / `existing_projects` are allowed. Duplicate target roles are rejected; target roles
  with no matching job title produce a warning.
- Skills are treated as **claims** and projects as **user-provided evidence**. Neither is "verified".

**Jobs** (`src/schemas/job.ts`; examples in `examples/jobs/`): `{ "jobs": [{ id, title, company, description, source_url, synthetic? }] }`,
with 1–10 jobs, unique ids, and descriptions of 30–8000 characters.

All example profiles and jobs are **synthetic**:

| Profile | Persona | Suggested jobs file |
|---|---|---|
| `student-001.json` | Beginner CS student, first internship | `backend-internships.json` |
| `dev-002-intermediate-backend.json` | Intermediate backend developer | `backend-platform.json` |
| `ml-003-aspiring-ml.json` | Aspiring AI/ML engineer | `ml-engineering.json` |
| `fe-004-frontend-to-fullstack.json` | Frontend → full-stack | `full-stack.json` |
| `career-005-self-taught.json` | Self-taught career changer | `junior-software-engineer.json` |

## CLI usage

### Quick start (offline, no API key)

Recorded fixture responses exist for `student-001` (`examples/mock-llm/plan-v1/student-001/`; see the README there). The older `examples/mock-llm/student-001/` fixtures predate the planning contract and are kept only as legacy fixtures:

```bash
npm run recommend -- --profile examples/profiles/student-001.json --jobs examples/jobs/backend-internships.json \
  --output outputs/student-001 --mock examples/mock-llm/plan-v1/student-001
npm run baseline -- --profile examples/profiles/student-001.json --jobs examples/jobs/backend-internships.json \
  --output outputs/baseline-001 --mock examples/mock-llm/plan-v1/student-001
npm run evaluate -- --structured outputs/student-001/report.json --baseline outputs/baseline-001/report.json \
  --profile examples/profiles/student-001.json --jobs examples/jobs/backend-internships.json
```

### Live runs

Drop `--mock …`. Live runs need credentials, call the configured LLM API, and send the profile and job
text to it. Use synthetic data or data from people who have **consented**.

```bash
npm run recommend -- --profile <profile.json> --jobs <jobs.json> --output outputs/<run>
npm run baseline  -- --profile <profile.json> --jobs <jobs.json> --output outputs/<baseline-run>
```

### Web UI (local testing)

```bash
npm run web          # then open http://localhost:3000
```

The page lets you pick or edit a profile and jobs JSON, choose **Structured**, **Baseline** or **Both** (side by
side), and pick any SoCLaaS chat model and its supported effort levels. It renders the Markdown report or the raw JSON.
Each run is saved to `outputs/web/<timestamp>-<profile>-<structured|baseline>/` with the same files as the CLI,
so web runs can go straight into `npm run evaluate`. The "mock" checkbox replays the student-001 fixtures offline.

Safety: the server listens on `127.0.0.1` only, rejects other `Host`/`Origin` headers (so other websites cannot
trigger paid runs), accepts JSON POSTs only, allows one run at a time, and only accepts models from the provider's own list.
The API key never reaches the browser. The page loads `marked` and `DOMPurify` from cdnjs to render Markdown;
without network access it shows plain text.

The web UI is a testing aid, not a product frontend. It has no accounts or persistence beyond the output folders.

### Behaviour

- Inputs are validated before any API call. Errors list field paths and messages but never the input values.
- Exit codes: `0` ok, `2` invalid input, `1` other failures (config, credentials, limits, malformed model output, validation).
- An existing non-empty output directory is never overwritten unless you pass `--overwrite`.
- Logs show ids, counts and token usage only; no profile contents.
- If a live run fails after spending tokens, `run-metadata.json` (with `outcome: "failed"`) and
  `raw-llm-outputs.json` are still written.

## Ready-to-start plans

Each structured recommendation is a ready-to-start plan (contract `plan-v1`, report schema v2).
Full details are in [`docs/planning-contract.md`](docs/planning-contract.md).

- **Core scope:** included features, explicit boundaries, and core-only milestones that include
  setup, testing, documentation and demo work.
- **Time plan (computed by code):** available hours (h/week × weeks), core hours (the sum of the
  core milestones), buffer (available − core), and a planning target of 70% of available hours.
  Plans above the target get a buffer warning and feasibility capped at 3. Plans above the
  available hours are rejected. Smaller plans are never inflated.
- **Optional stretch:** listed and estimated separately, never needed to finish the core.
- **First task:** one concrete action of at most 2 hours, inside a named core milestone, with an
  observable "done when" and any prerequisites.

The report says which project to **start with** (the top-ranked one) and keeps the alternatives.
Estimates are model proposals: code checks consistency, not realism. Schema-v1 reports remain
readable under a legacy notice, with no plan data inferred.

Hand-written planning examples for all five synthetic profiles (and a 4.5-hour budget) are in
`examples/planning/`.

## Output format

`recommend` writes to `--output`:

| File | Contents |
|---|---|
| `report.json` | `StructuredReport` (`src/schemas/recommendation.ts`): profile summary, requirements with excerpts and coverage, capability statuses, gaps with job evidence, up to 3 recommendations, rejected candidates with reasons, warnings and limitations |
| `report.md` | The human-readable report (profile summary, requirements, strengths, gaps, ranked recommendations with explanation, skills, MVP/stretch scope, effort, milestones, deliverables, limitations) |
| `run-metadata.json` | Timestamp, mode, model, token usage, per-call records, outcome |
| `raw-llm-outputs.json` | Raw model text per stage and attempt, for audit and reproducibility |

Each recommendation has `proposed_scores` (from the LLM), `score_adjustments` (from rules), the final
`scores`, and `weighted_score`, which code computes as `0.30·relevance + 0.25·personalization + 0.20·feasibility + 0.15·depth + 0.10·actionability`.

`report.json` is deterministic given the same raw model outputs. Labelled examples generated from the mock
fixtures are in `outputs/examples/`.

### Ranking rules (Stage E)

A candidate is **rejected** if it: targets no known gap; cites no job traceable through its gaps; has a
non-positive estimate; exceeds the hour budget (using milestone totals if they are larger); has more than 8 core
features; is two difficulty levels above the self-reported experience band; duplicates an existing project
without substantial additional scope; has no deliverable with a way to verify it; calls skills
verified/mastered; states hiring probabilities or guarantees; or scores below 2.5 weighted.

It is **penalised** (scores lowered, with the reason recorded) for: partially untraceable job claims, using
more than 85% of the budget, crowded scope, one-level difficulty stretch, or paid services despite a budget constraint.

Up to 3 distinct candidates are selected (near-duplicate titles are skipped). **If fewer are valid, fewer
are returned.** The list is never padded.

## Evaluation methodology

Full rubric: [`docs/evaluation-rubric.md`](docs/evaluation-rubric.md).

1. Run `recommend` and `baseline` per profile with identical inputs and model settings.
2. `npm run evaluate -- --structured … --baseline … --profile … --jobs …` writes:
   - `reviewer/blind-packet.md`: inputs, rubric, and outputs A and B in identical formatting (internal ids and scores removed)
   - `reviewer/ratings-template.json`: all ratings `null`
   - `coordinator/answer-key.json`: the A/B mapping (keep this from reviewers)
3. Reviewers fill in copies of the template (6 criteria rated 1–5, 2 counts, an overall preference, notes).
4. `npm run evaluate -- --ratings r1.json --ratings r2.json --key answer-key.json [--key …]` writes `summary.{json,md}`.
   Incomplete ratings are rejected, so the tool never invents a rating.
5. Optional `--llm-judge` (in step 2) adds LLM ratings, reported **separately** as a secondary signal. They are not independent proof.

**Comparing two pipeline versions.** `npm run evaluate -- --treatment new/report.json --control old/report.json --profile … --jobs …`
builds the same blind packet from two structured reports (schema v1 or v2), e.g. the planning contract against the
previous pipeline. The answer key records the comparison and any visible differences (caveats), and scoring reports
treatment − control. See [`docs/evaluation-rubric.md`](docs/evaluation-rubric.md#comparing-two-structured-reports-treatment-vs-control).

**Baseline design.** The baseline prompt is: *"Based on this student's profile and target jobs, recommend
three technical projects that would improve their portfolio."* It gets the same profile and job data, the same
model, effort and token limit, and the same untrusted-data safety rules. It gets no gap analysis, rubric or
ranking. It does return the same display fields via structured output so both systems render identically
in the blind packet. That likely makes the baseline slightly *stronger* than a free-text chat answer, so the
comparison is conservative.

## Slow provider failures

A transient provider error after a request has already taken at least 60 seconds ends that stage without an automatic retry. Quick transient failures keep the existing bounded retry policy. This prevents repeated multi-minute gateway failures; it is not a total-run deadline. The UI shows stage starts, retries and provider failures. Call records include request duration. Model settings, financial ceilings and planning rules are unchanged.

## Cost controls

- 3 calls per structured run, 1 per baseline run, and 1 per optional judge. No recursion and no multi-round generation.
- Web shortlist workflow: 3 calls for the shortlist plus 1 per idea the user chooses to plan, all inside the same per-run call limit and cost ceiling (they are not reset between steps).
- Hard limits on calls per run (retries count), input characters per call, and output tokens per call.
- Bounded retries for transient errors only. Refusals and truncation fail fast with a clear message.
- Malformed / schema-invalid output gets at most `LLM_MAX_PARSE_ATTEMPTS` attempts, then a clear error.
- Cost ceiling: before each call, the worst case (input estimate + full `max_tokens` output) is checked against
  `LLM_MAX_COST_USD`, and actual spend is checked after each call. The run stops with a clear error.
- If pricing is not configured, only token counts are reported; no cost is guessed.
- The model is never changed automatically. In particular, server-side model fallbacks are **not** enabled.

## Privacy and security

- Profiles, project descriptions and job descriptions are untrusted data. They are wrapped in
  `<untrusted_…>` blocks (with `<` escaped so they cannot close the block), and every prompt tells the model
  to ignore instructions inside them. Nothing from inputs is executed.
- Only the configured LLM API receives data, and only on live runs.
- API keys come from the environment, are redacted from logs and saved errors, and are never stored.
- `.env` and `outputs/*` are git-ignored (except the labelled examples).
- **Real users must give informed consent before their profile or materials are processed.** Raw outputs
  in `outputs/` can contain profile excerpts. Treat them as personal data and delete them when no longer needed.

## Testing

```bash
npm run typecheck
npm test            # 204 tests, no network, no API key needed
npm run build       # emits dist/ (node dist/cli.js … works the same)
RUN_LLM_INTEGRATION=1 npm run test:integration   # optional, live API, costs money; needs pricing + LLM_MAX_COST_USD
```

The default suite covers: valid and invalid profiles, empty histories, missing job descriptions, conflicting
or duplicate target roles, invalid time budgets, malformed LLM output, unknown job and gap ids, incorrect
weighted scores, duplicates, unrealistic scope, every rejection rule, file overwrite protection, missing
credentials, retry/call/cost limits, prompt-injection wrapping, blind-packet leakage and rating validation.

## Known limitations

- Evidence checks are lexical: an excerpt must appear verbatim in the input. A real but paraphrased citation is
  dropped (conservative), and a verbatim excerpt can still be over-interpreted.
- Claim detection (verified skills, hiring odds) uses regexes. It catches common phrasings, not all of them.
- The experience band is a crude heuristic from self-reported data.
- Duplicate detection uses title token overlap. Two differently named projects with the same substance can slip through.
- LLM outputs vary between runs (sampling parameters are not configurable on current models). Saved raw outputs
  make each report reproducible, but not each run.
- Hour estimates come from the model. Code checks them for consistency, not for accuracy.
- Mock fixtures exist only for `student-001`. The other four profiles need live runs.
- The live path has been run on SoCLaaS (`qwen3.8:27b`) for the synthetic `student-001` profile only. The Anthropic
  path has not been run live (no credentials were available). The SoCLaaS schema-in-prompt fallback is unit-tested,
  but it did not trigger on the successful live run.

## Future experiments

1. Run all 5 profiles live (structured + baseline, ideally 2 runs each) and collect ≥ 3 blind human reviews per packet.
2. Ablations: remove the gap-analysis stage, or the deterministic rules, to see which part carries any advantage.
3. Calibrate hour estimates against people who actually build the recommended projects.
4. Replace synthetic profiles with consenting real users and real postings.
5. Try a cheaper model for stages A–B if quality holds, measured with the same rubric.

See also [`docs/technical-summary.md`](docs/technical-summary.md).
