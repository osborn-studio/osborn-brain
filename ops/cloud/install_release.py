#!/usr/bin/python3 -I
"""Install a packaged Brain release on the provisioned cloud host (upgrade only).

Generalizes the one-time 2026-09-24 upgrade scripts that were run on Daoplatform.
The host must already be provisioned (users, loop volume, egress units, running
Brain). This script never touches Docker, other services, host packages or the
egress relays: an archive whose egress files differ from the installed ones is
refused. Modes:

  --check-drift   read-only: compare the installed units with this archive's
  --dry-run       stage, verify the release and run the runtime check; no switch
  (default)       dry-run steps, then stop Brain, back up, switch, start, verify,
                  and roll back automatically on any failure

Brain must be hard-paused (control.pause_intent = 1) before and after the switch.
Pure functions below are unit-tested in test_install_release.py.
"""

from __future__ import annotations

import argparse
import hashlib
import io
import contextlib
import fcntl
import json
import os
import pathlib
import pwd
import shutil
import signal
import sqlite3
import stat
import subprocess
import sys
import tarfile
import time
import uuid
from contextlib import closing

P = pathlib.Path
BASE = P("/opt/osborn-brain")
DATA = P("/var/lib/osborn-brain")
STATE = DATA / "state"
CONFIG = STATE / "config/runtime.json"
UNIT_DIR = P("/etc/systemd/system")
LOGROTATE = P("/etc/logrotate.d/osborn-brain")
LOCK = P("/run/osborn-brain-install.lock")
BRAIN_USER = "osborn-brain"
EGRESS_USERS = ("osborn-brain-egress", "osborn-brain-pa-egress")
HEALTH_URL = "http://127.0.0.1:43127/api/health"

ARCHIVE_MAX_BYTES = 64 * 1024**2
ARCHIVE_MAX_MEMBERS = 20_000
MEMBER_MAX_BYTES = 16 * 1024**2
LABEL_CHARS = set("abcdefghijklmnopqrstuvwxyz0123456789-")

# Files the archive's cloud/ directory must carry (templates rendered on install).
CLOUD_FILES = (
    "deepseek-egress.py",
    "osborn-brain.service",
    "osborn-brain.service.d/30-deepseek.conf.in",
    "osborn-brain.service.d/40-resources.conf",
    "osborn-brain.service.d/50-pa-machine.conf",
    "osborn-brain-egress.service",
    "osborn-brain-egress.socket",
    "osborn-brain-pa-egress.service",
    "osborn-brain-pa-egress.socket",
    "osborn-brain.logrotate",
)
# Installed by this script (Brain-owned). Egress units are verified, never rewritten.
MANAGED_UNITS = (
    "osborn-brain.service",
    "osborn-brain.service.d/30-deepseek.conf",
    "osborn-brain.service.d/40-resources.conf",
    "osborn-brain.service.d/50-pa-machine.conf",
)
VERIFIED_EGRESS = (
    "osborn-brain-egress.service",
    "osborn-brain-egress.socket",
    "osborn-brain-pa-egress.service",
    "osborn-brain-pa-egress.socket",
)

# Rollback thresholds agreed in docs/deployment/CLOUD-MIGRATION-M0.md.
MIN_ROOT_FREE_BYTES = 20 * 10**9
MAX_INODE_USE = 0.50
MAX_BRAIN_VOLUME_USE = 0.80
MIN_MEM_AVAILABLE_BYTES = 3 * 1024**3
FILE_SIZE_LIMIT = 4 * 1024**3
HEADROOM_MARGIN_BYTES = 256 * 1024**2


class InstallError(Exception):
    """A refusal with a stable, secret-free code and an optional diagnostic tail."""

    def __init__(self, code: str, detail: str = ""):
        super().__init__(code)
        self.detail = detail


def fail(code: str) -> None:
    raise InstallError(code)


# ---------------------------------------------------------------- pure functions


def check_label(label: str) -> None:
    if not (1 <= len(label) <= 32) or not set(label) <= LABEL_CHARS or label[0] == "-":
        fail("invalid_label")


def check_release_id(release_id: str) -> None:
    if len(release_id) != 64 or any(c not in "0123456789abcdef" for c in release_id):
        fail("invalid_release_id")


def check_members(members: list[tarfile.TarInfo]) -> None:
    """Only plain files and directories under release/ and cloud/; no escapes or metadata."""
    if not members or len(members) > ARCHIVE_MAX_MEMBERS:
        fail("archive_member_count")
    seen: set[str] = set()
    for m in members:
        name = m.name
        parts = name.split("/")
        if (
            name.startswith("/")
            or "\\" in name
            or any(p in ("", ".", "..") for p in parts)
            or parts[0] not in ("release", "cloud")
        ):
            fail("archive_member_path")
        if any(p.startswith("._") or p == ".DS_Store" for p in parts):
            fail("archive_member_metadata")
        if not (m.isfile() or m.isdir()):
            fail("archive_member_type")
        if m.isfile() and m.size > MEMBER_MAX_BYTES:
            fail("archive_member_size")
        if m.mode & (stat.S_ISUID | stat.S_ISGID | stat.S_ISVTX | 0o022):
            fail("archive_member_mode")
        if name in seen:
            fail("archive_member_duplicate")
        seen.add(name)
    for required in ("release/release-manifest.json", *(f"cloud/{f}" for f in CLOUD_FILES)):
        if required not in seen:
            fail("archive_member_missing")


def render_units(cloud: dict[str, str], uid: int, release_dir: str) -> dict[str, str]:
    """Target path (relative to /etc/systemd/system) -> rendered text."""
    if not release_dir.startswith(str(BASE) + "/release-") or "\n" in release_dir or " " in release_dir:
        fail("invalid_release_dir")
    if uid <= 0:
        fail("invalid_uid")
    drop = cloud["osborn-brain.service.d/30-deepseek.conf.in"]
    if drop.count("@RELEASE_DIR@") != 1:
        fail("invalid_template")
    rendered = {
        "osborn-brain.service": cloud["osborn-brain.service"],
        "osborn-brain.service.d/30-deepseek.conf": drop.replace("@RELEASE_DIR@", release_dir),
        "osborn-brain.service.d/40-resources.conf": cloud["osborn-brain.service.d/40-resources.conf"],
        "osborn-brain.service.d/50-pa-machine.conf": cloud["osborn-brain.service.d/50-pa-machine.conf"],
    }
    for name in VERIFIED_EGRESS:
        text = cloud[name]
        if name.endswith(".service") and text.count("@BRAIN_UID@") != 2:
            fail("invalid_template")
        rendered[name] = text.replace("@BRAIN_UID@", str(uid))
    for text in rendered.values():
        if "@RELEASE_DIR@" in text or "@BRAIN_UID@" in text:
            fail("unrendered_template")
    return rendered


def release_dir_from_dropin(text: str) -> str:
    """The release directory the installed 30-deepseek.conf drop-in points at."""
    lines = [line for line in text.splitlines() if line.startswith("ExecStart=") and line != "ExecStart="]
    if len(lines) != 1:
        fail("dropin_execstart")
    for token in lines[0].split():
        if token.endswith("/src/cli/brain-local-runtime.ts"):
            release = token[: -len("/src/cli/brain-local-runtime.ts")]
            if release.startswith(str(BASE) + "/release"):
                return release
    fail("dropin_release")
    raise AssertionError  # unreachable


def plan_config(old: dict, release_dir: str) -> dict:
    """Only the Curator dependency paths follow the release; everything else is preserved."""
    if old.get("runtime_root") != str(STATE):
        fail("config_runtime_root")
    provider = old.get("provider") or {}
    if provider.get("kind") != "deepseek-api" or provider.get("transport") != "unix-egress":
        fail("config_provider")
    if "ima_inbox" in old:
        fail("config_ima_inbox")
    if not isinstance(old.get("cloud_machine"), dict):
        fail("config_cloud_machine")
    machine = old["cloud_machine"]
    # cloud_machine.owners[] excludes the legacy scalar owner / max_jobs / budget (config/local-runtime.schema.json).
    if "owners" in machine and any(k in machine for k in ("owner", "max_jobs", "budget")):
        fail("config_owners_mixed")
    new = json.loads(json.dumps(old))
    curator = new["dependencies"]["curator"]
    curator["package_root"] = f"{release_dir}/curator"
    curator["release_manifest"] = f"{release_dir}/curator-release/release.json"
    return new


def preflight_errors(obs: dict) -> list[str]:
    """Host observations -> refusal codes (empty list = may proceed)."""
    errors = []
    expect = {
        "systemd_version_ok": True,
        "brain_active": True,
        "private_network": "yes",
        "memory_max": "2147483648",
        "cpu_quota": "600ms",
        "loop_backed": True,
        "daemon_reload_clean": True,
        "config_private": True,
        "paused": True,
        "users_distinct": True,
        "logrotate_available": True,
        "release_parent_safe": True,
    }
    for key, value in expect.items():
        if obs.get(key) != value:
            errors.append(f"preflight_{key}")
    if obs.get("root_free_bytes", 0) < MIN_ROOT_FREE_BYTES:
        errors.append("threshold_root_free")
    if obs.get("root_inode_use", 1) > MAX_INODE_USE:
        errors.append("threshold_root_inodes")
    if obs.get("brain_volume_use", 1) > MAX_BRAIN_VOLUME_USE:
        errors.append("threshold_brain_volume")
    if obs.get("mem_available_bytes", 0) < MIN_MEM_AVAILABLE_BYTES:
        errors.append("threshold_memory")
    if obs.get("largest_state_file_bytes", FILE_SIZE_LIMIT) >= FILE_SIZE_LIMIT:
        errors.append("state_file_over_limit")
    return errors


def ancestor_safe(mode: int, uid: int) -> bool:
    """The release validator's ancestor rule: no group/other write unless a root-owned sticky directory."""
    return not (mode & 0o022) or (uid == 0 and bool(mode & stat.S_ISVTX))


def drift(rendered: dict[str, str], live: dict[str, str | None]) -> list[str]:
    """Names whose installed text differs from the rendered text."""
    return sorted(name for name, text in rendered.items() if live.get(name) != text)


def fingerprint(db_path: P) -> str:
    """Schema, headers and every row of a SQLite file, hashed row by row (bounded memory, read-only)."""
    digest = hashlib.sha256()

    def feed(value) -> None:
        digest.update(repr(value).encode())
        digest.update(b"\n")

    with closing(sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)) as db:
        if db.execute("pragma integrity_check").fetchone()[0] != "ok":
            fail("sqlite_integrity")
        for key in ("user_version", "application_id", "page_size", "auto_vacuum"):
            feed(db.execute(f"pragma {key}").fetchone())
        for row in db.execute(
            "select type, name, tbl_name, sql from sqlite_master where name not in "
            "('events_bridge_lookup','events_source_access_lookup') order by type, name"
        ):
            feed(row)
        tables = list(db.execute("select name, sql from sqlite_master where type='table' order by name"))
        for name, sql in tables:
            feed((name, sql))
            quoted = '"' + name.replace('"', '""') + '"'
            for row in db.execute(f"select * from {quoted}"):
                feed(row)
    return digest.hexdigest()


def enough_headroom(free: int, database: int) -> bool:
    """Room on the Brain volume for the deployment backup plus one compatibility copy."""
    return free >= 2 * database + HEADROOM_MARGIN_BYTES


def normalize_sidecars(state: P, uid: int, gid: int) -> None:
    """Root-side SQLite reads of a stopped database can recreate -wal/-shm as root; the runtime
    refuses to start with files it does not own (unsafe_file), so hand them back first."""
    for suffix in ("-wal", "-shm", "-journal"):
        path = state / f"brain.sqlite{suffix}"
        try:
            info = path.lstat()
        except FileNotFoundError:
            continue
        if not stat.S_ISREG(info.st_mode):
            fail("sqlite_sidecar_unsafe")
        os.chown(path, uid, gid, follow_symlinks=False)
        os.chmod(path, 0o600)


def paused(db_path: P) -> bool:
    with closing(sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)) as db:
        row = db.execute("select pause_intent from control where singleton = 1").fetchone()
    return row is not None and row[0] == 1


# ---------------------------------------------------------------- host executor


def run(*args: str, timeout: int = 310) -> str:
    try:
        return subprocess.run(args, check=True, text=True, capture_output=True, timeout=timeout).stdout.strip()
    except subprocess.CalledProcessError as error:
        tail = f"{error.stdout or ''}\n{error.stderr or ''}".strip()[-800:]
        raise InstallError(f"command_failed:{pathlib.PurePath(args[0]).name}", tail) from None
    except subprocess.TimeoutExpired:
        raise InstallError(f"command_timeout:{pathlib.PurePath(args[0]).name}") from None


@contextlib.contextmanager
def deployment_lock(path: P):
    """Host-wide exclusive lock held for the whole run, so installations never interleave."""
    fd = os.open(path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    try:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            fail("installer_already_running")
        yield
    finally:
        os.close(fd)


def restore_copy(source: P, target: P, uid: int, gid: int) -> None:
    """Stream `source` to a new private file `target` (bounded memory, fsynced)."""
    fd = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "wb") as out, open(source, "rb") as src:
        os.fchown(out.fileno(), uid, gid)
        os.fchmod(out.fileno(), 0o600)
        shutil.copyfileobj(src, out, 1024 * 1024)
        out.flush()
        os.fsync(out.fileno())


def prop(unit: str, name: str) -> str:
    return run("systemctl", "show", unit, "--value", "-p", name)


def write_new(path: P, body: bytes, mode: int, owner: tuple[int, int] | None = None) -> None:
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, mode)
    with os.fdopen(fd, "wb") as f:
        if owner:
            os.fchown(f.fileno(), *owner)
        os.fchmod(f.fileno(), mode)
        f.write(body)
        f.flush()
        os.fsync(f.fileno())


def replace_atomic(path: P, body: bytes, mode: int, owner: tuple[int, int] | None = None) -> None:
    temp = path.with_name(f".{path.name}.install-{uuid.uuid4().hex}")
    write_new(temp, body, mode, owner)
    os.replace(temp, path)
    fd = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def sandbox(*command: str, scratch: P, writable: P | None = None) -> str:
    """Run as the Brain user with no network, inside the Brain slice and resource bounds.
    `writable` additionally opens one directory under DATA (the budget migration writes state/)."""
    return run(
        "systemd-run", "--quiet", "--wait", "--pipe", "--collect", f"--unit=osborn-brain-check-{uuid.uuid4().hex}",
        "-p", "Slice=osbornbrain.slice", "-p", f"User={BRAIN_USER}", "-p", f"Group={BRAIN_USER}",
        "-p", "PrivateNetwork=yes", "-p", "PrivateDevices=yes", "-p", "PrivateTmp=yes",
        "-p", "MemoryMax=512M", "-p", "MemorySwapMax=0", "-p", "CPUQuota=25%", "-p", "TasksMax=64",
        "-p", "IOWeight=10", "-p", "Nice=10", "-p", "RuntimeMaxSec=60",
        "-p", "ProtectSystem=strict", "-p", "ProtectHome=yes", "-p", "NoNewPrivileges=yes",
        "-p", f"ReadOnlyPaths={DATA}", "-p", f"ReadWritePaths={scratch}" + (f" {writable}" if writable else ""),
        "-p", "InaccessiblePaths=-/var/lib/docker -/run/docker.sock",
        "-p", f"Environment=HOME={scratch} PATH=/usr/bin:/bin PYTHONDONTWRITEBYTECODE=1",
        "-p", f"WorkingDirectory={scratch}", "--", *command,
    )


def bun(*args: str, scratch: P, writable: P | None = None) -> str:
    return sandbox(str(BASE / "bin/bun"), "--no-install", "--no-env-file", *args, scratch=scratch, writable=writable)


def container_identity() -> str:
    ids = run("docker", "ps", "-q").split()
    return run("docker", "inspect", "--format", "{{.Id}} {{.State.StartedAt}} {{.RestartCount}}", *ids) if ids else ""


def read_live_units() -> dict[str, str | None]:
    live: dict[str, str | None] = {}
    for name in (*MANAGED_UNITS, *VERIFIED_EGRESS):
        path = UNIT_DIR / name
        live[name] = path.read_text() if path.is_file() and not path.is_symlink() else None
    return live


def observe(uid: int) -> dict:
    root = os.statvfs("/")
    brain = os.statvfs(DATA)
    mounted = run("findmnt", "-n", "-o", "SOURCE", "--target", str(DATA))
    meminfo = dict(line.split(":", 1) for line in P("/proc/meminfo").read_text().splitlines() if ":" in line)
    state_files = [p for p in STATE.iterdir() if p.is_file() and not p.is_symlink()]
    egress_uids = {pwd.getpwnam(u).pw_uid for u in EGRESS_USERS}
    return {
        "systemd_version_ok": int(run("systemctl", "--version").split()[1]) >= 255,
        # `is-active` exits non-zero for a stopped unit: that is an observation, not a failure.
        "brain_active": subprocess.run(["systemctl", "is-active", "osborn-brain"], text=True,
                                       capture_output=True, timeout=30).stdout.strip() == "active",
        "private_network": prop("osborn-brain", "PrivateNetwork"),
        "memory_max": prop("osborn-brain", "MemoryMax"),
        "cpu_quota": prop("osborn-brain", "CPUQuotaPerSecUSec"),
        "loop_backed": mounted.startswith("/dev/loop") and run("losetup", "-n", "-O", "BACK-FILE", mounted) == str(BASE / "data.img"),
        "daemon_reload_clean": all(
            line.partition("=")[2] == "no"
            for line in run("systemctl", "show", "*", "-p", "NeedDaemonReload").splitlines()
            if line.startswith("NeedDaemonReload=")
        ),
        "config_private": CONFIG.stat().st_mode & 0o777 == 0o600,
        "paused": paused(STATE / "brain.sqlite"),
        "users_distinct": uid not in egress_uids and len(egress_uids) == len(EGRESS_USERS),
        "logrotate_available": P("/usr/sbin/logrotate").is_file() and P("/etc/logrotate.d").is_dir(),
        "release_parent_safe": all(ancestor_safe(p.stat().st_mode, p.stat().st_uid) for p in (P("/"), *reversed(BASE.parents), BASE)),
        "root_free_bytes": root.f_bavail * root.f_frsize,
        "root_inode_use": 1 - root.f_favail / root.f_files if root.f_files else 1,
        "brain_volume_use": 1 - brain.f_bavail / brain.f_blocks if brain.f_blocks else 1,
        "mem_available_bytes": int(meminfo["MemAvailable"].split()[0]) * 1024,
        "largest_state_file_bytes": max((p.stat().st_size for p in state_files), default=0),
    }


def load_archive(archive: P, sha256: str) -> tuple[bytes, list[tarfile.TarInfo], dict[str, str]]:
    info = archive.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_size > ARCHIVE_MAX_BYTES:
        fail("archive_file")
    data = archive.read_bytes()
    if hashlib.sha256(data).hexdigest() != sha256:
        fail("archive_sha256")
    with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as tf:
        members = tf.getmembers()
        check_members(members)
        cloud = {f: tf.extractfile(f"cloud/{f}").read().decode() for f in CLOUD_FILES}
    return data, members, cloud


def reusable_release(target: P, uid: int) -> bool:
    """True when `target` is a release directory an earlier run already staged and froze.

    Its content is still re-verified against the release id before use.
    """
    try:
        info = target.lstat()
    except FileNotFoundError:
        return False
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != uid:
        fail("release_dir_foreign")
    if info.st_mode & 0o222:
        fail("release_dir_writable")
    return True


def stage_release(data: bytes, members: list[tarfile.TarInfo], target: P, uid: int, gid: int) -> None:
    """Extract release/ into a new directory owned by the Brain user, read-only."""
    if target.exists():
        fail("release_dir_exists")
    temp = target.with_name(f".{target.name}.stage-{uuid.uuid4().hex}")
    temp.mkdir(mode=0o700)
    try:
        with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as tf:
            ordered = sorted((m for m in members if m.name.startswith("release/")), key=lambda m: m.name)
            for m in ordered:
                rel = m.name[len("release/"):]
                if not rel:
                    continue
                dest = temp / rel
                if m.isdir():
                    dest.mkdir(mode=0o700)
                else:
                    write_new(dest, tf.extractfile(m).read(), 0o600)
        for dirpath, dirnames, filenames in os.walk(temp, topdown=False):
            for name in filenames:
                path = P(dirpath) / name
                os.chown(path, uid, gid)
                os.chmod(path, 0o400)
            os.chown(dirpath, uid, gid)
            os.chmod(dirpath, 0o500)
        os.rename(temp, target)
    except BaseException:
        subprocess.run(["rm", "-rf", "--one-file-system", str(temp)], check=False)
        raise


@contextlib.contextmanager
def scratch(base: P, uid: int, gid: int):
    """A private working directory for checks; always removed (deployment backups live elsewhere)."""
    work = base / f"install-{uuid.uuid4().hex}"
    work.mkdir(mode=0o700)
    try:
        os.chown(work, uid, gid)
        yield work
    finally:
        shutil.rmtree(work, ignore_errors=True)


def verify_release(release: P, release_id: str, scratch: P) -> None:
    code = (
        f'import {{validateRelease}} from "{release}/ops/local-console/release.ts";'
        f'const r=validateRelease("{release}","{release_id}");'
        f'if(r.id!=="{release_id}")throw new Error("release_mismatch");console.log("release_verified")'
    )
    if bun("-e", code, scratch=scratch) != "release_verified":
        fail("release_not_verified")


def verify_compatibility(source: P, releases: list[P], work: P, uid: int, gid: int) -> None:
    """Open a private copy of `source` with each release's store; none may change it."""
    probe = work / f"compat-{uuid.uuid4().hex}.sqlite"
    with closing(sqlite3.connect(f"file:{source}?mode=ro", uri=True)) as src, closing(sqlite3.connect(probe)) as dst:
        src.backup(dst)
    os.chmod(probe, 0o600)
    os.chown(probe, uid, gid)
    try:
        _open_with_each(probe, releases, work)
    finally:
        probe.unlink(missing_ok=True)


def _open_with_each(probe: P, releases: list[P], work: P) -> None:
    initial = fingerprint(probe)
    for root in releases:
        code = (
            f'import {{LocalConsoleStore}} from "{root}/src/local-console/store.ts";'
            f'const s=new LocalConsoleStore({{path:"{probe}",snapshots:"{work}/snapshots"}});s.close();'
            'console.log("compatibility_verified")'
        )
        if bun("-e", code, scratch=work) != "compatibility_verified":
            fail("compatibility_not_verified")
        if fingerprint(probe) != initial:
            fail("compatibility_changed_database")


def runtime_check(config: dict, release: P, work: P, uid: int, gid: int) -> None:
    root = work / "runtime"
    root.mkdir(mode=0o700)
    os.chown(root, uid, gid)
    for leaf in ("sources", "artifacts", "receipts", "logs", "config", "backups", "provider-work", "curator-work"):
        (root / leaf).mkdir(mode=0o700)
        os.chown(root / leaf, uid, gid)
    write_new(root / "config/local-console.json", json.dumps({"schema_version": 1, "port": 43127, "concurrency": 1}).encode(), 0o600, (uid, gid))
    check = dict(json.loads(json.dumps(config)), runtime_root=str(root))
    path = work / "runtime-check.json"
    write_new(path, json.dumps(check).encode(), 0o600, (uid, gid))
    result = json.loads(bun(str(release / "src/cli/brain-local-runtime.ts"), "check", "--config", str(path), scratch=work))
    if result.get("ok") is not True:
        fail("runtime_check_failed")


def check_logrotate(text: str, work: P) -> None:
    """Parse the rendered rotation policy without rotating anything."""
    path = work / "osborn-brain.logrotate"
    write_new(path, text.encode(), 0o644)
    run("logrotate", "--debug", "--state", str(work / "logrotate.state"), str(path))


def healthy(pid: str) -> bool:
    return run("nsenter", "--target", pid, "--net", "--", "curl", "-sS", "--max-time", "5", "-o", "/dev/null", "-w", "%{http_code}", HEALTH_URL) == "200"


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--archive", required=True)
    parser.add_argument("--sha256", required=True)
    parser.add_argument("--release-id", required=True)
    parser.add_argument("--label", required=True)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--check-drift", action="store_true")
    mode.add_argument("--dry-run", action="store_true")
    a = parser.parse_args(argv)
    if sys.flags.optimize:
        fail("optimize_disables_gates")
    if os.geteuid() != 0:
        fail("root_required")
    os.umask(0o077)
    with deployment_lock(LOCK):
        return locked_main(a)


def locked_main(a) -> int:
    check_label(a.label)
    check_release_id(a.release_id)
    account = pwd.getpwnam(BRAIN_USER)
    uid, gid = account.pw_uid, account.pw_gid
    data, members, cloud = load_archive(P(a.archive), a.sha256)
    live = read_live_units()
    current_release = release_dir_from_dropin(live["osborn-brain.service.d/30-deepseek.conf"] or "")
    if a.check_drift:
        rendered = render_units(cloud, uid, current_release)
        print(json.dumps({"status": "drift_checked", "current_release": current_release, "differs": drift(rendered, live)}))
        return 0

    errors = preflight_errors(observe(uid))
    if errors:
        print(json.dumps({"status": "refused", "errors": errors}))
        return 2
    installed_egress = (BASE / "egress/deepseek-egress.py").read_text()
    if installed_egress != cloud["deepseek-egress.py"]:
        fail("egress_update_not_supported")
    release = BASE / f"release-{a.label}-{a.release_id[:12]}"
    if str(release) == current_release:
        fail("release_already_current")
    rendered = render_units(cloud, uid, str(release))
    if [n for n in drift(rendered, live) if n in VERIFIED_EGRESS]:
        fail("egress_update_not_supported")

    reused = reusable_release(release, uid)
    if not reused:
        stage_release(data, members, release, uid, gid)
    with scratch(DATA, uid, gid) as work:
        return verify_and_switch(a, release, rendered, live, cloud, current_release, reused, work, uid, gid)


def database_bytes() -> int:
    return sum(p.stat().st_size for p in (STATE / "brain.sqlite", STATE / "brain.sqlite-wal") if p.exists())


def free_bytes(path: P) -> int:
    info = os.statvfs(path)
    return info.f_bavail * info.f_frsize


def verify_and_switch(a, release, rendered, live, cloud, current_release, reused, work, uid, gid) -> int:
    if not enough_headroom(free_bytes(DATA), database_bytes()):
        fail("insufficient_headroom")
    verify_release(release, a.release_id, work)
    old_bytes = CONFIG.read_bytes()
    config = plan_config(json.loads(old_bytes), str(release))
    verify_compatibility(STATE / "brain.sqlite", [release, P(current_release)], work, uid, gid)
    runtime_check(config, release, work, uid, gid)
    check_logrotate(cloud["osborn-brain.logrotate"], work)
    if a.dry_run:
        print(json.dumps({"status": "dry_run_verified", "release": str(release), "reused": reused,
                          "current_release": current_release, "unit_changes": drift(rendered, live)}))
        return 0
    return switch(a.release_id, release, rendered, live, old_bytes, config, cloud, work, uid, gid)


def switch(release_id, release, rendered, live, old_bytes, config, cloud, work, uid, gid) -> int:
    if not enough_headroom(free_bytes(DATA), database_bytes()):
        fail("insufficient_headroom")
    containers = container_identity()
    config_stat = CONFIG.stat()
    old_logrotate = LOGROTATE.read_bytes() if LOGROTATE.exists() else None
    backup = DATA / f"deploy-backup-{time.strftime('%Y%m%dT%H%M%SZ', time.gmtime())}-{uuid.uuid4().hex[:6]}"
    changed = False
    for sig in (signal.SIGHUP, signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, signal.SIG_IGN)
    try:
        run("systemctl", "stop", "osborn-brain")
        if prop("osborn-brain", "MainPID") != "0":
            fail("stop_not_verified")
        backup.mkdir(mode=0o700)
        write_new(backup / "runtime.json", old_bytes, 0o600)
        units = backup / "units"
        units.mkdir(mode=0o700)
        (units / "osborn-brain.service.d").mkdir(mode=0o700)
        for name in MANAGED_UNITS:
            if live[name] is not None:
                write_new(units / name, live[name].encode(), 0o600)
        with closing(sqlite3.connect(f"file:{STATE / 'brain.sqlite'}?mode=ro", uri=True)) as src, closing(sqlite3.connect(backup / "brain.sqlite")) as dst:
            src.backup(dst)
        normalize_sidecars(STATE, uid, gid)
        os.chmod(backup / "brain.sqlite", 0o600)
        # The exact data being migrated: the stopped database, not the earlier live copy.
        if not paused(backup / "brain.sqlite"):
            fail("pause_not_held")
        verify_compatibility(backup / "brain.sqlite", [release], work, uid, gid)
        changed = True
        replace_atomic(CONFIG, json.dumps(config).encode(), 0o600, (config_stat.st_uid, config_stat.st_gid))
        for name in MANAGED_UNITS:
            replace_atomic(UNIT_DIR / name, rendered[name].encode(), 0o644)
        replace_atomic(LOGROTATE, cloud["osborn-brain.logrotate"].encode(), 0o644)
        run("systemctl", "daemon-reload")
        if str(release / "src/cli/brain-local-runtime.ts") not in prop("osborn-brain", "ExecStart"):
            fail("execstart_not_switched")
        if prop("osborn-brain", "LimitFSIZE") != str(FILE_SIZE_LIMIT):
            fail("file_size_limit_not_applied")
        restarts = prop("osborn-brain", "NRestarts")
        normalize_sidecars(STATE, uid, gid)
        run("systemctl", "start", "osborn-brain")
        pid = prop("osborn-brain", "MainPID")
        if pid == "0":
            fail("start_not_verified")
        for _ in range(3):
            time.sleep(5)
            if run("systemctl", "is-active", "osborn-brain") != "active" or prop("osborn-brain", "MainPID") != pid or prop("osborn-brain", "NRestarts") != restarts:
                fail("service_not_stable")
        if prop("osborn-brain", "PrivateNetwork") != "yes" or prop("osborn-brain", "MemoryMax") != "2147483648":
            fail("isolation_not_preserved")
        if not healthy(pid):
            fail("health_check_failed")
        if not paused(STATE / "brain.sqlite"):
            fail("pause_not_preserved")
    except BaseException as failure:
        status = rollback(changed, backup, live, old_bytes, config_stat, old_logrotate, uid, gid)
        code = failure.args[0] if isinstance(failure, InstallError) else type(failure).__name__
        detail = failure.detail if isinstance(failure, InstallError) else ""
        print(json.dumps({"status": status, "trigger": code, "detail": detail, "backup": str(backup)}))
        return 1
    print(json.dumps({
        "status": "installed_paused",
        "release_id": release_id,
        "release": str(release),
        "backup": str(backup),
        "other_containers_unchanged": container_identity() == containers,
    }))
    return 0


def rollback(changed, backup, live, old_bytes, config_stat, old_logrotate, uid, gid) -> str:
    try:
        run("systemctl", "stop", "osborn-brain")
        if prop("osborn-brain", "MainPID") != "0":
            return "rollback_incomplete_stop_not_verified"
        if changed:
            for suffix in ("", "-wal", "-shm", "-journal"):
                current = STATE / f"brain.sqlite{suffix}"
                if current.exists():
                    os.replace(current, backup / f"failed-new.sqlite{suffix}")
            restore_copy(backup / "brain.sqlite", STATE / "brain.sqlite", uid, gid)
            replace_atomic(CONFIG, old_bytes, 0o600, (config_stat.st_uid, config_stat.st_gid))
            for name in MANAGED_UNITS:
                if live[name] is None:
                    (UNIT_DIR / name).unlink(missing_ok=True)
                else:
                    replace_atomic(UNIT_DIR / name, live[name].encode(), 0o644)
            if old_logrotate is None:
                LOGROTATE.unlink(missing_ok=True)
            else:
                replace_atomic(LOGROTATE, old_logrotate, 0o644)
        run("systemctl", "daemon-reload")
        normalize_sidecars(STATE, uid, gid)
        run("systemctl", "start", "osborn-brain")
        time.sleep(2)
        return "rolled_back_active" if run("systemctl", "is-active", "osborn-brain") == "active" else "rollback_incomplete_not_active"
    except Exception:
        return "rollback_incomplete"


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except InstallError as refusal:
        print(json.dumps({"status": "refused", "errors": [refusal.args[0]], "detail": refusal.detail}))
        sys.exit(2)
