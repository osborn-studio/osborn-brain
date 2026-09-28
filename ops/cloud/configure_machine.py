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


def plan_machine_config(old: dict, max_jobs=None, pending_feedback=None, budget=None) -> tuple[dict, list[str]]:
    """Old config -> (new config, changed setting names). Everything else is preserved."""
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
    return new, changes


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
    parser.add_argument("--dry-run", action="store_true")
    a = parser.parse_args(argv)
    if a.max_jobs is None and a.pending_feedback is None and a.budget_file is None:
        parser.error("nothing to configure")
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
    errors = ir.preflight_errors(ir.observe(uid))
    if errors:
        print(json.dumps({"status": "refused", "errors": errors}))
        return 2
    live = ir.read_live_units()
    release = P(ir.release_dir_from_dropin(live["osborn-brain.service.d/30-deepseek.conf"] or ""))
    old_bytes = ir.CONFIG.read_bytes()
    config, changes = plan_machine_config(json.loads(old_bytes), a.max_jobs, a.pending_feedback, budget)
    if not changes:
        print(json.dumps({"status": "unchanged"}))
        return 0
    with ir.scratch(ir.DATA, uid, gid) as work:
        ir.runtime_check(config, release, work, uid, gid)
    if a.dry_run:
        print(json.dumps({"status": "dry_run_verified", "release": str(release), "changes": changes}))
        return 0
    return apply(config, changes, old_bytes, live, uid, gid)


def apply(config: dict, changes: list[str], old_bytes: bytes, live: dict, uid: int, gid: int) -> int:
    if not ir.enough_headroom(ir.free_bytes(ir.DATA), ir.database_bytes()):
        ir.fail("insufficient_headroom")
    containers = ir.container_identity()
    config_stat = ir.CONFIG.stat()
    logrotate = ir.LOGROTATE.read_bytes() if ir.LOGROTATE.exists() else None
    backup = ir.DATA / f"config-backup-{time.strftime('%Y%m%dT%H%M%SZ', time.gmtime())}-{uuid.uuid4().hex[:6]}"
    changed = False
    for sig in (signal.SIGHUP, signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, signal.SIG_IGN)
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
        code = failure.args[0] if isinstance(failure, ir.InstallError) else type(failure).__name__
        detail = failure.detail if isinstance(failure, ir.InstallError) else ""
        print(json.dumps({"status": status, "trigger": code, "detail": detail, "backup": str(backup)}))
        return 1
    print(json.dumps({
        "status": "configured_paused",
        "changes": changes,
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
