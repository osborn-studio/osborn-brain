# cli

The `brain` CLI (`src/cli/brain.ts`) on a throwaway runtime dir.

## Sub-features

- `capture` (internal sensitivity only in P0; content-hash idempotency)
- `doctor` (ledger/projection/engine health)
- `timeline --rebuild` (temporal assertions as of a UTC time)
- `today ...` (deliver/refresh/receipts/backup/restore: need a Today input snapshot and PA, not driven)

## How to get to it (user POV)

`bun run brain <command> --runtime-dir <absolute> ...` (add `--json`).

## Driving it with drive.py

```bash
.cursor/skills/verify-osborn-brain/scripts/session.sh cli
```

`drive.py cli` creates `$RUN_DIR/tmp/cli-*` and runs `bun src/cli/brain.ts capture --text <synthetic> --title ... --json`, reads `markdown/<path>` back, repeats the capture, tries `--sensitivity public` and a relative dir, runs `doctor --gbrain-upstream vendor/gbrain --json` and `timeline --rebuild`.
Evidence: `$VERIFY_ROOT/evidence/<stamp>-cli/summary.json`.

## Gotchas

A runtime with captures only has no projection, so `doctor` is `red`, exit 1 and issues `projection_disconnected`, `engine_disconnected` by design; the check asserts exactly that. `capture` exits 2 for rejected input. Tests use synthetic text only; never capture a real article.
