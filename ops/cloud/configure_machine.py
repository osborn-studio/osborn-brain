#!/usr/bin/env python3
"""Change the cloud worker's settings on the Daoplatform Brain host (cloud migration M6).

Only cloud_machine.max_jobs, cloud_machine.pending_feedback and cloud_machine.budget may change;
every other configuration value is preserved. A budget is immutable once bound: Brain binds its
runtime to the first budget id and refuses a different one (rotation needs an explicit migration).
Raising max_jobs or adding a budget does not start work: Brain stays hard-paused, and a runtime with
a budget additionally starts with admission stopped until the operator reconciles it.

The flow mirrors install_release.switch on the running release: lock -> host preflight -> plan ->
runtime check of the new config with the current release -> (dry run stops here) -> stop -> verify
stopped -> backup (runtime.json + consistent database copy) -> paused -> atomic config replace ->
start -> stable -> isolation -> health -> still paused. Any failure restores the config and the
database from the backup and restarts Brain.

  sudo python3 configure_machine.py --max-jobs 122 --pending-feedback on --budget-file budget.json [--dry-run]
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import os
import pathlib
import pwd
import signal
import sqlite3
import subprocess
import re
import sys
import time
import uuid
from contextlib import closing

HERE = pathlib.Path(__file__).resolve().parent
_spec = importlib.util.spec_from_file_location("install_release", HERE / "install_release.py")
ir = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(ir)

P = pathlib.Path
BUDGET_KEYS = ("id", "model", "limit_micro_cny", "input_micro_cny_per_million", "output_micro_cny_per_million",
               "input_token_ceiling", "tariff_version", "tariff_source")
MODELS = ("deepseek-flash", "deepseek-v4-pro")
MAX_SAFE_INTEGER = 2**53 - 1


def positive_int(value, upper: int = MAX_SAFE_INTEGER) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and 1 <= value <= upper


def load_budget(path: P) -> dict:
    """The runtime schema's budget object (config/local-runtime.schema.json), checked before any stop."""
    try:
        value = json.loads(P(path).read_text())
    except (OSError, ValueError):
        ir.fail("budget_unreadable")
    return validate_budget(value)


def validate_budget(value) -> dict:
    """The budget object rules, shared with bootstrap_host.py's operator bundle."""
    if not isinstance(value, dict) or sorted(value) != sorted(BUDGET_KEYS):
        ir.fail("budget_invalid")
    ok = (
        isinstance(value["id"], str) and 1 <= len(value["id"]) <= 80
        and all(c.isascii() and (c.isalnum() or c in "_-") for c in value["id"])
        and value["model"] in MODELS
        and all(positive_int(value[k]) for k in ("limit_micro_cny", "input_micro_cny_per_million",
                                                   "output_micro_cny_per_million", "input_token_ceiling"))
        and isinstance(value["tariff_version"], str) and 1 <= len(value["tariff_version"]) <= 128
        and isinstance(value["tariff_source"], str) and value["tariff_source"].startswith("https://")
        and len(value["tariff_source"]) <= 2048
    )
    if not ok:
        ir.fail("budget_invalid")
    return value


def plan_machine_config(old: dict, max_jobs=None, pending_feedback=None, budget=None,
                        migrate_budget=None, switch_model=False) -> tuple[dict, list[str]]:
    """Old config -> (new config, changed setting names). Everything else is preserved.
    `migrate_budget` is the only way to replace a bound budget; the ledger side is the migration CLI.
    `switch_model` (knowledge loop item 10) is the only way to change the analysis model: a budget
    migration to a budget for another allow-listed model, which also sets provider.model."""
    if budget is not None and migrate_budget is not None:
        ir.fail("budget_flags_conflict")
    if switch_model and migrate_budget is None:
        ir.fail("model_switch_requires_migration")
    if old.get("runtime_root") != str(ir.STATE):
        ir.fail("config_runtime_root")
    provider = old.get("provider") or {}
    if provider.get("kind") != "deepseek-api" or provider.get("transport") != "unix-egress":
        ir.fail("config_provider")
    if "ima_inbox" in old:
        ir.fail("config_ima_inbox")
    if not isinstance(old.get("cloud_machine"), dict):
        ir.fail("config_cloud_machine")
    new = json.loads(json.dumps(old))
    machine = new["cloud_machine"]
    changes = []
    if max_jobs is not None:
        if not positive_int(max_jobs, 2000):
            ir.fail("max_jobs_invalid")
        if machine.get("max_jobs") != max_jobs:
            machine["max_jobs"] = max_jobs
            changes.append("max_jobs")
    if pending_feedback is not None:
        if not isinstance(pending_feedback, bool):
            ir.fail("pending_feedback_invalid")
        if machine.get("pending_feedback", False) != pending_feedback:
            machine["pending_feedback"] = pending_feedback
            changes.append("pending_feedback")
    if budget is not None:
        if budget.get("model") != provider.get("model"):
            ir.fail("budget_model_mismatch")
        if "budget" in machine:
            if machine["budget"] != budget:
                ir.fail("budget_immutable")
        else:
            machine["budget"] = json.loads(json.dumps(budget))
            changes.append("budget")
    if migrate_budget is not None:
        target_model = migrate_budget.get("model")
        if switch_model:
            if target_model not in MODELS:
                ir.fail("budget_model_invalid")
            if target_model != provider.get("model"):
                new["provider"]["model"] = target_model
                changes_after = ["model_switch"]
            elif machine.get("budget") != migrate_budget:
                ir.fail("model_switch_unchanged")
            else:
                changes_after = []
        elif target_model != provider.get("model"):
            ir.fail("budget_model_mismatch")
        else:
            changes_after = []
        current = machine.get("budget")
        if not isinstance(current, dict):
            ir.fail("budget_migration_unbound")
        if current != migrate_budget:
            if current.get("id") == migrate_budget.get("id"):
                ir.fail("budget_migration_same_id")
            machine["budget"] = json.loads(json.dumps(migrate_budget))
            changes.append("budget_migration")
        changes.extend(changes_after)
    return new, changes


EVIDENCE = re.compile(r"^[a-zA-Z0-9_-]{1,120}$")


def migration_result(output: str) -> dict:
    """The migration CLI's last line must report a real (or already completed) migration."""
    try:
        result = json.loads(output.strip().splitlines()[-1])
    except (ValueError, IndexError):
        ir.fail("budget_migration_unverified")
    if not isinstance(result, dict) or result.get("ok") is not True or result.get("status") not in ("migrated", "already_migrated"):
        raise ir.InstallError("budget_migration_refused", json.dumps(result)[:300] if isinstance(result, dict) else "")
    return result


def bound_budget_id(database: P) -> str | None:
    """The ledger's current budget binding (authoritative predecessor for a migration)."""
    with closing(sqlite3.connect(f"file:{database}?mode=ro", uri=True)) as db:
        row = db.execute(
            "SELECT json_extract(event_json,'$.payload.record.id') FROM events"
            " WHERE json_extract(event_json,'$.aggregate_type')='pa_bridge'"
            " AND json_extract(event_json,'$.payload.decision')='machine_budget_binding'"
            " AND json_extract(event_json,'$.aggregate_id')='runtime' ORDER BY offset DESC LIMIT 1").fetchone()
    return row[0] if row and isinstance(row[0], str) else None


def migration_predecessor(database: P, to_id: str) -> str | None:
    with closing(sqlite3.connect(f"file:{database}?mode=ro", uri=True)) as db:
        row = db.execute(
            "SELECT json_extract(event_json,'$.payload.record.from') FROM events"
            " WHERE json_extract(event_json,'$.aggregate_type')='pa_bridge'"
            " AND json_extract(event_json,'$.payload.decision')='machine_budget_migration'"
            " AND json_extract(event_json,'$.aggregate_id')=? ORDER BY offset DESC LIMIT 1", (to_id,)).fetchone()
    return row[0] if row and isinstance(row[0], str) else None


def migration_preflight(errors: list[str], recovering: bool) -> list[str]:
    """Recovery of a crashed migration runs with the service stopped (it cannot start in that state)."""
    return [e for e in errors if not (recovering and e == "preflight_brain_active")]


INTENT = ir.DATA / "budget-migration-intent.json"


def write_intent(value: dict) -> None:
    INTENT.unlink(missing_ok=True)
    ir.write_new(INTENT, json.dumps(value).encode(), 0o600)


def read_intent() -> dict | None:
    try:
        value = json.loads(INTENT.read_text())
    except (OSError, ValueError):
        return None
    return value if isinstance(value, dict) else None


def clear_intent() -> None:
    INTENT.unlink(missing_ok=True)


def migration_recovering(bound, configured, target: str, predecessor, intent: dict | None = None) -> bool:
    """States a crashed migration can leave behind (the service is stopped or cannot start)."""
    if bound is None:
        return False
    if bound != configured:
        return True
    if bound == target:
        return bool(predecessor())
    # Stopped before the ledger committed: a durable intent for exactly this migration.
    return intent == {"from": bound, "to": target}


def migration_from(bound, configured, target: str, predecessor) -> str:
    """The predecessor id handed to the migration CLI (which re-checks everything in its transaction)."""
    if bound is None:
        ir.fail("budget_migration_unbound")
    if bound == target:
        previous = predecessor()
        if not previous:
            ir.fail("budget_migration_record_missing")
        return previous
    if configured not in (bound, target):
        ir.fail("budget_migration_binding_mismatch")
    return bound


def run_migration(release: P, root: P, from_id: str, budget_file: P, carry: str, evidence: str, work: P,
                  dry_run: bool) -> str:
    args = [str(release / "src/cli/brain-machine-budget.ts"), "migrate", "--runtime-root", str(root), "--from", from_id,
            "--to", str(budget_file), "--carry", carry, "--evidence", evidence]
    try:
        if dry_run:
            return ir.bun(*args, "--dry-run", scratch=work)
        return ir.bun(*args, scratch=work, writable=root)
    except ir.InstallError as failure:
        # The CLI reports refusals as one JSON line on stderr with a non-zero exit: keep its fixed code.
        if failure.args[0].startswith("command_failed"):
            for line in reversed(failure.detail.splitlines()):
                try:
                    result = json.loads(line)
                except ValueError:
                    continue
                if isinstance(result, dict) and result.get("ok") is False:
                    raise ir.InstallError("budget_migration_refused", json.dumps(result)[:300]) from None
        raise


def brain_active() -> bool:
    """`systemctl is-active` exits non-zero for a stopped or failed unit: that is an answer, not an error."""
    try:
        done = subprocess.run(["systemctl", "is-active", "osborn-brain"], text=True, capture_output=True, timeout=30)
    except subprocess.TimeoutExpired:
        return False
    return done.stdout.strip() == "active"


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser()
    parser.add_argument("--max-jobs", type=int)
    parser.add_argument("--pending-feedback", choices=("on", "off"))
    parser.add_argument("--budget-file")
    parser.add_argument("--migrate-budget-file")
    parser.add_argument("--carry", choices=("committed", "zero"))
    parser.add_argument("--evidence")
    parser.add_argument("--switch-model", action="store_true",
                        help="with --migrate-budget-file: the new budget's model becomes provider.model")
    parser.add_argument("--dry-run", action="store_true")
    a = parser.parse_args(argv)
    if a.switch_model and a.migrate_budget_file is None:
        parser.error("--switch-model only applies to --migrate-budget-file")
    if a.max_jobs is None and a.pending_feedback is None and a.budget_file is None and a.migrate_budget_file is None:
        parser.error("nothing to configure")
    if a.migrate_budget_file is not None:
        if a.budget_file is not None:
            parser.error("--budget-file and --migrate-budget-file are exclusive")
        if a.carry is None or a.evidence is None or not EVIDENCE.match(a.evidence):
            parser.error("--migrate-budget-file needs --carry committed|zero and --evidence <id>")
    elif a.carry is not None or a.evidence is not None:
        parser.error("--carry/--evidence only apply to --migrate-budget-file")
    a.pending_feedback = None if a.pending_feedback is None else a.pending_feedback == "on"
    return a


def main(argv: list[str]) -> int:
    a = parse_args(argv)
    if sys.flags.optimize:
        ir.fail("optimize_disables_gates")
    if os.geteuid() != 0:
        ir.fail("root_required")
    os.umask(0o077)
    with ir.deployment_lock(ir.LOCK):
        return locked_main(a)


def locked_main(a) -> int:
    account = pwd.getpwnam(ir.BRAIN_USER)
    uid, gid = account.pw_uid, account.pw_gid
    budget = load_budget(P(a.budget_file)) if a.budget_file else None
    migrate = load_budget(P(a.migrate_budget_file)) if a.migrate_budget_file else None
    old_bytes = ir.CONFIG.read_bytes()
    old_config = json.loads(old_bytes)
    bound = bound_budget_id(ir.STATE / "brain.sqlite") if migrate is not None else None
    configured = (old_config.get("cloud_machine") or {}).get("budget", {}).get("id") if migrate is not None else None
    # A crash between the ledger migration and the config replacement leaves a runtime that refuses to
    # start; only that mismatched state may be recovered with the service stopped.
    recovering = migrate is not None and migration_recovering(
        bound, configured, migrate["id"], lambda: migration_predecessor(ir.STATE / "brain.sqlite", migrate["id"]),
        read_intent())
    errors = migration_preflight(ir.preflight_errors(ir.observe(uid)), recovering=recovering)
    if errors:
        print(json.dumps({"status": "refused", "errors": errors}))
        return 2
    live = ir.read_live_units()
    release = P(ir.release_dir_from_dropin(live["osborn-brain.service.d/30-deepseek.conf"] or ""))
    config, changes = plan_machine_config(old_config, a.max_jobs, a.pending_feedback, budget, migrate,
                                          switch_model=a.switch_model)
    migration = None
    if migrate is not None:
        # The ledger side always runs (also on retries), so the CLI's idempotency checks decide.
        from_id = migration_from(bound, configured, migrate["id"],
                                 lambda: migration_predecessor(ir.STATE / "brain.sqlite", migrate["id"]))
        migration = {"from": from_id, "to": migrate["id"], "file": a.migrate_budget_file, "carry": a.carry, "evidence": a.evidence}
    elif not changes:
        print(json.dumps({"status": "unchanged"}))
        return 0
    with ir.scratch(ir.DATA, uid, gid) as work:
        ir.runtime_check(config, release, work, uid, gid)
        preview = dry_run_migration(release, migration, work, uid, gid) if migration else None
    if a.dry_run:
        print(json.dumps({"status": "dry_run_verified", "release": str(release), "changes": changes, "migration": preview}))
        return 0
    return apply(config, changes, old_bytes, live, uid, gid, release, migration)


def dry_run_migration(release: P, migration: dict, work: P, uid: int, gid: int) -> dict:
    """Check the real ledger on a consistent sqlite backup copy (never the live WAL files)."""
    root = work / "migration-check"
    root.mkdir(mode=0o700)
    (root / "sources").mkdir(mode=0o700)
    with closing(sqlite3.connect(f"file:{ir.STATE / 'brain.sqlite'}?mode=ro", uri=True)) as src, \
            closing(sqlite3.connect(root / "brain.sqlite")) as dst:
        src.backup(dst)
    target = work / "migration-budget.json"
    ir.write_new(target, P(migration["file"]).read_bytes(), 0o600, (uid, gid))
    for path in (root, root / "sources", root / "brain.sqlite"):
        os.chown(path, uid, gid)
    output = run_migration(release, root, migration["from"], target, migration["carry"], migration["evidence"], work, True)
    try:
        result = json.loads(output.strip().splitlines()[-1])
    except (ValueError, IndexError):
        ir.fail("budget_migration_unverified")
    if not isinstance(result, dict) or result.get("ok") is not True or result.get("status") not in ("dry_run", "already_migrated"):
        raise ir.InstallError("budget_migration_refused", json.dumps(result)[:300])
    return result


def apply(config: dict, changes: list[str], old_bytes: bytes, live: dict, uid: int, gid: int,
          release: P | None = None, migration: dict | None = None) -> int:
    if not ir.enough_headroom(ir.free_bytes(ir.DATA), ir.database_bytes()):
        ir.fail("insufficient_headroom")
    containers = ir.container_identity()
    config_stat = ir.CONFIG.stat()
    logrotate = ir.LOGROTATE.read_bytes() if ir.LOGROTATE.exists() else None
    backup = ir.DATA / f"config-backup-{time.strftime('%Y%m%dT%H%M%SZ', time.gmtime())}-{uuid.uuid4().hex[:6]}"
    changed = False
    for sig in (signal.SIGHUP, signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, signal.SIG_IGN)
    if migration is not None:
        # Durable intent before stopping: a crash before the ledger commits stays recoverable by rerunning.
        write_intent({"from": migration["from"], "to": migration["to"]})
    try:
        ir.run("systemctl", "stop", "osborn-brain")
        if ir.prop("osborn-brain", "MainPID") != "0":
            ir.fail("stop_not_verified")
        backup.mkdir(mode=0o700)
        ir.write_new(backup / "runtime.json", old_bytes, 0o600)
        with closing(sqlite3.connect(f"file:{ir.STATE / 'brain.sqlite'}?mode=ro", uri=True)) as src, \
                closing(sqlite3.connect(backup / "brain.sqlite")) as dst:
            src.backup(dst)
        ir.normalize_sidecars(ir.STATE, uid, gid)
        os.chmod(backup / "brain.sqlite", 0o600)
        if not ir.paused(backup / "brain.sqlite"):
            ir.fail("pause_not_held")
        # From here a restart may write (e.g. the budget binding); rollback restores the database too.
        changed = True
        migrated = None
        if migration is not None:
            # Ledger first (under the runtime's own instance lock), then the config. A crash in between
            # leaves a runtime that refuses to start; rerunning the same command converges.
            target = backup / "migration-budget.json"
            ir.write_new(target, P(migration["file"]).read_bytes(), 0o600, (uid, gid))
            os.chown(backup, uid, gid)
            migrated = migration_result(run_migration(release, ir.STATE, migration["from"], target,
                                                      migration["carry"], migration["evidence"], backup, False))
        ir.replace_atomic(ir.CONFIG, json.dumps(config).encode(), 0o600, (config_stat.st_uid, config_stat.st_gid))
        restarts = ir.prop("osborn-brain", "NRestarts")
        ir.normalize_sidecars(ir.STATE, uid, gid)
        ir.run("systemctl", "start", "osborn-brain")
        pid = ir.prop("osborn-brain", "MainPID")
        if pid == "0":
            ir.fail("start_not_verified")
        for _ in range(3):
            time.sleep(5)
            if not brain_active() or ir.prop("osborn-brain", "MainPID") != pid \
                    or ir.prop("osborn-brain", "NRestarts") != restarts:
                ir.fail("service_not_stable")
        if ir.prop("osborn-brain", "PrivateNetwork") != "yes" or ir.prop("osborn-brain", "MemoryMax") != "2147483648":
            ir.fail("isolation_not_preserved")
        if not ir.healthy(pid):
            ir.fail("health_check_failed")
        if not ir.paused(ir.STATE / "brain.sqlite"):
            ir.fail("pause_not_preserved")
    except BaseException as failure:
        status = ir.rollback(changed, backup, live, old_bytes, config_stat, logrotate, uid, gid)
        if status == "rolled_back_active":
            clear_intent()
        code = failure.args[0] if isinstance(failure, ir.InstallError) else type(failure).__name__
        detail = failure.detail if isinstance(failure, ir.InstallError) else ""
        print(json.dumps({"status": status, "trigger": code, "detail": detail, "backup": str(backup)}))
        return 1
    clear_intent()
    print(json.dumps({
        "status": "configured_paused",
        "changes": changes,
        "migration": migrated,
        "backup": str(backup),
        "other_containers_unchanged": ir.container_identity() == containers,
    }))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except ir.InstallError as refusal:
        print(json.dumps({"status": "refused", "errors": [refusal.args[0]], "detail": refusal.detail}))
        sys.exit(2)
