# Ready-to-Start Planning Contract (plan-v1)

Every **newly generated** structured recommendation is a plan the student can start immediately:
a small core project, clearly separated optional stretch work, a visible time buffer, and one
concrete first task. Reports that use this contract have `schema_version: "2"` and
`planning_policy.contract_version: "plan-v1"`.

> **Limits.** Code checks that the plan is *internally consistent* (totals, references, limits,
> separation). It cannot check that an estimate is realistic or that a task is genuinely useful.
> All hour figures are model proposals until real projects are timed.

## Fields

Existing fields are reused, and their meaning is now explicit. New fields are added only where nothing existed.

| Field | Meaning | Who sets it |
|---|---|---|
| `core_features` | Features **included** in the core project. | model |
| `scope_boundaries` *(new)* | What the core deliberately does **not** include. At least one item is required. | model |
| `milestones[]` | **Core work only**, in order. Each has `id` (`M1`, `M2`, …), `title`, `description`, `estimated_hours` and `work_types` ⊆ {setup, implementation, testing, documentation, demo}. Setup, testing, documentation and demo work belong here, inside the estimate. | model |
| `estimated_hours` | **Core hours** = the exact sum of core milestone hours (within ±0.25 h). Excludes stretch and buffer. In the report it is replaced by the code-computed milestone total. | model (proposal) → code |
| `portfolio_deliverables[]` | **Core completion criteria**, each with `how_to_verify`. None may require stretch work. | model |
| `stretch_features` | Optional additions **beyond** the core. Never in core milestones, deliverables or the first task. | model |
| `stretch_estimated_hours` *(new)* | Combined estimate for all stretch items, or `null`. Labelled separately; never added to core hours or buffer. | model |
| `first_task` *(new)* | `{title, milestone_id, estimated_hours, done_when, prerequisites[]}`: one specific action, at most 2 h, **inside** the linked milestone's hours (never extra), with an observable completion condition. | model |
| `plan` *(new, report only)* | `{available_hours, target_fraction, target_core_hours, core_hours, buffer_hours, buffer_percent, within_target, model_estimated_core_hours, stretch_estimated_hours}`. | **code** |

## Time accounting (code)

```
available_hours   = hours_per_week × weeks                 (from the profile)
target_core_hours = round2(available_hours × 0.70)          (planning target)
core_hours        = round2(Σ core milestone hours)          (first task already inside)
buffer_hours      = max(0, round2(available_hours − core_hours))
buffer_percent    = round-half-up(buffer / available_hours × 100), floored at 0
within_target     = core_hours ≤ target_core_hours
```

All plan numbers are rounded to 2 decimals, so 1.1 + 1.1 + 1.1 is shown as 3.3. `buffer_percent` is
computed on exact hundredths of an hour (`computeBufferPercent` in `src/services/plan.ts`), so float
noise cannot move it across a .5 boundary: 3 h of 24 h is 12.5% → **13**, 0.05 h of 10 h is 0.5% → **1**,
10.5 h of 31.5 h is 33.3% → **33**. An over-budget plan has 0 h / 0% buffer; the hard-budget violation is
reported separately and is never hidden by that floor.

The same function is used by the calculator (which writes the report) and by the report validator. The
validator recomputes the expected percentage from **authoritative values only**: the budget given to
the validator (the profile's hours) and the recomputed core milestone total. It does not trust the
report's own `available_hours`, `core_hours` or `buffer_hours`, so corrupting them cannot make a wrong
percentage look right. A budget that is not a positive finite number is reported as an issue
("validation budget … is not a positive number of hours"); no NaN or Infinity comparison can pass.

**70% is a planning target, not a validated effort figure and not a quota.**

| Core hours | Outcome |
|---|---|
| ≤ 70% of available | Accepted as proposed. A smaller plan is **not** inflated to fill the target. |
| > 70% and ≤ 100% | Accepted, with a buffer warning ("above the 70% planning target … only X h of buffer") and **feasibility capped at 3**. It is never shown as comfortably feasible. |
| > 100% | **Rejected** ("exceeds time budget"). |

Code never rescales milestone hours to reach the target. The prompt asks the model to shrink
*scope*, not numbers.

## Rejections and warnings

A candidate is **rejected**, and listed under "Candidates not recommended" with its reasons, if:

- the core estimate differs from the milestone total by more than 0.25 h, with a specific message
  when the difference equals the first-task hours (the first task was counted twice);
- a milestone has no id, a duplicate id or non-positive hours;
- core hours exceed the available hours;
- `scope_boundaries` is empty;
- a stretch item is also a core feature (exact or similar wording);
- core text requires or implements stretch work, or names a full stretch item as core work without
  excluding it (see [Stretch separation](#stretch-separation));
- `stretch_estimated_hours` is present but not positive;
- the first task is missing or incomplete, references an unknown milestone, has hours ≤ 0 or > 2 or
  more than its milestone or the core, is "set up everything", is study-only with no observable
  output, or has a non-observable `done_when`.

A **warning** is added, and feasibility is lowered, when:

- core hours are above the 70% target (feasibility capped at 3);
- core milestones cover no setup, testing, documentation or demo work (feasibility −1);
- core text mentions stretch work in a way the checker cannot resolve (no score change; see below).

The first-task heuristics are deliberately narrow keyword checks. They catch obviously vague tasks
("Learn backend development", "Set up everything"), not every weak one.

Missing plan information is **never fabricated**. If no candidate satisfies the contract, fewer
(or zero) recommendations are returned, with a warning.

## Stretch separation

Stretch work must stay out of the core, but **mentioning** it, especially to exclude it, is fine.
`src/services/stretch-separation.ts` checks core feature names (for "stretch" wording only), milestone
titles and descriptions, deliverables and their verification, and the first task's title, completion
condition and prerequisites. Each field is checked on its own, and each mention is judged only within
**its own sentence**, so an exclusion of one item never cancels a requirement stated for another.

**1. Duplication (unchanged).** A stretch item that is also a core feature (same or ≥ 0.6-similar
wording) is rejected, whatever else the plan says.

**2. Mentions in core text.** Each mention gets a reference strength and a statement class.

| Reference | Examples |
|---|---|
| `item`: the full stretch item text (whole words) | "Metrics endpoint with job counts by status" |
| `explicit`: "stretch work/items/features…", or an item's head phrase written as "optional …"/"stretch …" | "the stretch features", "the optional metrics endpoint" |
| `partial`: only the item's head phrase (text before "with/that/for/…") | "metrics endpoint" |

| Statement class | Recognised by (sentence-scoped patterns) |
|---|---|
| `excluded` | A negation directly governs the mention ("do not implement X", "no X", "without X", "out of scope: X"), or the mention is followed by an exclusion predicate ("X is excluded / optional / deferred / not required for the core / out of scope", "X (optional)", "X as future work", "X … only after the core"), and nothing **after** it in the sentence states requirement-like work. |
| `excluded-but-unclear` | Excluded, but the rest of the sentence also states requirement-like work ("Stretch work is excluded, but M3 requires it"). Pronouns are not resolved. |
| `requires` | A requirement/implementation phrase governs the mention: "implement/build/add/finish/test for/call/requires/uses … X", "until/after/once X …", "X is implemented / must be built / is required / is not optional". |
| `unclear` | None of the above. |

| | excluded | excluded-but-unclear | requires | unclear |
|---|---|---|---|---|
| `item` | accept | **warning** | **reject** | **reject** (named as core work without exclusion) |
| `explicit` | accept | **warning** | **reject** | **warning** |
| `partial` | accept | **warning** | **warning** | **warning** |

A negated sentence is **not** an exclusion by default: "Do not finish the demo until the optional
metrics endpoint is implemented" is rejected, because the negation governs *finish the demo*, not the
endpoint, and "until … is implemented" states a requirement. Mentions in a list ("do not implement the
reaper or the metrics endpoint") share the classification of the first item.

Warnings say the checker could not tell whether the core depends on the mention. They do not claim a
dependency and do not change scores.

**What this establishes, and what it does not.** Duplication is checked exactly as before. Rejections
are raised only for a certain reference with a stated requirement, or for a full stretch item named as
core work without exclusion. Everything else is a pattern match on wording. It cannot resolve pronouns
("…, but M3 requires it" → warning), references that span sentences, paraphrases that share no words with
the item, or requirements expressed with verbs outside the documented list (→ warning or no detection).
It is not a semantic check, and no model is called.

## Leading recommendation

Ranking is unchanged: the same weights, rules and tie-breaks. The report says "Start with #1 …"
and links to its first task. Alternatives are kept and labelled. Rankings are a planning aid, not a
prediction of hiring outcomes.

## Plans for a selected shortlist idea

In the web UI's shortlist workflow, only the idea the user selects is planned. Its plan uses this contract unchanged
(same prompt blocks, same `evaluateCandidate` rules and penalties, same weighted-score minimum, same final report
validation). The report carries a `selection` record, holds at most that one plan, and is described as the selected
project's validated plan; it was not ranked against the other ideas, which were never planned. Shortlist ideas
themselves carry no hours, buffer, milestones or scores, so none of these figures exist until an idea is planned.

## Historical outputs

- **Schema-v1 reports stay readable.** `AnyStructuredReportSchema` accepts v1 and v2, and the
  validator dispatches on `schema_version`. v1 reports render under a "Legacy report (schema v1)"
  notice. No first task, boundaries, buffer or stretch estimate is inferred for them, and no
  conversion path exists.
- Saved raw outputs, reports, packets and ratings are untouched. Legacy candidate fixtures
  (`examples/mock-llm/student-001/`) cannot be replayed through the plan-v1 pipeline: they fail
  schema validation, by design.
- The **generic baseline is unchanged**: same prompt, schema and rendering. It has no plan fields,
  and blind packets show plan lines only for outputs that actually contain them.

## Run metadata

`run-metadata.json` now also records:

- `versions`: report schema version, plan contract version and per-stage prompt versions;
- `input_sha256`: hashes of the validated profile and jobs as serialized by the app (not of the raw file bytes);
- `requested_settings`: the provider, model, effort, token, timeout, retry and cost settings this
  app requested, plus the SoCLaaS structured-output setting;
- `provider_defaults_not_recorded`: what the app does not send (e.g. sampling parameters), whose
  values are unknown.
