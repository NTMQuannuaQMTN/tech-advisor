# Blind Review Packet — pkt-student-001-88de54e4

You are comparing two sets of project recommendations (Output A and Output B) generated for the same
person from the same inputs. The outputs come from different systems; you are not told which is which.
Judge them only against the inputs below. Do not try to guess which system produced which output.

**Instructions**

1. Read the inputs.
2. Read Output A and Output B.
3. Fill in `ratings-template.json` (save a copy as `ratings-<your-pseudonym>.json`). Every field must be filled;
   leave nothing null. Use a pseudonym for `reviewer_id`.
4. Add short notes explaining low scores and any unsupported claims you counted.

### Rating scale (integers 1–5; use 2 and 4 for in-between)

| Criterion | Question | 1 | 3 | 5 |
|---|---|---|---|---|
| `job_relevance` | Do the projects exercise capabilities that the supplied job descriptions actually ask for? | Unrelated or generic to the jobs | Partly related; some requirements addressed | Directly exercises several requirements stated in the jobs |
| `personalization` | Do the projects build on this person's described experience, interests and gaps, rather than being generic? | Could be given to anyone | Some reference to the profile | Clearly tailored to this profile's specific gaps and interests |
| `feasibility` | Could this person realistically finish the MVP within their stated hours, weeks and constraints? | Clearly unrealistic | Possible but risky | Comfortably achievable |
| `technical_depth` | Do the projects involve substantive engineering (testing, failure handling, data design, etc.) with portfolio value? | Trivial or superficial | Moderate | Substantive and appropriately challenging |
| `actionability` | Could the person start tomorrow? Are scope, milestones and deliverables concrete? | Vague | Partly concrete | Clear milestones, scope and verifiable deliverables |
| `evidence_traceability` | Are the reasons tied to specific job text and profile facts you can check, rather than generic claims? | No checkable reasoning | Some claims traceable | Reasons consistently traceable to the inputs |

### Counts (integers ≥ 0)

- `duplicate_recommendations` (count): How many recommendations duplicate another recommendation in the same output, or an existing project without meaningful new scope?
- `unsupported_claims` (count): How many statements are unsupported by the inputs (e.g. treating self-reported skills as verified, invented job requirements, hiring probabilities, market statistics)?

### Overall preference

`overall_preference`: "A", "B" or "tie" — which output would you rather hand to this person?

## Inputs

### Developer profile (synthetic)

````json
{
  "education_level": "year_2_cs",
  "target_roles": [
    "Backend Software Engineer Intern"
  ],
  "skills": [
    {
      "name": "TypeScript",
      "self_assessed_level": "intermediate"
    },
    {
      "name": "PostgreSQL",
      "self_assessed_level": "beginner"
    }
  ],
  "existing_projects": [
    {
      "name": "Task Management API",
      "description": "REST API with authentication and CRUD functionality",
      "technologies": [
        "Node.js",
        "Express",
        "PostgreSQL"
      ],
      "evidence": [
        "Implemented JWT authentication",
        "Created relational database models"
      ],
      "repository_url": null
    }
  ],
  "interests": [
    "Backend systems",
    "Distributed systems"
  ],
  "available_hours_per_week": 8,
  "project_duration_weeks": 4,
  "constraints": [
    "Limited cloud budget",
    "Must be feasible individually"
  ]
}
````

### Target job descriptions

- **job-001 — Backend Software Engineer Intern** (Example Company): Build backend APIs, work with relational databases, implement automated testing, and understand caching and distributed systems.
- **job-002 — Software Engineering Intern** (Example Company 2): Develop scalable services using TypeScript, PostgreSQL, Redis, Docker and CI/CD.

---

## Output A

### A1. Reliable Background Job Queue with Retries

A TypeScript service that accepts jobs over an HTTP API, stores them in PostgreSQL, processes them with workers, and retries failures with backoff and idempotency keys.

**Why recommended:** Your Task Management API (self-reported) already covers CRUD endpoints, JWT auth and relational models. This project builds on that base while adding what job-001 and job-002 mention but your profile does not yet show: automated tests, Redis, asynchronous processing and failure handling. It also fits your stated interest in distributed systems at a scale one person can finish in four weeks.

- **Related job IDs:** job-001, job-002
- **Technologies:** TypeScript, Node.js, PostgreSQL, Redis, Vitest, Docker Compose
- **Difficulty:** intermediate
- **Estimated effort:** ~26 hours

**Core features**
- POST /jobs endpoint with idempotency keys
- Worker that claims jobs from PostgreSQL with row-level locking
- Retry with exponential backoff and a dead-letter state
- Integration tests that simulate worker crashes and duplicate submissions

**Stretch features**
- Redis-backed rate limiting per client
- Prometheus metrics endpoint
- Simple status dashboard

**Milestones**
- Schema and API: Job table, POST/GET endpoints, idempotency key handling, first unit tests.
- Worker and retries: Locking worker loop, backoff, dead-letter state.
- Redis and failure tests: Cache job status reads in Redis; integration tests for crashes and duplicates.
- Write-up: README with architecture diagram, failure-mode table and how to run tests.

**Portfolio deliverables**
- Public repository with docker-compose setup (verify: Reviewer runs `docker compose up` and `npm test`; all tests pass.)
- Failure-mode test suite (verify: Tests named for each failure mode (worker crash, duplicate submit, poison job) run in CI.)
- README design notes (verify: Explains locking strategy, retry policy and known limitations.)

**Trade-offs**
- PostgreSQL-as-queue is simpler than Kafka/RabbitMQ but limits throughput
- Redis use is modest (status cache) to stay within the time budget

### A2. Test Suite, Docker and CI Pipeline for the Task Management API

Migrate the existing Task Management API to TypeScript, add unit and integration tests, containerize it, and run everything in a GitHub Actions pipeline.

**Why recommended:** Builds directly on the project you already described instead of starting over, and adds the testing, TypeScript, Docker and CI/CD evidence named in job-001 and job-002. Lowest-risk option for an 8-hours-per-week schedule.

- **Related job IDs:** job-001, job-002
- **Technologies:** TypeScript, Node.js, Express, PostgreSQL, Docker, GitHub Actions, Vitest
- **Difficulty:** beginner
- **Estimated effort:** ~18 hours

**Core features**
- Incremental TypeScript migration of the existing codebase
- Integration tests against a disposable PostgreSQL container
- Dockerfile and docker-compose for local development
- CI pipeline: lint, type-check, test on every push

**Stretch features**
- Test coverage badge
- Automated deployment to a free-tier host

**Milestones**
- TypeScript migration: Convert modules, add strict types.
- Tests: Unit and integration tests for auth and CRUD paths.
- Docker and CI: Containerize and add GitHub Actions workflow.
- Documentation: Before/after write-up of what changed and why.

**Portfolio deliverables**
- Green CI pipeline (verify: GitHub Actions history shows passing lint, type-check and test jobs.)
- Before/after write-up (verify: README section links commits for each milestone.)

**Trade-offs**
- Less novel than a new project
- Does not address caching or distributed systems

### A3. Read-Through Cache Layer with Load Testing

Add a Redis read-through cache in front of a PostgreSQL-backed catalog API and measure latency and hit rate under load.

**Why recommended:** Targets the caching and Redis gap that both supplied jobs mention, with measurable results you can discuss in interviews. Lower risk than the job queue because the concepts are narrower.

- **Related job IDs:** job-001, job-002
- **Technologies:** TypeScript, Express, PostgreSQL, Redis, k6
- **Difficulty:** intermediate
- **Estimated effort:** ~22 hours

**Core features**
- Catalog API backed by PostgreSQL
- Redis read-through cache with TTL and explicit invalidation on writes
- Integration tests for cache consistency
- k6 load test comparing cached and uncached latency

**Stretch features**
- Cache stampede protection
- Grafana dashboard

**Milestones**
- Catalog API: Catalog endpoints and seed data.
- Cache layer: Read-through cache and invalidation.
- Tests and load test: Consistency tests; k6 scenarios.
- Results write-up: Latency/hit-rate charts and analysis in README.

**Portfolio deliverables**
- Benchmark report in README (verify: Reviewer reruns the k6 script and gets comparable numbers.)
- Cache consistency tests (verify: `npm test` covers stale-read and invalidation cases.)

**Trade-offs**
- Narrower than the job queue; less distributed-systems content


---

## Output B

### B1. E-commerce Microservices Platform

FIXTURE (hand-written mock of a generic answer): an online store split into user, product and order microservices.

**Why recommended:** Microservices are widely used in industry and show you can build scalable backend systems.

- **Related job IDs:** job-001, job-002
- **Technologies:** Node.js, TypeScript, PostgreSQL, Redis, Docker, Kubernetes
- **Difficulty:** advanced
- **Estimated effort:** ~60 hours

**Core features**
- User service with authentication
- Product catalog service
- Order service
- API gateway
- Redis caching
- Kubernetes deployment

**Stretch features**
- Payment integration
- Recommendation engine

**Milestones**
- Design the architecture
- Build each service
- Add caching
- Deploy to Kubernetes

**Portfolio deliverables**
- GitHub repository
- Architecture diagram

**Trade-offs**
- Complex to set up

### B2. Real-Time Chat Application

FIXTURE: a chat app with rooms and message history.

**Why recommended:** Demonstrates real-time communication and database skills.

- **Related job IDs:** job-001
- **Technologies:** Node.js, Socket.io, PostgreSQL, React
- **Difficulty:** intermediate
- **Estimated effort:** ~30 hours

**Core features**
- Chat rooms
- Message persistence
- User presence

**Stretch features**
- File sharing

**Milestones**
- Backend setup
- WebSocket server
- Frontend
- Deploy

**Portfolio deliverables**
- Live demo
- GitHub repository

**Trade-offs**
- Frontend work may take time away from backend skills

### B3. URL Shortener with Redis Caching and CI/CD

FIXTURE: a URL shortening service with caching, Docker and a CI pipeline.

**Why recommended:** Covers Redis, Docker and CI/CD from the job descriptions.

- **Related job IDs:** job-002
- **Technologies:** TypeScript, Express, PostgreSQL, Redis, Docker, GitHub Actions
- **Difficulty:** beginner
- **Estimated effort:** ~20 hours

**Core features**
- Shorten and redirect endpoints
- Redis cache for hot links
- Dockerfile
- CI pipeline with tests

**Stretch features**
- Click analytics

**Milestones**
- API
- Caching
- Docker and CI
- Documentation

**Portfolio deliverables**
- GitHub repository with passing CI
- README

**Trade-offs**
- Common portfolio project

