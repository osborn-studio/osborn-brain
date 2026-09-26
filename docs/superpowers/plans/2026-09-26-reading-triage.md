# Reading Triage (WP-B4) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A read-only §5.8 feedback-event projection, a policy-gated triage export for Alpha's Jev shadow, and a comparison report of local-reading-v2 selections vs Jev triage vs owner labels with denominators.

**Architecture:** `src/reading/` holds pure modules (`feedback-events.ts`, `triage-export.ts`, `triage-compare.ts`) over the existing `LocalConsoleStore` reads (reading plans, reading feedback, bridge `feedback_event` records, snapshots) and content policy. CLIs `brain-feedback-events` and `brain-reading-triage` are thin. Alpha's `judge-triage` mirrors `judge-wl`.

**Tech Stack:** Bun 1.3, TypeScript, `bun:test`, `ajv@8`. Alpha: Next/vitest.

Spec: `docs/superpowers/specs/2026-09-26-reading-triage-design.md`.

---

### Task 1: schemas
- `config/reading-triage-items.schema.json`, `config/reading-triage-answers.schema.json`, `config/feedback-event.schema.json` (draft-07, closed). `bun run docs:lint`. Commit.

### Task 2: feedback-event projection (TDD)
- Tests: every PA mapping, local mapping, phase, transitional `item_id`, exclusion of non-reading events, dedupe and order. RED → implement → GREEN → commit.

### Task 3: triage export (TDD)
- Tests: policy gate (public+cloud_allowed exported; others excluded with reason; restricted without title), truncation, schema validity, byte-identical rerun. RED → implement → GREEN → commit.

### Task 4: comparison (TDD)
- Tests: set arithmetic with denominators per stage, abstentions, unlabeled, Markdown shape. RED → implement → GREEN → commit.

### Task 5: CLIs
- `brain-feedback-events`, `brain-reading-triage export|compare`; argument validation; outputs outside the runtime root. `bun run verify`. Commit.

### Task 6: Alpha judge-triage (TDD)
- `src/lib/research/reading/triage.ts` (questions `triage/1.0`, request per item × active theses, parse, item-level triage), `judge-triage.ts` runner (budget, idempotency, retryable failures), script. `npm test`. Commit.

### Task 7: review + PRs
- Codex rounds until clean; PRs; bind + Auto-fix.
