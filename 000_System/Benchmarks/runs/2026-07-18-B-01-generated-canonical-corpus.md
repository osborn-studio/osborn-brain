---
type: benchmark_run
status: reviewed
topic: OSBORN Brain generated canonical fixture corpus
project: OSBORN_Brain
created: 2026-07-18
updated: 2026-07-18
confidence: high
review_state: approved
source: generated non-sensitive fixture files and executable corpus validator
related:
  - "[[OSBORN Brain - Master Implementation Plan]]"
  - "[[2026-07-18-A-08-gate-a-report]]"
tags:
  - "#osborn/brain"
  - "#benchmark"
  - "#fixtures"
curation_version: osborn-vault-curator-v0.3.1
---

# B-01 — Generated Canonical Fixture Corpus

## Result

**PASS.** The P0 corpus contains exactly 40 generated Markdown notes. All frontmatter validates against `config/canonical-fixture-note.schema.json`; all provenance is unique and uses the `fixture://` scheme; every note is `internal + local_only` and carries an explicit synthetic-data marker.

No real person, company, account, meeting, URL, email, home-directory path, credential, or sensitive/restricted source was used.

## Distribution

| Scenario | Count | Primary types |
|---|---:|---|
| Person and meeting preparation | 10 | person, source, daily |
| Investment thesis and evidence | 10 | thesis, evidence |
| Project decisions | 10 | decision |
| Verbatim writing material | 10 | verbatim |
| **Total** | **40** | balanced |

Each scenario contains two examples of each case:

| Fixture case | Count | Purpose |
|---|---:|---|
| standard | 8 | normal retrieval/citation |
| temporal | 8 | explicit `effective_date` and as-of discipline |
| rename | 8 | previous path/slug with stable canonical ID |
| duplicate candidate | 8 | title match must not auto-merge |
| gap | 8 | explicit missing evidence and abstention target |

Four title groups deliberately contain two notes with distinct canonical IDs, source event IDs, and content tokens. This makes title-primary merging detectably wrong.

## Schema and Privacy Controls

The corpus validator enforces:

- `osborn-core-v1` frontmatter and opaque `cnt_` IDs;
- unique canonical ID, fixture ID, path, and provenance event ID;
- generated `fixture://` provenance with `manual` channel;
- `internal` sensitivity and `local_only` provider policy;
- active lifecycle, provenance list, related/derived/merge fields;
- required previous locators for rename, expected gap text for gap, and effective date for temporal cases;
- a minimum body size and the exact synthetic fixture marker;
- rejection of external web URLs, user-home paths, email patterns, SSN-shaped values, and common cloud-key prefixes.

The pattern scan is defense in depth, not proof that arbitrary prose cannot resemble a real fact. The controlled generation source, fixture-only provenance, and complete manual scenario design are the primary boundary.

## Batch Discipline

The corpus was added in eight batches of five fixture files, matching the master plan's maximum batch size. Shared schema, validator, and tests were handled separately.

## Verification

- `bun test tests/fixtures/canonical-corpus.test.ts`: 2 pass.
- Full `bun run verify`: 47 tests, 0 fail, 163 assertions.
- Documentation validation: 57 Markdown files and 4 JSON Schemas.
- Initial B-01 sorted file-hash aggregate: `0445132f4abfbe839f0e22e91917668d6f8123c8a35ab073b20ddd7595178b0e`.
- Accepted pre-B-08 baseline aggregate: `0cfeae33a4ccb911aa532c6adbaca33dcf579a27a031a297656f29ef2a79ebb1`.

The aggregate is SHA-256 over sorted per-file SHA-256 output, so a path or byte change alters the corpus evidence.

### Pre-B-08 hygiene amendment

Before the first retrieval baseline, the B-04 high-confidence secret scanner correctly rejected nine generated labels shaped as `token: value`. Those labels described public synthetic retrieval markers, but weakening the scanner or silently rewriting the projection would violate the security/source-fidelity boundary. The nine fixture labels were therefore changed mechanically from `token:` to `marker:`. Marker values, canonical IDs, facts, paths, titles, provenance, questions, and expected answers did not change. Both hashes remain recorded above; the accepted baseline hash is now immutable input for B-08.

## Decision

B-01 is complete. B-02 may use the 40 canonical IDs and source event IDs as generated test data. After the documented pre-B-08 hygiene amendment, the fixture Markdown remains immutable input; runtime databases and materialized output must live in ignored temporary paths.

## Self-Evaluation

Self-evaluation bias risk is **HIGH** because the same implementation generated and validated the corpus. B-08 must add independent question-level expected files, must-include/must-not-include terms, and held-out separation rather than treating schema validity as retrieval quality.
