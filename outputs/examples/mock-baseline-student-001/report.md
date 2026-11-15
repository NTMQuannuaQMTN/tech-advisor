# Baseline Recommendations — student-001

> Generic single-prompt baseline (no gap analysis, no ranking pipeline). Synthetic test inputs. **Mock run.**

**Prompt:** Based on this student's profile and target jobs, recommend three technical projects that would improve their portfolio.

**Model:** claude-opus-5-5

## 1. E-commerce Microservices Platform

FIXTURE (hand-written mock of a generic answer): an online store split into user, product and order microservices.

**Why:** Microservices are widely used in industry and show you can build scalable backend systems.

- **Jobs:** job-001, job-002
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

## 2. Real-Time Chat Application

FIXTURE: a chat app with rooms and message history.

**Why:** Demonstrates real-time communication and database skills.

- **Jobs:** job-001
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

## 3. URL Shortener with Redis Caching and CI/CD

FIXTURE: a URL shortening service with caching, Docker and a CI pipeline.

**Why:** Covers Redis, Docker and CI/CD from the job descriptions.

- **Jobs:** job-002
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
