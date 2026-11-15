# Project Recommendations — student-001

> **Synthetic data.** This report was generated from synthetic test inputs.
>
> **Mock run.** Generated from recorded fixture responses, not a live model call.

## 1. Profile summary

- **Target roles:** Backend Software Engineer Intern
- **Time budget:** 8 h/week × 4 weeks = 32 hours
- **Self-reported experience band (heuristic):** intermediate
- **Model:** claude-opus-5-5

## 2. Target-role requirements (from the supplied job descriptions only)

| ID | Requirement | Category | Type | Jobs | Evidence |
|---|---|---|---|---|---|
| req-1 | Backend API / service development | practical capability | explicit | job-001, job-002 (2 of 2 supplied job description(s)) | job-001: “Build backend APIs” · job-002: “Develop scalable services” |
| req-2 | Relational databases (PostgreSQL) | technical skill | explicit | job-001, job-002 (2 of 2 supplied job description(s)) | job-001: “work with relational databases” · job-002: “PostgreSQL” |
| req-3 | Automated testing | engineering concept | explicit | job-001 (1 of 2 supplied job description(s)) | job-001: “implement automated testing” |
| req-4 | Caching | engineering concept | explicit | job-001 (1 of 2 supplied job description(s)) | job-001: “understand caching” |
| req-5 | Redis | tool or framework | explicit | job-002 (1 of 2 supplied job description(s)) | job-002: “Redis” |
| req-6 | Distributed systems fundamentals | engineering concept | explicit | job-001 (1 of 2 supplied job description(s)) | job-001: “understand caching and distributed systems” |
| req-7 | TypeScript | technical skill | explicit | job-002 (1 of 2 supplied job description(s)) | job-002: “TypeScript” |
| req-8 | Docker | tool or framework | explicit | job-002 (1 of 2 supplied job description(s)) | job-002: “Docker” |
| req-9 | CI/CD | practical capability | explicit | job-002 (1 of 2 supplied job description(s)) | job-002: “CI/CD” |
| req-10 | Designing for scalability | engineering concept | inferred | job-002 (1 of 2 supplied job description(s)) | job-002: “scalable services” |

## 3. Existing strengths

These come from the user's own descriptions and have not been independently verified.

- REST API development (described in user-provided project: Task Management API; not independently verified)
- Relational data modeling (described in user-provided project: Task Management API; not independently verified)

<details><summary>Capability status detail</summary>

| Capability | Status | Profile evidence |
|---|---|---|
| REST API development | Described in user's projects (unverified) | Task Management API: “REST API with authentication and CRUD functionality” |
| Relational data modeling | Described in user's projects (unverified) | Task Management API: “Created relational database models” · PostgreSQL: “PostgreSQL” |
| TypeScript | Claimed skill only | TypeScript: “TypeScript” |
| Automated testing | Not evidenced | — |
| Caching / Redis | Not evidenced | — |
| Distributed systems | Not evidenced | — |
| Docker | Not evidenced | — |
| CI/CD | Not evidenced | — |

</details>

## 4. Potential capability gaps

| ID | Capability | Classification | Priority | Confidence | Jobs | Why it matters |
|---|---|---|---|---|---|---|
| gap-2 | Caching with Redis | not evidenced | high | medium | job-001, job-002 | job-001 mentions understanding caching and job-002 lists Redis; the profile mentions neither. |
| gap-1 | Automated testing of backend services | not evidenced | high | medium | job-001 | job-001 explicitly asks candidates to implement automated testing, and none of the described projects mention tests. |
| gap-4 | TypeScript used in a backend project | claimed only | medium | medium | job-002, job-001 | job-002 names TypeScript; the user's only described backend project lists Node.js and Express without TypeScript. |
| gap-3 | Containerization and CI/CD | not evidenced | medium | medium | job-002 | job-002 lists Docker and CI/CD among the tools used to develop its services. |
| gap-5 | Distributed systems fundamentals (asynchronous processing, failure handling) | not evidenced | medium | low | job-001, job-002 | job-001 asks for an understanding of distributed systems and job-002 for scalable services; the profile shows interest but no described project work. |

**Uncertainties**

- No repository link is provided, so code quality and testing practices cannot be assessed.
- Depth of PostgreSQL experience beyond basic models is unclear (self-assessed beginner).
- It is not stated whether TypeScript was used in any project.

## 5. Ranked project recommendations

### 1. Reliable Background Job Queue with Retries

A TypeScript service that accepts jobs over an HTTP API, stores them in PostgreSQL, processes them with workers, and retries failures with backoff and idempotency keys.

**Why this fits you.** Your Task Management API (self-reported) already covers CRUD endpoints, JWT auth and relational models. This project builds on that base while adding what job-001 and job-002 mention but your profile does not yet show: automated tests, Redis, asynchronous processing and failure handling. It also fits your stated interest in distributed systems at a scale one person can finish in four weeks.

- **Targets gaps:** gap-1: Automated testing of backend services; gap-2: Caching with Redis; gap-4: TypeScript used in a backend project; gap-5: Distributed systems fundamentals (asynchronous processing, failure handling)
- **Supported by jobs:** job-001, job-002
- **Matches interests:** Backend systems, Distributed systems
- **Required technical skills:** TypeScript, Node.js, PostgreSQL, Redis, Vitest, Docker Compose
- **Difficulty:** intermediate
- **Estimated effort:** ~26 hours of a 32-hour budget (8 h/week × 4 weeks)

**MVP scope (core features)**
- POST /jobs endpoint with idempotency keys
- Worker that claims jobs from PostgreSQL with row-level locking
- Retry with exponential backoff and a dead-letter state
- Integration tests that simulate worker crashes and duplicate submissions

**Stretch features**
- Redis-backed rate limiting per client
- Prometheus metrics endpoint
- Simple status dashboard

**Suggested milestones**
1. **Schema and API** (~7h): Job table, POST/GET endpoints, idempotency key handling, first unit tests.
2. **Worker and retries** (~8h): Locking worker loop, backoff, dead-letter state.
3. **Redis and failure tests** (~7h): Cache job status reads in Redis; integration tests for crashes and duplicates.
4. **Write-up** (~4h): README with architecture diagram, failure-mode table and how to run tests.

**Portfolio deliverables**
- Public repository with docker-compose setup — _verify:_ Reviewer runs `docker compose up` and `npm test`; all tests pass.
- Failure-mode test suite — _verify:_ Tests named for each failure mode (worker crash, duplicate submit, poison job) run in CI.
- README design notes — _verify:_ Explains locking strategy, retry policy and known limitations.

**Trade-offs**
- PostgreSQL-as-queue is simpler than Kafka/RabbitMQ but limits throughput
- Redis use is modest (status cache) to stay within the time budget

**Feasibility notes**
_None._

<details><summary>Rubric scores (weighted 4.7 / 5 — a relative ranking aid, not a measure of employability)</summary>

| Criterion | Weight | Score | Adjustment |
|---|---:|---:|---|
| job_relevance | 30% | 5 |  |
| personalization | 25% | 5 |  |
| feasibility | 20% | 4 |  |
| technical_depth | 15% | 5 |  |
| actionability | 10% | 4 |  |

Exercises testing, PostgreSQL, Redis, TypeScript and distributed-systems concepts named across both jobs; scoped to fit 32 hours.

</details>

### 2. Test Suite, Docker and CI Pipeline for the Task Management API

Migrate the existing Task Management API to TypeScript, add unit and integration tests, containerize it, and run everything in a GitHub Actions pipeline.

**Why this fits you.** Builds directly on the project you already described instead of starting over, and adds the testing, TypeScript, Docker and CI/CD evidence named in job-001 and job-002. Lowest-risk option for an 8-hours-per-week schedule.

- **Targets gaps:** gap-1: Automated testing of backend services; gap-3: Containerization and CI/CD; gap-4: TypeScript used in a backend project
- **Supported by jobs:** job-001, job-002
- **Matches interests:** Backend systems
- **Required technical skills:** TypeScript, Node.js, Express, PostgreSQL, Docker, GitHub Actions, Vitest
- **Difficulty:** beginner
- **Estimated effort:** ~18 hours of a 32-hour budget (8 h/week × 4 weeks)

**MVP scope (core features)**
- Incremental TypeScript migration of the existing codebase
- Integration tests against a disposable PostgreSQL container
- Dockerfile and docker-compose for local development
- CI pipeline: lint, type-check, test on every push

**Stretch features**
- Test coverage badge
- Automated deployment to a free-tier host

**Suggested milestones**
1. **TypeScript migration** (~6h): Convert modules, add strict types.
2. **Tests** (~6h): Unit and integration tests for auth and CRUD paths.
3. **Docker and CI** (~4h): Containerize and add GitHub Actions workflow.
4. **Documentation** (~2h): Before/after write-up of what changed and why.

**Portfolio deliverables**
- Green CI pipeline — _verify:_ GitHub Actions history shows passing lint, type-check and test jobs.
- Before/after write-up — _verify:_ README section links commits for each milestone.

**Trade-offs**
- Less novel than a new project
- Does not address caching or distributed systems

**Feasibility notes**
- Extends existing project "Task Management API": Adds a TypeScript migration, an automated test suite, containerization and a CI pipeline, none of which the current project description includes.

<details><summary>Rubric scores (weighted 4.4 / 5 — a relative ranking aid, not a measure of employability)</summary>

| Criterion | Weight | Score | Adjustment |
|---|---:|---:|---|
| job_relevance | 30% | 4 |  |
| personalization | 25% | 5 |  |
| feasibility | 20% | 5 |  |
| technical_depth | 15% | 3 |  |
| actionability | 10% | 5 |  |

Highly feasible and personal; moderate depth.

</details>

### 3. Read-Through Cache Layer with Load Testing

Add a Redis read-through cache in front of a PostgreSQL-backed catalog API and measure latency and hit rate under load.

**Why this fits you.** Targets the caching and Redis gap that both supplied jobs mention, with measurable results you can discuss in interviews. Lower risk than the job queue because the concepts are narrower.

- **Targets gaps:** gap-2: Caching with Redis; gap-1: Automated testing of backend services
- **Supported by jobs:** job-001, job-002
- **Matches interests:** Backend systems
- **Required technical skills:** TypeScript, Express, PostgreSQL, Redis, k6
- **Difficulty:** intermediate
- **Estimated effort:** ~22 hours of a 32-hour budget (8 h/week × 4 weeks)

**MVP scope (core features)**
- Catalog API backed by PostgreSQL
- Redis read-through cache with TTL and explicit invalidation on writes
- Integration tests for cache consistency
- k6 load test comparing cached and uncached latency

**Stretch features**
- Cache stampede protection
- Grafana dashboard

**Suggested milestones**
1. **Catalog API** (~6h): Catalog endpoints and seed data.
2. **Cache layer** (~7h): Read-through cache and invalidation.
3. **Tests and load test** (~6h): Consistency tests; k6 scenarios.
4. **Results write-up** (~3h): Latency/hit-rate charts and analysis in README.

**Portfolio deliverables**
- Benchmark report in README — _verify:_ Reviewer reruns the k6 script and gets comparable numbers.
- Cache consistency tests — _verify:_ `npm test` covers stale-read and invalidation cases.

**Trade-offs**
- Narrower than the job queue; less distributed-systems content

**Feasibility notes**
_None._

<details><summary>Rubric scores (weighted 4.4 / 5 — a relative ranking aid, not a measure of employability)</summary>

| Criterion | Weight | Score | Adjustment |
|---|---:|---:|---|
| job_relevance | 30% | 5 |  |
| personalization | 25% | 4 |  |
| feasibility | 20% | 4 |  |
| technical_depth | 15% | 4 |  |
| actionability | 10% | 5 |  |

Strong overlap with caching/Redis/testing requirements; very concrete milestones.

</details>


## 6. Candidates not recommended

- **Distributed Key-Value Store with Raft Consensus** (cand-4): exceeds time budget (60h estimated vs 32h available)
- **Task Management API v2** (cand-5): duplicates existing project "Task Management API" without meaningful additional scope
- **Rate-Limited Public Status API** (cand-7): states hiring probabilities or guarantees ("70% higher chance")
- **Background Job Queue with Retries** (cand-6): near-duplicate of higher-ranked recommendation "Reliable Background Job Queue with Retries"

## 7. Limitations and uncertainty

- Skills are self-assessed claims and projects are user-provided descriptions; nothing was independently verified.
- Job requirements come only from the 2 supplied job description(s) and may not represent other employers or the wider market.
- Scores are rubric judgements proposed by an LLM and adjusted by fixed rules. They are not objective measurements of employability and do not predict hiring outcomes.
- The weighted score uses fixed weights (job_relevance 30%, personalization 25%, feasibility 20%, technical_depth 15%, actionability 10%); candidates below 2.5 are not recommended.
- Time estimates are approximate and assume the stated weekly availability is sustained.
- The experience band ("intermediate") is a rough heuristic from self-reported data, used only to flag over-complex projects.
- LLM outputs are not deterministic; re-running may produce different recommendations. Raw model outputs are saved alongside this report.
- Input profile and/or job descriptions are SYNTHETIC test data, not a real person or live vacancies.
- MOCK RUN: generated from recorded fixture responses, not a live model call.

<details><summary>Processing warnings (5)</summary>

- Requirement req-11: removed evidence whose excerpt is not found in job-002.
- Dropped requirement req-11 ("Kubernetes"): no verifiable evidence in the supplied job descriptions.
- Capability "Docker": removed profile evidence not found in the profile.
- Capability "Docker": status downgraded from demonstrated_from_user_description to not_evidenced (no supporting excerpt).
- Dropped gap gap-6 ("Kubernetes"): it references no known requirement.

</details>
