# Mock LLM responses for the plan-v1 contract (hand-written fixtures)

**Manually authored, not model output.** `--mock examples/mock-llm/plan-v1/student-001` replays these
files so the CLI, web UI and tests run offline. They demonstrate the ready-to-start planning contract
(`docs/planning-contract.md`); they say nothing about how well a real model follows it.

- `analyze-jobs.json`, `analyze-profile.json`, `baseline.json`, `llm-judge.json`: byte-identical copies of
  the legacy fixtures in `../student-001/` (those stages did not change).
- `generate-candidates.json`: rewritten for plan-v1 (core milestones with ids and work types, scope
  boundaries, separately estimated stretch work, and a first task). As before, several candidates are
  deliberately wrong (`FIXTURE NOTE`) to exercise rejection rules.

The legacy fixtures in `../student-001/` are kept byte-for-byte. Their candidate stage predates plan-v1,
so replaying it through the current pipeline fails schema validation; nothing is filled in for it.

## Shortlist workflow fixtures (hand-written, not model output)

Used by the web UI's shortlist → selection flow (`--mock`-style replay; see the main README):

- `analyze-profile-compact.json`: the compact-analysis equivalent of `analyze-profile.json`, with the same deliberate
  faults (an unsupported Docker quote that must be dropped and downgraded, a gap citing unknown `req-99` that must be
  dropped) plus an unknown quote id (`q99`) that must be ignored.
- `generate-concepts.json`: six provisional concepts. `concept-5` targets only the dropped gap and must not be
  selectable; `concept-4` is ambitious (its plan is over budget and must be rejected); `concept-6` is a near-duplicate
  of `concept-1` and is shown with an advisory.
- `generate-plan.<concept-id>.json`: the full plan replayed for each selectable concept. They reuse the recorded
  `generate-candidates.json` candidates (`cand-1`, `cand-2`, `cand-3`, `cand-4`, `cand-6`) with the concept id.
  The mock transport picks `<stage>.<fixtureKey>.json` when a request names a fixture key; live transports ignore it.
