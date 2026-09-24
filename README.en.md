# OSBORN Brain

[中文](README.md) | **English**

OSBORN Brain is the processing and evidence layer of a personal knowledge system. It turns article snapshots into traceable scores, Curator outputs and reading artifacts, preserves personal judgments and Wiki revisions, and connects reading and feedback through PA.

**Development preview.** This overview reflects merged source and repository verification records dated 2026-09-24. Source capability, installed releases and human use are verified separately. The first real cloud processing result has returned to PA; thousand-article batch processing is not enabled, and sustained human use and recommendation quality remain unverified. See [current status](docs/local-console/07-发布状态与下一步.md) and the [latest source-quality record](docs/deployment/SOURCE-QUALITY.md).

## Capabilities

- **Intake and provenance:** register stable local snapshots from the existing IMA producer, retaining source identity, versions and hashes with duplicate detection.
- **Recoverable processing:** snapshot → rule score → semantic selection → Curator → quotation location → result commit → export, preserving failures and unknown outcomes.
- **Reading and judgment:** create reading plans using questions, keywords, domains and 60/90/120-minute budgets; retain pre/post-reading feedback, personal judgments and versioned Wiki revisions.
- **Evidence and recovery:** locate quotations in frozen originals; control jobs, verify backups and create offline recovery candidates.
- **PA integration:** controlled source packs, machine processing jobs, result packs and feedback receipts. See the [PA machine channel](docs/deployment/PA-MACHINE.md).

A rule score does not establish credibility. Exact quotation matching does not establish semantic support or external factual truth. AI proposals and human judgments retain separate authorship.

## Architecture

This diagram shows agreed responsibilities, not proof that the full migration has passed acceptance:

```mermaid
flowchart LR
    I[Local IMA snapshots] --> M[Mac mini capture connector]
    M --> P[PA: intake, reading, feedback]
    P --> B[Tencent Cloud Brain: queue, scoring, Curator, artifacts]
    B --> P
    B --> W[Wiki and retrieval layer]
    B --> E[Generated Markdown exports]
```

- **Mac mini:** IMA snapshot production and the capture bridge remain local. Whether new snapshots require the desktop client to stay open depends on the producer implementation.
- **PA:** the website stays on Vercel and owns canonical intake, reading and feedback. Its database follows its own contract.
- **Brain:** processing targets an isolated Tencent Cloud service and persistent storage. Daoplatform is the preferred host; isolation, capacity and recovery require operational evidence.
- **Obsidian:** can read generated exports without overwriting original Vault notes. GBrain is a rebuildable retrieval projection, not the authority for originals or events.

Keeping existing cloud content available while the Mac is offline is a deployment acceptance goal. Public console access requires separate authentication; do not expose the local port directly. See [deployment boundaries](docs/deployment/TOPOLOGY.md).

## Development quick start

Requires repository access, Git, **Bun 1.3.13**, and **Python 3.9+** on PATH. CI verifies macOS and Ubuntu separately.

```sh
git clone https://github.com/osborn-studio/osborn-brain.git
cd osborn-brain
bun install --frozen-lockfile
bun run bootstrap:gbrain
bun run verify
```

On Linux use `bun run verify:linux`, which skips macOS installer tests. `bootstrap:gbrain` fetches a pinned public test dependency without reading personal GBrain data. Running tests does not migrate an installed service.

To inspect the development health panel, use a port different from the installed service:

```sh
OSBORN_CONSOLE_PORT=43128 bun run console
```

Open `http://127.0.0.1:43128/`. This is a health panel, not an automatically configured knowledge workspace. The full runtime needs validated configuration, source directories, the Curator package and provider credentials; follow the [operations guide](docs/local-console/03-操作与恢复手册.md). Do not replace a live service with this development process.

## Models and credentials

The source includes Claude CLI and a separate DeepSeek API adapter. Model identity, credentials and job versions are managed separately; changing providers must not silently change persisted jobs. See [DeepSeek configuration and limits](docs/deployment/DEEPSEEK.md).

There is currently no generic web API-key/model settings page. MiniMax, GLM and Kimi subscription integration is not a shipped capability. API compatibility does not establish subscription permission. Keep keys in controlled runtime configuration. Unknown costs remain unknown; application budgets are not upstream billing caps.

## Commands

| Command | Purpose |
| --- | --- |
| `bun run verify` | Lint, types, tests and documentation checks |
| `bun run verify:linux` | Linux verification path |
| `bun run docs:lint` | Markdown and JSON Schema checks |
| `bun run brain --help` | CLI entry point |
| `bun run console` | Local health panel |
| `osstack neat check --all` | Knowledge contracts and links; install osstack separately |

## Documentation

- [Documentation map / 文档总导航](docs/README.md): status, operations, deployment, handoffs and historical records.
- [Local implementation and operations](docs/local-console/README.md): local contracts and recovery.
- [Cloud deployment gates](docs/deployment/README.md): topology, Linux, outbound model calls and verification.
- [PA → Brain S2](docs/handoffs/pa-brain-s2/README.md): handoff contracts and shadow evaluation.

## Data, contributing and usage boundaries

This repository contains source, documentation and generated fixtures. Articles, databases, backups, private candidate catalogs, raw model receipts and credentials belong in separate runtime directories, never Git.

Read [AGENTS.md](AGENTS.md), verify changes on an isolated branch and submit a PR. Record source publication, installation, production cutover and human acceptance separately. Documentation changes must not restart live workers. Keep both README languages aligned.

`vendor/osborn-vault-curator` is a private OSBORN-team-only package. GitHub access does not imply permission to redistribute every component. See the [initial source release record](docs/releases/studio-preview-2026-09-07.md) for dependency provenance and verification boundaries.
