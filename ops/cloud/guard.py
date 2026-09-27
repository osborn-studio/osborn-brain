#!/usr/bin/python3 -I
"""Rollback-threshold guard for Brain change windows (docs/deployment/CLOUD-MIGRATION-M0.md).

  On the host (root):  guard.py host --baseline <file> [--write-baseline] [--stop-on-breach]
  On the Mac:          guard.py portal --url https://daoplatform.ai/ --state <file>

Exit 0 = within thresholds, 3 = breach (a missing measurement counts as a breach),
2 = usage error. The only action this script ever takes is `systemctl stop osborn-brain`
with --stop-on-breach; it never restarts Docker, the host or shared services.
Pure evaluation functions are unit-tested in test_guard.py.
"""

from __future__ import annotations

import argparse
import datetime
import json
import math
import os
import pathlib
import subprocess
import sys
import time
import urllib.error
import urllib.request

GIB = 1024**3
MIN_MEM_AVAILABLE_BYTES = 3 * GIB
CPU_LIMIT_PERCENT = 60.0
CPU_SAMPLES = 3  # 10-minute sar samples = 30 minutes
MIN_ROOT_FREE_BYTES = 20 * 10**9
MAX_INODE_USE = 0.50
MAX_BRAIN_VOLUME_USE = 0.80
MAX_IO_AWAIT_MS = 20.0
PORTAL_LATENCY_LIMIT_S = 2.3  # 2x the 2026-09-27 p95 from the Mac
PORTAL_WINDOW = 10
KEYCLOAK = "public-zone-keycloak-db-1"
BRAIN_DATA = "/var/lib/osborn-brain"


# ---------------------------------------------------------------- pure functions


def _sample_rows(text: str):
    for line in text.splitlines():
        parts = line.split()
        if len(parts) < 3 or ":" not in parts[0] or not parts[0][0].isdigit():
            continue
        if parts[1] in ("AM", "PM"):
            parts = [parts[0], *parts[2:]]
        yield parts


def parse_sar_cpu(text: str, count: int) -> list[float]:
    """Used CPU percent (100 - %idle) of the newest `count` `sar -u` samples, oldest first."""
    used = []
    for parts in _sample_rows(text):
        if parts[1] == "all":
            try:
                used.append(round(100.0 - float(parts[-1]), 2))
            except ValueError:
                continue
    return used[-count:]


def parse_sar_await(text: str, device: str) -> float | None:
    """Newest `await` (ms) for `device` in `sar -d -p` output."""
    column = None
    value = None
    for parts in _sample_rows(text):
        if parts[1] == "DEV" and "await" in parts:
            column = parts.index("await")
        elif column is not None and parts[1] == device and len(parts) > column:
            try:
                value = float(parts[column])
            except ValueError:
                continue
    return value


def evaluate_host(baseline: dict[str, str], sample: dict) -> list[str]:
    breaches = []
    if sample.get("mem_available_bytes", 0) < MIN_MEM_AVAILABLE_BYTES:
        breaches.append("memory_below_3gib")
    cpu = sample.get("cpu_used_percent") or []
    if len(cpu) < CPU_SAMPLES:
        breaches.append("monitoring_gap:cpu")
    elif all(value > CPU_LIMIT_PERCENT for value in cpu[-CPU_SAMPLES:]):
        breaches.append("cpu_over_60_for_30_minutes")
    if sample.get("root_free_bytes", 0) < MIN_ROOT_FREE_BYTES:
        breaches.append("root_free_below_20gb")
    if sample.get("root_inode_use", 1.0) > MAX_INODE_USE:
        breaches.append("root_inodes_over_50")
    if sample.get("brain_volume_use", 1.0) > MAX_BRAIN_VOLUME_USE:
        breaches.append("brain_volume_over_80")
    io = sample.get("io_await_ms")
    if io is None:
        breaches.append("monitoring_gap:io")
    elif io > MAX_IO_AWAIT_MS:
        breaches.append("io_await_over_20ms")
    if sample.get("keycloak_health") != "healthy":
        breaches.append("keycloak_not_healthy")
    containers = sample.get("containers") or {}
    for name, identity in sorted(baseline.items()):
        if containers.get(name) != identity:
            breaches.append(f"container_changed:{name}")
    return breaches


def _available(entry: dict) -> bool:
    status = entry.get("status")
    return isinstance(status, int) and 200 <= status < 400


def evaluate_portal(history: list[dict]) -> list[str]:
    breaches = []
    if len(history) >= 2 and not any(_available(e) for e in history[-2:]):
        breaches.append("portal_unavailable")
    window = history[-PORTAL_WINDOW:]
    if len(window) == PORTAL_WINDOW:
        seconds = sorted(e["seconds"] for e in window if isinstance(e.get("seconds"), (int, float)))
        if seconds and seconds[math.ceil(0.95 * len(seconds)) - 1] > PORTAL_LATENCY_LIMIT_S:
            breaches.append("portal_latency")
    return breaches


# ---------------------------------------------------------------- collectors


def _run(*args: str) -> str:
    env = {"PATH": "/usr/sbin:/usr/bin:/sbin:/bin", "LC_ALL": "C"}
    return subprocess.run(args, check=True, text=True, capture_output=True, timeout=60, env=env).stdout


def _sar(*flags: str) -> str:
    """Yesterday's then today's samples, so a window crossing midnight is complete."""
    text = ""
    yesterday = datetime.date.today() - datetime.timedelta(days=1)
    old = pathlib.Path(f"/var/log/sysstat/sa{yesterday:%d}")
    try:
        if old.is_file():
            text += _run("sar", *flags, "-f", str(old))
        text += _run("sar", *flags)
    except (OSError, subprocess.SubprocessError):
        pass
    return text


def container_identities() -> dict[str, str]:
    ids = _run("docker", "ps", "-aq").split()
    if not ids:
        return {}
    out = _run("docker", "inspect", "--format", "{{.Name}} {{printf \"%.12s\" .Id}} {{printf \"%.19s\" .State.StartedAt}} {{.RestartCount}}", *ids)
    identities = {}
    for line in out.splitlines():
        name, _, rest = line.strip().partition(" ")
        identities[name.lstrip("/")] = rest
    return identities


def keycloak_health() -> str | None:
    try:
        return _run("docker", "inspect", "--format", "{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}", KEYCLOAK).strip()
    except (OSError, subprocess.SubprocessError):
        return None


def host_sample() -> dict:
    meminfo = dict(line.split(":", 1) for line in pathlib.Path("/proc/meminfo").read_text().splitlines() if ":" in line)
    root = os.statvfs("/")
    brain = os.statvfs(BRAIN_DATA)
    return {
        "mem_available_bytes": int(meminfo["MemAvailable"].split()[0]) * 1024,
        "cpu_used_percent": parse_sar_cpu(_sar("-u"), CPU_SAMPLES),
        "root_free_bytes": root.f_bavail * root.f_frsize,
        "root_inode_use": round(1 - root.f_favail / root.f_files, 4) if root.f_files else 1.0,
        "brain_volume_use": round(1 - brain.f_bavail / brain.f_blocks, 4) if brain.f_blocks else 1.0,
        "io_await_ms": parse_sar_await(_sar("-d", "-p"), "vda"),
        "containers": container_identities(),
        "keycloak_health": keycloak_health(),
    }


def portal_probe(url: str) -> dict:
    started = time.monotonic()
    try:
        with urllib.request.urlopen(urllib.request.Request(url, method="GET"), timeout=15) as response:
            response.read(1)
            return {"status": response.status, "seconds": round(time.monotonic() - started, 3)}
    except urllib.error.HTTPError as error:
        return {"status": error.code, "seconds": round(time.monotonic() - started, 3)}
    except (OSError, ValueError):
        return {"status": None, "seconds": None}


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="mode", required=True)
    host = sub.add_parser("host")
    host.add_argument("--baseline", required=True)
    host.add_argument("--write-baseline", action="store_true")
    host.add_argument("--stop-on-breach", action="store_true")
    portal = sub.add_parser("portal")
    portal.add_argument("--url", required=True)
    portal.add_argument("--state", required=True)
    a = parser.parse_args(argv)

    if a.mode == "host":
        baseline_path = pathlib.Path(a.baseline)
        if a.write_baseline:
            identities = container_identities()
            fd = os.open(baseline_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
            with os.fdopen(fd, "w") as f:
                json.dump(identities, f, sort_keys=True)
            print(json.dumps({"status": "baseline_written", "containers": sorted(identities)}))
            return 0
        baseline = json.loads(baseline_path.read_text())
        sample = host_sample()
        breaches = evaluate_host(baseline, sample)
        result = {"status": "breach" if breaches else "ok", "breaches": breaches, "sample": {k: v for k, v in sample.items() if k != "containers"}}
        if breaches and a.stop_on_breach:
            subprocess.run(["systemctl", "stop", "osborn-brain"], check=False, timeout=320)
            result["brain_stopped"] = _run("systemctl", "show", "osborn-brain", "--value", "-p", "MainPID").strip() == "0"
        print(json.dumps(result))
        return 3 if breaches else 0

    state = pathlib.Path(a.state)
    history = json.loads(state.read_text()) if state.exists() else []
    history = [*history, portal_probe(a.url)][-2 * PORTAL_WINDOW:]
    state.write_text(json.dumps(history))
    breaches = evaluate_portal(history)
    print(json.dumps({"status": "breach" if breaches else "ok", "breaches": breaches, "last": history[-1]}))
    return 3 if breaches else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
