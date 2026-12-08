# ledger

Deletion ledger and managed ledger on PostgreSQL 17.

## Sub-features

- `scripts/verify-deletion-ledger.ts` (schema install via psql, roles, tombstones)
- real HTTP ledger server tests + PA/Brain tombstone namespace
- `scripts/verify-managed-ledger.py` (primary, physical standby, promotion, rebuild)

## How to get to it (user POV)

Operators / CI jobs `deletion-ledger` and `managed-ledger`.

## Driving it with drive.py

```bash
.cursor/skills/verify-osborn-brain/scripts/session.sh ledger
```

`drive.py ledger` runs them with `PGUSER=postgres`, `LEDGER_REAL_REQUIRED=1` (no skips allowed) and `BRAIN_TEST_PG_BIN=$CACHE/pgbin` (embedded initdb/pg_ctl/postgres + the box's pg_basebackup).
Evidence: `$VERIFY_ROOT/evidence/<stamp>-ledger/summary.json`.

## Gotchas

Port 55439 is pinned by the scripts. The ledger refuses a database with fsync off, so never start the stand-in PG with `fsync=off`.
