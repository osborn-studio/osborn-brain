# Wiki Layer Scaffold (WP-B1) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship the versioned `wiki-templates/` contract, a pure `src/wiki/layout.ts` (idempotent scaffold + frontmatter validator) and a `scripts/wiki-init.ts` CLI, verified by `bun run verify`.

**Architecture:** Templates are plain Markdown with valid YAML frontmatter, linted by the existing docs linter. `layout.ts` owns the directory list, copies root templates into `<vault>/wiki/` without ever overwriting, appends one log line on first creation, and validates page frontmatter with the `yaml` package. The CLI is a thin argument parser over `initWikiLayer`.

**Tech Stack:** Bun 1.3, TypeScript, `bun:test`, `yaml@2.9`, Biome.

Spec: `docs/superpowers/specs/2026-09-25-wiki-layer-design.md`.

---

### Task 1: Templates and SCHEMA

**Files:**
- Create: `wiki-templates/SCHEMA.md`, `wiki-templates/index.md`, `wiki-templates/log.md`, `wiki-templates/{entities,themes,concepts,comparisons,queries}/_template.md`

- [ ] **Step 1: Write the files** with the contract text from the spec (frontmatter placeholders must be valid YAML; no double-bracket wiki links).
- [ ] **Step 2: Run `bun run docs:lint`** → passes.
- [ ] **Step 3: Commit** `docs: add wiki layer templates and schema`.

### Task 2: layout module (TDD)

**Files:**
- Create: `src/wiki/layout.ts`
- Test: `tests/wiki/layout.test.ts`

- [ ] **Step 1: Write failing tests** covering: constants; idempotent init (`created` then `existing`); no overwrite (pre-write `index.md` with custom text, init, text unchanged and listed in `existing`); `log.md` gets exactly one init line only when created; `invalid_vault_root` for relative path, missing dir, symlinked root; `wiki_root_conflict` when `wiki` is a file; every template frontmatter validates for its kind; validator rejects missing `entity_id`, bad `confidence`, malformed `sources` entry, non-array `tickers`.
- [ ] **Step 2: Run** `bun test tests/wiki/layout.test.ts` → module not found.
- [ ] **Step 3: Implement** `layout.ts`:

```ts
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync, appendFileSync } from "node:fs";
import path from "node:path";
import { parseDocument } from "yaml";
export const WIKI_LAYER_VERSION = "brain-wiki-layer/1.0";
export const WIKI_DIRECTORIES = ["entities", "themes", "concepts", "comparisons", "queries"] as const;
export const WIKI_ROOT_FILES = ["SCHEMA.md", "index.md", "log.md"] as const;
export type WikiPageKind = (typeof WIKI_DIRECTORIES)[number];
const TEMPLATE_ROOT = path.resolve(import.meta.dir, "../../wiki-templates");
export function templatePath(name: string) { return path.join(TEMPLATE_ROOT, name); }
export class WikiLayerError extends Error { constructor(readonly code: "invalid_vault_root" | "wiki_root_conflict") { super(code); } }
export function initWikiLayer(options: { vaultRoot: string; now?: () => string }) { /* rules 1-5 from the spec */ }
export function validateWikiFrontmatter(kind: WikiPageKind, markdown: string): { ok: true; frontmatter: Record<string, unknown> } | { ok: false; errors: string[] } { /* YAML block + per-kind required fields */ }
```

- [ ] **Step 4: Run tests** → pass; `bunx biome check --write src/wiki tests/wiki`.
- [ ] **Step 5: Commit** `feat: add idempotent wiki layer scaffold and frontmatter validator`.

### Task 3: CLI

**Files:**
- Create: `scripts/wiki-init.ts`, `src/cli/brain-wiki-init.ts`
- Test: `tests/cli/wiki-init-cli.test.ts`

- [ ] **Step 1: Failing test**: missing/relative `--vault-root` → exit 2 `invalid_arguments`; nonexistent dir → exit 1 `invalid_vault_root`; success → exit 0 JSON `{wiki_root, created, existing}` and directories exist; second run `created: []`.
- [ ] **Step 2: Implement** `runWikiInitCli(args): {exitCode, output}` and the script wrapper (same shape as `scripts/search-articles.ts`).
- [ ] **Step 3: Tests pass; commit** `feat: add wiki-init CLI`.

### Task 4: Docs, verify, review

- [ ] Add a paragraph to `docs/README.md` (docs entry) linking the spec and SCHEMA.
- [ ] Mutation checks: remove the no-overwrite guard → test fails; drop the symlink check → test fails; remove `confidence` validation → test fails.
- [ ] `bun run verify` passes; Codex CLI review of the branch diff; commit `docs: describe the wiki layer entry points`.
