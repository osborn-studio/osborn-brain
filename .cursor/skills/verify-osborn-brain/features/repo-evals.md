# repo-evals

Retrieval/quality evals and canaries on the frozen gbrain checkout.

## Sub-features

- `regression:p1` (12 dev + 32 heldout questions)
- `smoke:p0` (gbrain CLI adapter, isolated home)
- `canary:schema-pack`
- `canary:security`

## How to get to it (user POV)

Developer: the `bun run <name>` scripts in `package.json`.

## Driving it with drive.py

```bash
.cursor/skills/verify-osborn-brain/scripts/session.sh repo-evals
```

`drive.py repo-evals` parses each JSON report (status, passed/failed). `canary:schema-pack` needs `--upstream vendor/gbrain`.
Evidence: `$VERIFY_ROOT/evidence/<stamp>-repo-evals/summary.json`.

## Gotchas

`canary:security` compares the author's `~/.gbrain/config.json` and a Codex attachment hash before/after and fails `isolation_changed` when they do not exist; recorded BLOCKED when that is the only reason. Needs `setup.sh` to have bootstrapped `vendor/gbrain`.
