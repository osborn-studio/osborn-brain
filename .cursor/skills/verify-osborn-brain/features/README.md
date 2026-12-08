# Feature map

Run one with `session.sh <feature>` (launch -> doctor -> drive -> cleanup) or `drive.py <feature>` against a launched stack.

| feature | proves | source of truth |
|---|---|---|
| [`console`](console.md) | `/api/health` is read-only JSON (runtime/source available, provider `not_checked`); `/` renders in chromium with title `OSBORN Brain · 本地控制台`, no page error, `osborn_session` cookie HttpOnly + SameSite=Strict; CSP / nosniff / X-Frame-Options DENY / no-store; foreign Host 403; POST 405; control API 401 without session; query string 404 | `src/local-console/server.ts`, `api.ts`, `health.ts` |
| [`cli`](cli.md) | `brain capture` writes a markdown note + `ledger.sqlite` + `registry.sqlite`, re-capture is `duplicate` with the same ids, public sensitivity and relative dirs exit 2, `doctor` is red with exactly `projection_disconnected` + `engine_disconnected` on a capture-only runtime, `timeline --rebuild` returns `osborn-timeline-v1` state `empty` at offset 2 | `src/cli/brain.ts`, `src/capture/` |
| [`repo-gates`](repo-gates.md) | CI job `runtime` (Linux): biome, `tsc`, `docs:lint`, `security:surface`, `test:linux` | `.github/workflows/verify.yml`, `package.json` |
| [`repo-evals`](repo-evals.md) | `regression:p1` 12 dev + 32 heldout, `smoke:p0` 40 checks on the frozen gbrain, `canary:schema-pack`; `canary:security` BLOCKED on author-machine paths | `scripts/run-*.ts`, `fixtures/` |
| [`ledger`](ledger.md) | CI jobs `deletion-ledger` and `managed-ledger` on PostgreSQL 17 | `scripts/verify-deletion-ledger.ts`, `scripts/verify-managed-ledger.py`, `ops/deletion-ledger/` |
| `blocked` | each line names the credential / host / daemon it needs | `drive.py` `BLOCKED` list |

## Not covered (and why)

- The full reading workbench: `brain-local-runtime serve` needs a real runtime config, the pinned private Curator package on a configured host and provider credentials. Only the repo's own synthetic-transport tests (inside `test:linux`) exercise that composition.
- `brain today deliver|refresh|receipts|operations|backup|verify-backup|restore`: need a Today input snapshot, PA and Telegram. Their unit tests run in `test:linux`; the CLI itself is not driven here.
- `canary:security` (needs the author's `~/.gbrain/config.json` and a Codex attachment), `canary:postgres-ledger` and the docker canary (docker), `verify-cloud-install.py` (root host), macOS installer/packaged-CLI tests, PA/Brain hash agreement tests (need a PA checkout), live IMA, deployment hosts, `bun audit`.

## Notes for readers of a run

- Seeds are synthetic: the capture text is `验证用的一条笔记：合成数据`; no real article, key or database is touched.
- Ports: console 43128 (never 43127), PostgreSQL 55439 (pinned by the repo's scripts).
