# Mock LLM responses (hand-written fixtures)

These JSON files are **hand-written fixtures**, not real model output. `--mock <dir>` replays
`<dir>/<stage>.json` for each pipeline stage so the CLI can run offline and tests stay deterministic.

They only match `examples/profiles/student-001.json` + `examples/jobs/backend-internships.json`.

Several entries are deliberately wrong (marked `FIXTURE NOTE`) to exercise the deterministic safeguards:
a hallucinated job excerpt, an unverifiable project claim, a gap referencing an unknown requirement,
an over-budget project, a duplicate of an existing project, a near-duplicate candidate, and a
candidate containing an invented hiring probability.
