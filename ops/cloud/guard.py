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
import http.client
import json
import math
import os
import pathlib
import subprocess
import sys
import threading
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
PORTAL_TIMEOUT_S = 15
PORTAL_MAX_INTERVAL_S = 600  # checks run every 5 minutes; a longer silence is a monitoring gap
PORTAL_MAX_BYTES = 4 * 1024**2
KEYCLOAK = "public-zone-keycloak-db-1"
BRAIN_DATA = "/var/lib/osborn-brain"


# ---------------------------------------------------------------- pure functions


SAMPLE_MAX_AGE = datetime.timedelta(minutes=15)  # sysstat collects every 10 minutes
SAMPLE_MAX_GAP = datetime.timedelta(minutes=11)


def _header_date(parts: list[str]) -> datetime.date | None:
    for token in parts:
        for fmt in ("%Y-%m-%d", "%m/%d/%y", "%m/%d/%Y"):
            try:
                return datetime.datetime.strptime(token, fmt).date()
            except ValueError:
                continue
    return None


def _sample_rows(text: str):
    """(timestamp, fields) for each sample row; the date comes from the preceding sar header."""
    day = None
    for line in text.splitlines():
        parts = line.split()
        if parts and parts[0] == "Linux":
            day = _header_date(parts)
            continue
        if day is None or len(parts) < 3 or ":" not in parts[0] or not parts[0][0].isdigit():
            continue
        clock = parts[0]
        if parts[1] in ("AM", "PM"):
            clock = f"{clock} {parts[1]}"
            parts = [parts[0], *parts[2:]]
        try:
            moment = datetime.datetime.strptime(clock, "%I:%M:%S %p" if clock.endswith("M") else "%H:%M:%S").time()
        except ValueError:
            continue
        yield datetime.datetime.combine(day, moment), parts


def parse_sar_cpu_samples(text: str) -> list[tuple[datetime.datetime, float]]:
    """(timestamp, used CPU percent = 100 - %idle) for every `sar -u` sample."""
    samples = []
    for moment, parts in _sample_rows(text):
        if parts[1] == "all":
            try:
                samples.append((moment, round(100.0 - float(parts[-1]), 2)))
            except ValueError:
                continue
    return samples


def parse_sar_await_samples(text: str, device: str) -> list[tuple[datetime.datetime, float]]:
    """(timestamp, await ms) for `device` in `sar -d -p` output."""
    column = dev = None
    samples = []
    for moment, parts in _sample_rows(text):
        if "DEV" in parts and "await" in parts:
            # sysstat versions differ: DEV is the second column on some, the last on others.
            column, dev = parts.index("await"), parts.index("DEV")
        elif column is not None and len(parts) > max(column, dev) and parts[dev] == device:
            try:
                samples.append((moment, float(parts[column])))
            except ValueError:
                continue
    return samples


def parse_sar_cpu(text: str, count: int) -> list[float]:
    return [value for _, value in parse_sar_cpu_samples(text)][-count:]


def parse_sar_await(text: str, device: str) -> float | None:
    samples = parse_sar_await_samples(text, device)
    return samples[-1][1] if samples else None


def recent(samples: list[tuple[datetime.datetime, float]], now: datetime.datetime, count: int) -> list[float]:
    """The newest `count` values if they are current and contiguous; otherwise [] (a monitoring gap)."""
    window = sorted(samples)[-count:]
    if len(window) < count or now - window[-1][0] > SAMPLE_MAX_AGE or window[-1][0] > now + SAMPLE_MAX_GAP:
        return []
    if any(later[0] - earlier[0] > SAMPLE_MAX_GAP for earlier, later in zip(window, window[1:])):
        return []
    return [value for _, value in window]


def evaluate_host(baseline: dict[str, str], sample: dict) -> list[str]:
    breaches = []
    memory = sample.get("mem_available_bytes")
    if memory is None:
        breaches.append("monitoring_gap:memory")
    elif memory < MIN_MEM_AVAILABLE_BYTES:
        breaches.append("memory_below_3gib")
    cpu = sample.get("cpu_used_percent") or []
    if len(cpu) < CPU_SAMPLES:
        breaches.append("monitoring_gap:cpu")
    elif all(value > CPU_LIMIT_PERCENT for value in cpu[-CPU_SAMPLES:]):
        breaches.append("cpu_over_60_for_30_minutes")
    free, inodes = sample.get("root_free_bytes"), sample.get("root_inode_use")
    if free is None or inodes is None:
        breaches.append("monitoring_gap:root")
    else:
        if free < MIN_ROOT_FREE_BYTES:
            breaches.append("root_free_below_20gb")
        if inodes > MAX_INODE_USE:
            breaches.append("root_inodes_over_50")
    volume = sample.get("brain_volume_use")
    if volume is None:
        breaches.append("monitoring_gap:brain_volume")
    elif volume > MAX_BRAIN_VOLUME_USE:
        breaches.append("brain_volume_over_80")
    io = sample.get("io_await_ms")
    if io is None:
        breaches.append("monitoring_gap:io")
    elif io > MAX_IO_AWAIT_MS:
        breaches.append("io_await_over_20ms")
    if sample.get("keycloak_health") != "healthy":
        breaches.append("keycloak_not_healthy")
    containers = sample.get("containers")
    if containers is None:
        breaches.append("monitoring_gap:containers")
        return breaches
    for name, identity in sorted(baseline.items()):
        if containers.get(name) != identity:
            breaches.append(f"container_changed:{name}")
    return breaches


def _available(entry: dict) -> bool:
    status = entry.get("status")
    return isinstance(status, int) and 200 <= status < 400


def _interrupted(history: list[dict]) -> bool:
    if len(history) < 2:
        return False
    earlier, later = history[-2].get("at"), history[-1].get("at")
    if not isinstance(earlier, (int, float)) or not isinstance(later, (int, float)):
        return True
    return later - earlier > PORTAL_MAX_INTERVAL_S or later < earlier


def after_gap(history: list[dict]) -> list[dict]:
    """The history to keep: after an interruption the window restarts at the newest sample."""
    return history[-1:] if _interrupted(history) else history


def evaluate_portal(history: list[dict]) -> list[str]:
    if _interrupted(history):
        return ["monitoring_gap:portal"]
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
    return subprocess.run(args, check=True, text=True, capture_output=True, timeout=60, env={**env, "S_TIME_FORMAT": "ISO"}).stdout


def _sar(*flags: str) -> str:
    """Yesterday's and today's files, each with its own dated header; freshness is checked later."""
    text = ""
    today = datetime.date.today()
    for day in (today - datetime.timedelta(days=1), today):
        path = pathlib.Path(f"/var/log/sysstat/sa{day:%d}")
        if path.is_file():
            try:
                text += _run("sar", *flags, "-f", str(path))
            except (OSError, subprocess.SubprocessError):
                continue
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


def _memory() -> int:
    meminfo = dict(line.split(":", 1) for line in pathlib.Path("/proc/meminfo").read_text().splitlines() if ":" in line)
    return int(meminfo["MemAvailable"].split()[0]) * 1024


def _root() -> tuple[int, float]:
    root = os.statvfs("/")
    return root.f_bavail * root.f_frsize, round(1 - root.f_favail / root.f_files, 4) if root.f_files else 1.0


def _brain_volume() -> float:
    brain = os.statvfs(BRAIN_DATA)
    return round(1 - brain.f_bavail / brain.f_blocks, 4) if brain.f_blocks else 1.0


def _cpu() -> list[float]:
    return recent(parse_sar_cpu_samples(_sar("-u")), datetime.datetime.now(), CPU_SAMPLES)


def _io() -> float | None:
    values = recent(parse_sar_await_samples(_sar("-d", "-p"), "vda"), datetime.datetime.now(), 1)
    return values[0] if values else None


HOST_COLLECTORS = {
    "mem_available_bytes": _memory,
    "cpu_used_percent": _cpu,
    "root": _root,
    "brain_volume_use": _brain_volume,
    "io_await_ms": _io,
    "containers": container_identities,
    "keycloak_health": keycloak_health,
}


def host_sample(collectors: dict = HOST_COLLECTORS) -> dict:
    """Every collector runs independently; a failure becomes None, which evaluates as a monitoring gap."""
    sample: dict = {}
    for key, collect in collectors.items():
        try:
            value = collect()
        except Exception:
            value = None
        if key == "root":
            sample["root_free_bytes"], sample["root_inode_use"] = value if value else (None, None)
        else:
            sample[key] = value
    return sample


def _fetch(url: str, opener) -> int:
    """GET the whole page (bounded); return its status or raise. Runs in a worker thread."""
    with opener(urllib.request.Request(url, method="GET"), timeout=PORTAL_TIMEOUT_S) as response:
        received = 0
        while chunk := response.read(64 * 1024):
            received += len(chunk)
            if received > PORTAL_MAX_BYTES:
                raise ValueError("portal_body_too_large")
        declared = (getattr(response, "headers", None) or {}).get("Content-Length")
        if declared is not None and declared.strip().isdigit() and int(declared) != received:
            raise ValueError("portal_body_truncated")
        return response.status


def portal_probe(url: str, opener=urllib.request.urlopen) -> dict:
    """One GET of the whole page, comparable to the M0 total-request baseline.

    The overall deadline covers the entire transfer: the fetch runs in a daemon thread
    and a slow, trickling or stuck transfer is abandoned at PORTAL_TIMEOUT_S. Failed,
    malformed, truncated and timed-out requests are unavailable samples that keep their
    elapsed time, so they count toward both the availability and the latency checks.
    """
    started = time.monotonic()
    outcome: dict = {}

    def worker() -> None:
        try:
            outcome["status"] = _fetch(url, opener)
        except urllib.error.HTTPError as error:
            outcome["status"] = error.code
        except (OSError, ValueError, http.client.HTTPException):
            outcome["status"] = None

    thread = threading.Thread(target=worker, daemon=True)
    thread.start()
    thread.join(PORTAL_TIMEOUT_S)
    status = outcome.get("status") if not thread.is_alive() else None
    return {"status": status, "seconds": round(time.monotonic() - started, 3), "at": time.time()}


def _stop_brain() -> bool:
    try:
        subprocess.run(["systemctl", "stop", "osborn-brain"], check=False, timeout=320)
        return _run("systemctl", "show", "osborn-brain", "--value", "-p", "MainPID").strip() == "0"
    except (OSError, subprocess.SubprocessError):
        return False


def _load_baseline(path: pathlib.Path) -> dict[str, str] | None:
    try:
        data = json.loads(path.read_text())
    except (OSError, ValueError):
        return None
    if not isinstance(data, dict) or not all(isinstance(k, str) and isinstance(v, str) for k, v in data.items()):
        return None
    return data


def run_host(baseline_path: pathlib.Path, collectors: dict = HOST_COLLECTORS, stop=None) -> tuple[int, dict]:
    """Evaluate the host; an unreadable baseline is itself a breach. `stop` runs on any breach."""
    baseline = _load_baseline(baseline_path)
    sample = host_sample(collectors)
    breaches = evaluate_host(baseline or {}, sample)
    if baseline is None:
        breaches.insert(0, "monitoring_gap:baseline")
    result = {"status": "breach" if breaches else "ok", "breaches": breaches,
              "sample": {k: v for k, v in sample.items() if k != "containers"}}
    if breaches and stop is not None:
        result["brain_stopped"] = stop()
    return (3 if breaches else 0), result


def _load_history(state: pathlib.Path) -> list[dict] | None:
    """Persisted samples, [] when absent, None when unreadable or malformed."""
    if not state.exists():
        return []
    try:
        history = json.loads(state.read_text())
    except (OSError, ValueError):
        return None
    if not isinstance(history, list) or not all(isinstance(e, dict) for e in history):
        return None
    return history


def run_portal(url: str, state: pathlib.Path, probe=portal_probe) -> tuple[int, dict]:
    """One probe; unreadable history is a monitoring gap and is replaced. The state is written atomically."""
    history = _load_history(state)
    corrupt = history is None
    history = [*(history or []), probe(url)][-2 * PORTAL_WINDOW:]
    breaches = ["monitoring_gap:portal"] if corrupt else evaluate_portal(history)
    keep = history[-1:] if corrupt else after_gap(history)
    temp = state.with_name(f".{state.name}.{os.getpid()}.tmp")
    fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "w") as f:
        json.dump(keep, f)
        f.flush()
        os.fsync(f.fileno())
    os.replace(temp, state)
    return (3 if breaches else 0), {"status": "breach" if breaches else "ok", "breaches": breaches, "last": history[-1]}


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
        code, result = run_host(baseline_path, stop=_stop_brain if a.stop_on_breach else None)
        print(json.dumps(result))
        return code

    code, result = run_portal(a.url, pathlib.Path(a.state))
    print(json.dumps(result))
    return code


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
