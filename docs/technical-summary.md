# Technical Summary: Recommendation Engine v0

**What it is.** A TypeScript CLI that turns a developer profile and target job descriptions into up to
three ranked, evidence-linked portfolio project recommendations. It also runs a generic single-prompt
baseline and supports blind human comparison of the two.

**Architecture.** Three LLM calls with structured JSON output (Anthropic SDK + Zod), each followed by
deterministic TypeScript checks:

| Stage | LLM does | Code enforces |
|---|---|---|
| A. Jobs | Extract requirements with verbatim excerpts | Excerpt must exist in the cited job; coverage = k of n postings |
| B+C. Profile & gaps | Status per capability; prioritized gaps | Profile excerpts must exist; "demonstrated" needs a project excerpt; gaps must cite known requirements |
| D. Candidates | 5–7 projects with proposed 1–5 scores | (none at this stage) |
| E. Ranking | — | 11 rejection rules + near-duplicate filtering, 5 penalties, fixed-weight score, top 3, no padding |
| F. Validation | — | Schema, references, score math, budget, claims, duplicates |

**Cost and safety.** Per-run call cap, input/output limits, bounded retries, a cost ceiling (when pricing is
set), no silent model switching, untrusted-input wrapping, no PII fields accepted, no profile content in logs.

**Evaluation.** Same-model baseline; blind A/B packet with seeded assignment; human ratings on six 1–5
criteria plus two counts; the scorer refuses incomplete ratings; an optional LLM judge is reported separately.

**Status.** 125 offline tests pass. Verified end to end with mock responses (CLI and web UI) and live on NUS SoCLaaS
(`qwen3.8:27b`) for one synthetic profile: the structured run took ~5.5 min and ~$0.05, the baseline ~1 min and ~$0.01.
The Anthropic path is implemented but not run live. No evaluation results exist yet.

**Main limitations.** Lexical evidence matching and regex claim detection; heuristic experience band;
model-estimated hours; mock fixtures for one profile only; synthetic data only.

**Next experiments.** Live runs on all 5 profiles, ≥ 3 blind reviewers per packet, ablations of the gap
stage and of the rules, and then consenting real users.
