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
