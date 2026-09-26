# Wiki Page Generator (WP-B2) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Generate company pages and one theme page in `<vault>/wiki/` from an Alpha public Source pack, with byte-span citations that resolve back to the pack, using the existing `PipelineProvider`, idempotent by content hash.

**Architecture:** Alpha exports a self-describing JSON pack (public Sources + in-scope companies). Brain validates the pack (schema, content hashes), plans pages, asks the provider for assertions with verbatim quotes, locates each quote byte-exactly in the Source text to mint `^[source:<id>@<version>#<start>-<end>]`, renders Markdown with B1 frontmatter plus `input_hash`, writes atomically under `wiki/entities` and `wiki/themes`, and appends `log.md`. Pages whose `input_hash` is unchanged are never regenerated.

**Tech Stack:** Bun 1.3, TypeScript, `bun:test`, `ajv@8`, `yaml@2.9`, Biome. Alpha side: Next/vitest, Supabase mock.

Spec: `docs/superpowers/specs/2026-09-26-wiki-page-generator-design.md`.

---

### Task 1: Contract schemas

**Files:**
- Create: `config/alpha-wiki-source-pack.schema.json`, `config/wiki-page-output.schema.json`

- [ ] **Step 1: Write both schemas** (draft-07, every object `additionalProperties: false`; the output schema must pass `strictOutputValidator`).
- [ ] **Step 2: Run `bun run docs:lint`** → passes.
- [ ] **Step 3: Commit** `docs: add wiki source pack and page output schemas`.

### Task 2: Citations (TDD)

**Files:**
- Create: `src/wiki/citations.ts`
- Test: `tests/wiki/citations.test.ts`

- [ ] **Step 1: Failing tests**: `byteSpan(text, quote)` finds the first byte-exact occurrence (ASCII, CJK, emoji, BOM/CRLF preserved), returns `null` when absent or quote empty; `formatCitation`/`parseCitation` round-trip and reject malformed input; `extractCitations(markdown)` lists every citation; `resolveCitation(pack, cite)` returns the cited bytes as a string and `null` for unknown source/version or out-of-range span.
- [ ] **Step 2: Run** `bun test tests/wiki/citations.test.ts` → module not found.
- [ ] **Step 3: Implement** with `Buffer.indexOf` on UTF-8 bytes; spans are decimal half-open byte offsets.
- [ ] **Step 4: Tests pass; `bunx biome check --write src/wiki tests/wiki`.**
- [ ] **Step 5: Commit** `feat(wiki): byte-span citations`.

### Task 3: Source pack loader (TDD)

**Files:**
- Create: `src/wiki/source-pack.ts`
- Test: `tests/wiki/source-pack.test.ts`, `tests/fixtures/wiki-source-pack.ts` (synthetic pack builder)

- [ ] **Step 1: Failing tests**: valid pack loads; schema violation → `WikiGeneratorError("pack_schema")`; `content_hash` mismatch → `pack_integrity`; `pack_hash` mismatch → `pack_integrity`; a source with `permission` field or non-public marker → `pack_not_public`; companies/sources indexed by id; `sourcesFor(entityId)` sorted by `available_at, id`.
- [ ] **Step 2: RED.** **Step 3: Implement** (`ajv` strict, `computePackHash` shared with Alpha by construction: canonical JSON = keys sorted recursively, `pack_hash` omitted). **Step 4: GREEN.**
- [ ] **Step 5: Commit** `feat(wiki): validate Alpha source packs`.

### Task 4: Pages, hashing and rendering (TDD)

**Files:**
- Create: `src/wiki/pages.ts`
- Test: `tests/wiki/pages.test.ts`

- [ ] **Step 1: Failing tests**: `slugFor(company, taken)`; `inputHash` stable across key order and changes when a source version changes; `renderEntityPage`/`renderThemePage` produce frontmatter that passes `validateWikiFrontmatter` and exactly the fixed sections; every rendered assertion ends with sorted citations; confidence capping.
- [ ] **Step 2–4: RED → implement → GREEN.**
- [ ] **Step 5: Commit** `feat(wiki): page rendering and input hashes`.

### Task 5: Generator (TDD, FakeProvider)

**Files:**
- Create: `src/wiki/generator.ts`
- Test: `tests/wiki/generator.test.ts`

- [ ] **Step 1: Failing tests** (spec §测试 generator list): first run writes N entity pages + theme page and N+1 log lines; second run 0 provider requests, identical bytes, log unchanged; source change → only that page + theme regenerate; unlocatable quotes dropped, zero assertions → no file; theme may only cite sources cited by entity pages; `max-calls`/`max-cost-usd` exhaustion; blocked envelope → no file; manual edit (missing `input_hash`) → `regenerate`; dry-run writes nothing; every citation in every written page resolves via `resolveCitation`.
- [ ] **Step 2–4: RED → implement → GREEN.** Deterministic request ids (`cnt_` Crockford base32 from sha256, `ver_` v4-shaped from input hash).
- [ ] **Step 5: Commit** `feat(wiki): idempotent page generator`.

### Task 6: CLI

**Files:**
- Create: `src/cli/brain-wiki-generate.ts`
- Test: `tests/cli/wiki-generate-cli.test.ts`

- [ ] **Step 1: Failing tests**: argument validation (exit 2), dry-run against a synthetic pack writes nothing and reports the plan, non-dry-run without `--work-dir` for claude → `invalid_arguments`; provider factory injectable for the test.
- [ ] **Step 2–4: RED → implement → GREEN.**
- [ ] **Step 5: `bun run verify`; commit** `feat(cli): brain-wiki-generate`.

### Task 7: Alpha exporter (separate repo, TDD)

**Files (OsbornAlpha):**
- Create: `src/lib/research/wiki/source-pack.ts`, `src/lib/research/wiki/source-pack.test.ts`, `scripts/wiki/export-source-pack.ts`, `docs/superpowers/specs/2026-09-26-wiki-source-pack-design.md`

- [ ] **Step 1: Failing tests**: `packFromRows` filters (non-public, controlled copy, out-of-scope entity, no intersection), trims `entity_ids`, sorts, stable `pack_hash`, `content_hash` carried through; mock ctx end-to-end `buildWikiSourcePack`.
- [ ] **Step 2–4: RED → implement → GREEN; `npm test`, typecheck, lint.**
- [ ] **Step 5: Commit** `feat(wiki): export public source pack for Brain wiki generation`.

### Task 8: Review and PRs

- [ ] Codex review both branches, fix P1/P2, push, open PRs, bind + Auto-fix.
