#!/usr/bin/python3 -I
"""Daily encrypted export of the cloud Brain's own verified backup (migration M4).

Runs as root on the host (osborn-brain-backup.service). Steps:
  1. ask Brain, through the host-loopback console bridge, to create an internal backup
     (Brain's createBackup: consistent SQLite snapshot + sources + artifacts + manifest) and
     wait until it is verified and complete;
  2. pack that backup directory deterministically (tar + xz);
  3. encrypt it for the owner's RSA certificate (openssl cms, AES-256-CBC); the private key
     never exists on this host;
  4. write the ciphertext and a JSON sidecar (both hashes) atomically outside Brain's volume;
  5. keep the newest N exports and M internal backups.
The Mac pulls the newest export (backup_pull.py). Pure functions are tested in test_backup_export.py.
"""

from __future__ import annotations

import argparse
import contextlib
import fcntl
import hashlib
import http.cookiejar
import io
import json
import lzma
import os
import pathlib
import re
import shutil
import signal
import stat
import subprocess
import sys
import tarfile
import time
import urllib.request

P = pathlib.Path
CONSOLE = "http://127.0.0.1:43127"
INTERNAL = P("/var/lib/osborn-brain/state/backups")
OUT = P("/var/backups/osborn-brain")
RECIPIENT = P("/etc/osborn-brain/backup-recipient.pem")
LOCK = P("/run/osborn-brain-backup.lock")
BACKUP_ID = re.compile(r"^backup-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")
EXPORT = re.compile(r"^brain-\d{8}T\d{6}Z-[0-9a-f]{8}\.cms$")
FORMAT = "tar+xz, CMS enveloped (AES-256-CBC, RSA recipient), DER"
# xz preset 6 compresses with ~94 MiB; preset 9 needs ~674 MiB, above the service's MemoryMax=256M.
XZ_PRESET = 6


class ExportError(Exception):
    """A refusal with a stable code."""


def fail(code: str) -> None:
    raise ExportError(code)


# ---------------------------------------------------------------- pure functions


def wait_for_backup(read_status, previous: str | None, timeout: float, sleep=time.sleep, now=time.monotonic) -> str:
    """Poll Brain's backup status until a new, verified, complete internal backup exists."""
    # Brain's target state is "idle" | "running" | "succeeded" | "failed" (backup-control.ts).
    deadline = now() + timeout
    while now() < deadline:
        internal = read_status()["internal"]
        if internal.get("state") == "failed" or internal.get("last_error"):
            fail("backup_failed")
        latest = internal.get("latest_backup_id")
        if internal.get("state") == "succeeded" and latest and latest != previous:
            if internal.get("verified") is not True:
                fail("backup_not_verified")
            if internal.get("completeness") != "complete":
                fail("backup_incomplete")
            if not BACKUP_ID.match(latest):
                fail("backup_id_invalid")
            return latest
        sleep(2)
    fail("backup_timeout")
    raise AssertionError  # unreachable


KEY_MATERIAL = re.compile(r"(^|/)user-keys(/|$)|\.key(\.cms)?$")


def build_archive(backup_dir: P, out: P) -> None:
    """Stream a deterministic tar.xz of one backup directory, rooted at its name, into `out`.
    Per-user key material (host key store, escrow blobs) is never part of an archive (spec 7.4)."""
    entries: list[tuple[str, P | None]] = [(backup_dir.name, None)]
    for dirpath, dirnames, filenames in os.walk(backup_dir):
        dirnames.sort()
        for name in sorted(dirnames + filenames):
            path = P(dirpath) / name
            info = path.lstat()
            rel = f"{backup_dir.name}/{path.relative_to(backup_dir).as_posix()}"
            if KEY_MATERIAL.search(rel):
                fail("backup_member_key_material")
            if stat.S_ISDIR(info.st_mode):
                entries.append((rel, None))
            elif stat.S_ISREG(info.st_mode):
                entries.append((rel, path))
            else:
                fail("backup_member_type")
    fd = os.open(out, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "wb") as raw, lzma.LZMAFile(raw, "wb", preset=XZ_PRESET) as xz, \
            tarfile.open(fileobj=xz, mode="w", format=tarfile.PAX_FORMAT) as tf:
        for name, path in sorted(entries):
            member = tarfile.TarInfo(name)
            member.uid = member.gid = 0
            member.uname = member.gname = ""
            member.mtime = 0
            if path is None:
                member.type, member.mode = tarfile.DIRTYPE, 0o700
                tf.addfile(member)
            else:
                with open(path, "rb") as body:
                    member.mode, member.size = 0o600, os.fstat(body.fileno()).st_size
                    tf.addfile(member, body)


def file_sha256(path: P) -> tuple[str, int]:
    digest, size = hashlib.sha256(), 0
    with open(path, "rb") as f:
        while chunk := f.read(1024 * 1024):
            digest.update(chunk)
            size += len(chunk)
    return digest.hexdigest(), size


def prune_plan(items: list[tuple[str, str]], keep: int) -> list[str]:
    """(sort key, name) pairs -> names to delete, oldest first; the newest `keep` always stay."""
    if keep < 1:
        fail("invalid_keep")
    ordered = sorted(items)
    return [name for _, name in ordered[: max(0, len(ordered) - keep)]]


def export_name(backup_id: str, captured_at: str) -> str:
    stamp = re.sub(r"[-:]", "", captured_at.split(".")[0]) + "Z"
    return f"brain-{stamp}-{backup_id[len('backup-'):len('backup-') + 8]}.cms"


def sidecar_for(backup_id: str, captured_at: str, plaintext: bytes, cipher: bytes, recipient_sha256: str) -> dict:
    return {
        "backup_id": backup_id,
        "captured_at": captured_at,
        "format": FORMAT,
        "plaintext_bytes": len(plaintext),
        "plaintext_sha256": hashlib.sha256(plaintext).hexdigest(),
        "cipher_bytes": len(cipher),
        "cipher_sha256": hashlib.sha256(cipher).hexdigest(),
        "recipient_sha256": recipient_sha256,
    }


# ---------------------------------------------------------------- host side


class Console:
    """A console session over the host-loopback bridge (osborn-brain-console.socket)."""

    def __init__(self) -> None:
        self.opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
        page = self.opener.open(urllib.request.Request(f"{CONSOLE}/"), timeout=15).read().decode()
        found = re.search(r'name="csrf-token" content="([0-9a-f]+)"', page)
        if not found:
            fail("console_session")
        self.csrf = found.group(1)

    def get(self, path: str) -> dict:
        return json.loads(self.opener.open(urllib.request.Request(f"{CONSOLE}{path}"), timeout=15).read())

    def post(self, path: str) -> dict:
        request = urllib.request.Request(f"{CONSOLE}{path}", data=b"{}", method="POST", headers={
            "Origin": CONSOLE, "X-CSRF-Token": self.csrf, "Content-Type": "application/json"})
        return json.loads(self.opener.open(request, timeout=30).read())


@contextlib.contextmanager
def exclusive(path: P):
    fd = os.open(path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    try:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            fail("export_already_running")
        yield
    finally:
        os.close(fd)


def write_atomic(path: P, body: bytes) -> None:
    temp = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "wb") as f:
        f.write(body)
        f.flush()
        os.fsync(f.fileno())
    os.replace(temp, path)


def encrypt_file(source: P, target: P, recipient: P) -> None:
    """Streamed CMS encryption (indefinite-length DER), so memory stays flat as backups grow."""
    result = subprocess.run(
        ["openssl", "cms", "-encrypt", "-binary", "-stream", "-aes-256-cbc", "-outform", "DER",
         "-in", str(source), "-out", str(target), "-recip", str(recipient)],
        capture_output=True, timeout=900)
    if result.returncode != 0 or not target.is_file() or target.stat().st_size == 0:
        fail("encrypt_failed")


def reclaim_work(out: P) -> list[str]:
    """Remove temp files a terminated run left behind (called under the export lock)."""
    removed = []
    for p in out.iterdir():
        if p.name.startswith(".work-") and p.is_file() and not p.is_symlink():
            p.unlink()
            removed.append(p.name)
    return removed


def prune_internal(keep: int) -> list[str]:
    items = []
    for d in INTERNAL.iterdir():
        if BACKUP_ID.match(d.name) and d.is_dir() and not d.is_symlink():
            try:
                items.append((json.loads((d / "manifest.json").read_text())["captured_at"], d.name))
            except (OSError, ValueError, KeyError):
                continue  # never delete what cannot be identified
    removed = prune_plan(items, keep) if items else []
    for name in removed:
        shutil.rmtree(INTERNAL / name)
    return removed


def prune_exports(keep: int) -> list[str]:
    items = [(p.name, p.name) for p in OUT.iterdir() if EXPORT.match(p.name)]
    removed = prune_plan(items, keep) if items else []
    for name in removed:
        (OUT / name).unlink()
        (OUT / (name[:-4] + ".json")).unlink(missing_ok=True)
    return removed


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--keep", type=int, default=7)
    parser.add_argument("--keep-internal", type=int, default=3)
    parser.add_argument("--timeout", type=int, default=300)
    a = parser.parse_args(argv)
    if os.geteuid() != 0:
        fail("root_required")
    os.umask(0o077)
    OUT.mkdir(mode=0o700, parents=True, exist_ok=True)
    if not RECIPIENT.is_file():
        fail("recipient_missing")
    # systemd stops a timed-out run with SIGTERM; turn it into SystemExit so `finally` removes plaintext.
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))
    with exclusive(LOCK):
        reclaimed = reclaim_work(OUT)
        console = Console()
        previous = console.get("/api/backup/status")["internal"].get("latest_backup_id")
        console.post("/api/backup/internal/create")
        backup_id = wait_for_backup(lambda: console.get("/api/backup/status"), previous, a.timeout)
        directory = INTERNAL / backup_id
        manifest = json.loads((directory / "manifest.json").read_text())
        name = export_name(backup_id, manifest["captured_at"])
        plain, sealed = OUT / f".work-{os.getpid()}.tar.xz", OUT / f".work-{os.getpid()}.cms"
        try:
            build_archive(directory, plain)
            encrypt_file(plain, sealed, RECIPIENT)
            plaintext_sha256, plaintext_bytes = file_sha256(plain)
            cipher_sha256, cipher_bytes = file_sha256(sealed)
            meta = {
                "backup_id": backup_id, "captured_at": manifest["captured_at"], "format": FORMAT,
                "plaintext_bytes": plaintext_bytes, "plaintext_sha256": plaintext_sha256,
                "cipher_bytes": cipher_bytes, "cipher_sha256": cipher_sha256,
                "recipient_sha256": hashlib.sha256(RECIPIENT.read_bytes()).hexdigest(),
            }
            with open(sealed, "rb") as f:
                os.fsync(f.fileno())
            os.replace(sealed, OUT / name)
            write_atomic(OUT / (name[:-4] + ".json"), json.dumps(meta, sort_keys=True).encode())
        finally:
            plain.unlink(missing_ok=True)
            sealed.unlink(missing_ok=True)
        removed_exports = prune_exports(a.keep)
        removed_internal = prune_internal(a.keep_internal)
    print(json.dumps({"status": "exported", "export": name, **meta, "reclaimed_work": reclaimed,
                      "pruned_exports": removed_exports, "pruned_internal": removed_internal}))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except ExportError as refusal:
        print(json.dumps({"status": "refused", "error": refusal.args[0]}))
        sys.exit(2)
