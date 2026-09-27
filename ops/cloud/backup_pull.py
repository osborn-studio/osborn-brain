#!/usr/bin/env python3
"""Pull, verify and restore-drill the cloud Brain's encrypted exports on the owner's Mac (migration M4).

  backup_pull.py pull  --dest <dir> --key <pem> --cert <pem> [--keep 30] [--repo <brain checkout>]
  backup_pull.py drill --export <file.cms> --key <pem> --cert <pem> --work <new dir> [--repo <brain checkout>]

`pull` fetches the newest export from the host through Tencent TAT (18 000-byte chunks, the TAT
output limit is 24 576 characters), checks the ciphertext hash from the sidecar, decrypts it with
the owner's private key, checks the plaintext hash, extracts it privately and runs Brain's own
verifyBackup. Only the ciphertext and sidecar are kept; decrypted data is removed.
`drill` restores an export into an empty directory with Brain's restoreBackup and checks SQLite
integrity, per-table counts against the manifest, the pause state, and that the current Brain
store opens the restored database without changing it; it reports the elapsed time.
"""

from __future__ import annotations

import argparse
import base64
import contextlib
import fcntl
import hashlib
import io
import json
import lzma
import os
import pathlib
import re
import shutil
import signal
import sqlite3
import subprocess
import sys
import tarfile
import time
from contextlib import closing

P = pathlib.Path
REPO = P(__file__).resolve().parent.parent.parent
REMOTE = "/var/backups/osborn-brain"
CHUNK = 18_000
MAX_CIPHER = 512 * 1024**2
EXPORT = re.compile(r"^brain-\d{8}T\d{6}Z-[0-9a-f]{8}\.cms$")
BACKUP_ID = re.compile(r"^backup-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")
FORMAT = "tar+xz, CMS enveloped (AES-256-CBC, RSA recipient), DER"
HEX64 = re.compile(r"^[0-9a-f]{64}$")


class PullError(Exception):
    """A refusal with a stable code."""


def fail(code: str) -> None:
    raise PullError(code)


# ---------------------------------------------------------------- pure functions


def chunk_plan(size: int, chunk: int = CHUNK) -> list[tuple[int, int]]:
    return [(offset, min(chunk, size - offset)) for offset in range(0, size, chunk)]


def newest_export(names: list[str]) -> str | None:
    exports = sorted(n for n in names if EXPORT.match(n))
    return exports[-1] if exports else None


def validate_sidecar(meta: dict) -> None:
    ok = (
        isinstance(meta, dict)
        and isinstance(meta.get("backup_id"), str) and BACKUP_ID.match(meta["backup_id"])
        and meta.get("format") == FORMAT
        and isinstance(meta.get("cipher_bytes"), int) and 0 < meta["cipher_bytes"] <= MAX_CIPHER
        and isinstance(meta.get("plaintext_bytes"), int) and meta["plaintext_bytes"] > 0
        and all(isinstance(meta.get(k), str) and HEX64.match(meta[k]) for k in ("cipher_sha256", "plaintext_sha256", "recipient_sha256"))
        and isinstance(meta.get("captured_at"), str)
    )
    if not ok:
        fail("sidecar_invalid")


def safe_extract(archive: bytes, target: P) -> P:
    """Extract a single backup-<id>/ tree with private modes; refuse anything else."""
    with tarfile.open(fileobj=io.BytesIO(archive), mode="r:") as tf:
        members = tf.getmembers()
        roots = {m.name.split("/")[0] for m in members}
        if len(roots) != 1 or not BACKUP_ID.match(next(iter(roots), "")):
            fail("archive_member_root")
        for m in members:
            parts = m.name.split("/")
            if m.name.startswith("/") or any(p in ("", ".", "..") for p in parts):
                fail("archive_member_path")
            if not (m.isfile() or m.isdir()):
                fail("archive_member_type")
        for m in sorted(members, key=lambda m: m.name):
            dest = target / m.name
            if m.isdir():
                dest.mkdir(mode=0o700)
            else:
                fd = os.open(dest, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
                with os.fdopen(fd, "wb") as out:
                    out.write(tf.extractfile(m).read())
        return target / next(iter(roots))


# ---------------------------------------------------------------- fetchers


class LocalFetcher:
    """Reads exports from a local directory (tests and CI)."""

    def __init__(self, root: P) -> None:
        self.root = root

    def list(self) -> list[str]:
        return sorted(p.name for p in self.root.iterdir())

    def read_text(self, name: str) -> str:
        return (self.root / name).read_text()

    def read_chunk(self, name: str, offset: int, length: int) -> bytes:
        with open(self.root / name, "rb") as f:
            f.seek(offset)
            return f.read(length)


# TAT task states that are not final yet (DELIVER_DELAYED is a documented, recoverable delivery delay).
TAT_PENDING = frozenset({"PENDING", "DELIVERING", "DELIVER_DELAYED", "RUNNING", "START_FAILED_RETRY"})


class TatFetcher:
    """Reads exports from the Daoplatform host through Tencent TAT (read-only commands)."""

    def __init__(self, instance: str = "lhins-cafjip8t", region: str = "ap-singapore", tccli=None, sleep=time.sleep) -> None:
        self.instance, self.region = instance, region
        self._call, self._sleep = tccli, sleep

    def _tccli(self, *args: str) -> dict:
        if self._call is not None:
            return self._call(*args)
        out = subprocess.run(["tccli", *args, "--region", self.region], check=True, capture_output=True, text=True, timeout=120)
        return json.loads(out.stdout)

    def _run(self, script: str) -> str:
        content = base64.b64encode(script.encode()).decode()
        invocation = self._tccli("tat", "RunCommand", "--InstanceIds", json.dumps([self.instance]), "--Content", content,
                                 "--CommandType", "SHELL", "--Timeout", "120", "--SaveCommand", "false")["InvocationId"]
        for _ in range(120):
            self._sleep(2)
            tasks = self._tccli("tat", "DescribeInvocationTasks", "--Filters",
                                json.dumps([{"Name": "invocation-id", "Values": [invocation]}]), "--HideOutput", "false")["InvocationTaskSet"]
            if tasks and tasks[0]["TaskStatus"] not in TAT_PENDING:
                result = tasks[0].get("TaskResult", {})
                if tasks[0]["TaskStatus"] != "SUCCESS" or result.get("ExitCode") != 0:
                    fail("tat_command_failed")
                return base64.b64decode(result.get("Output", "") or b"").decode()
        fail("tat_timeout")
        raise AssertionError  # unreachable

    def list(self) -> list[str]:
        return self._run(f"ls -1 {REMOTE}").split()

    def read_text(self, name: str) -> str:
        if not re.match(r"^brain-\d{8}T\d{6}Z-[0-9a-f]{8}\.json$", name):
            fail("remote_name_invalid")
        return self._run(f"cat {REMOTE}/{name}")

    def read_chunk(self, name: str, offset: int, length: int) -> bytes:
        if not EXPORT.match(name) or length > CHUNK:
            fail("remote_name_invalid")
        return base64.b64decode(self._run(f"tail -c +{offset + 1} {REMOTE}/{name} | head -c {length} | base64 -w0"))


# ---------------------------------------------------------------- operations


def decrypt(cipher: bytes, key: P, cert: P) -> bytes:
    result = subprocess.run(["openssl", "cms", "-decrypt", "-binary", "-inform", "DER", "-inkey", str(key), "-recip", str(cert)],
                            input=cipher, capture_output=True, timeout=300)
    if result.returncode != 0:
        fail("decrypt_failed")
    return result.stdout


def bun_verify(manifest: P, repo: P = REPO, verifier: P | None = None) -> dict:
    """Brain's verifyBackup, from the repository or from the bundled verifier installed outside it."""
    if verifier is not None:
        command = ["bun", "--no-env-file", str(verifier), "verify", str(manifest)]
    else:
        code = f'import {{verifyBackup}} from "{repo}/src/local-console/backup.ts";console.log(JSON.stringify(verifyBackup({json.dumps(str(manifest))})))'
        command = ["bun", "--no-env-file", "-e", code]
    result = subprocess.run(command, capture_output=True, text=True, timeout=300)
    if result.returncode != 0:
        fail("verify_backup_failed")
    return json.loads(result.stdout.strip().splitlines()[-1])


def write_private(path: P, body: bytes) -> None:
    temp = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "wb") as f:
        f.write(body)
        f.flush()
        os.fsync(f.fileno())
    os.replace(temp, path)


@contextlib.contextmanager
def pull_lock(dest: P):
    fd = os.open(dest / ".pull.lock", os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    try:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            fail("pull_already_running")
        yield
    finally:
        os.close(fd)


def reclaim_pull_work(dest: P) -> list[str]:
    """Remove decrypted work a terminated pull left behind (called under the pull lock)."""
    removed = []
    for p in dest.iterdir():
        if re.match(r"^work-\d+$", p.name) and p.is_dir() and not p.is_symlink():
            shutil.rmtree(p)
            removed.append(p.name)
    return removed


def unpack(cipher: bytes, meta: dict, key: P, cert: P, work: P) -> P:
    plaintext = decrypt(cipher, key, cert)
    if hashlib.sha256(plaintext).hexdigest() != meta["plaintext_sha256"]:
        fail("plaintext_sha256")
    extracted = safe_extract(lzma.decompress(plaintext), work)
    if extracted.name != meta["backup_id"]:
        fail("backup_id_mismatch")
    return extracted


def pull(fetcher, dest: P, key: P, cert: P, keep: int = 30, verify=bun_verify) -> dict:
    if keep < 1:
        fail("invalid_keep")
    # Brain's verifyBackup/restoreBackup require absolute paths; normalize before any download.
    dest, key, cert = dest.absolute(), key.absolute(), cert.absolute()
    dest.mkdir(mode=0o700, parents=True, exist_ok=True)
    with pull_lock(dest):
        reclaim_pull_work(dest)
        return _pull_locked(fetcher, dest, key, cert, keep, verify)


def _pull_locked(fetcher, dest: P, key: P, cert: P, keep: int, verify) -> dict:
    remote = fetcher.list()
    name = newest_export(remote)
    if name is None:
        fail("no_remote_export")
    sidecar_name = name[:-4] + ".json"
    if sidecar_name not in remote:
        fail("sidecar_missing")
    meta = json.loads(fetcher.read_text(sidecar_name))
    validate_sidecar(meta)
    local = dest / name
    if local.exists() and hashlib.sha256(local.read_bytes()).hexdigest() == meta["cipher_sha256"]:
        # A run interrupted between the two writes leaves the ciphertext without its sidecar; repair it.
        sidecar = dest / sidecar_name
        try:
            current = json.loads(sidecar.read_text())
        except (OSError, ValueError):
            current = None
        if current != meta:
            write_private(sidecar, json.dumps(meta, sort_keys=True).encode())
        return {"status": "up_to_date", "export": name, "backup_id": meta["backup_id"]}
    started = time.monotonic()
    cipher = b"".join(fetcher.read_chunk(name, offset, length) for offset, length in chunk_plan(meta["cipher_bytes"]))
    if len(cipher) != meta["cipher_bytes"] or hashlib.sha256(cipher).hexdigest() != meta["cipher_sha256"]:
        fail("cipher_sha256")
    work = dest / f"work-{os.getpid()}"
    work.mkdir(mode=0o700)
    try:
        extracted = unpack(cipher, meta, key, cert, work)
        manifest = verify(extracted / "manifest.json")
        if manifest.get("backup_id") != meta["backup_id"] or manifest.get("completeness", {}).get("complete") is not True:
            fail("verify_backup_mismatch")
    finally:
        shutil.rmtree(work, ignore_errors=True)
    write_private(local, cipher)
    write_private(dest / sidecar_name, json.dumps(meta, sort_keys=True).encode())
    exports = sorted(p.name for p in dest.iterdir() if EXPORT.match(p.name))
    for old in exports[: max(0, len(exports) - keep)]:
        (dest / old).unlink()
        (dest / (old[:-4] + ".json")).unlink(missing_ok=True)
    receipt = {"status": "pulled_verified", "export": name, "backup_id": meta["backup_id"], "captured_at": meta["captured_at"],
               "cipher_bytes": meta["cipher_bytes"], "seconds": round(time.monotonic() - started, 1)}
    with open(dest / "receipts.jsonl", "a") as log:
        log.write(json.dumps({**receipt, "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}) + "\n")
    return receipt


def drill_verdict(report: dict) -> str:
    """Every stated check decides the verdict; an unpaused restore could resume paid work on start."""
    ok = (report["integrity"] == "ok" and not report["count_mismatches"] and report["store_opens"]
          and report["store_left_db_unchanged"] and report["paused"])
    return "restore_verified" if ok else "restore_failed"


def logical_fingerprint(db_path: P) -> str:
    """Schema, stable headers and every row, streamed. The journal mode is deliberately excluded:
    opening Brain's store switches a backup's rollback-journal image to WAL without changing data."""
    digest = hashlib.sha256()
    with closing(sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)) as db:
        for key in ("user_version", "application_id", "page_size", "auto_vacuum"):
            digest.update(repr(db.execute(f"pragma {key}").fetchone()).encode())
        tables = list(db.execute("select type, name, tbl_name, sql from sqlite_master order by type, name"))
        for row in tables:
            digest.update(repr(row).encode())
        for kind, name, _, _ in tables:
            if kind != "table":
                continue
            quoted = '"' + name.replace('"', '""') + '"'
            for row in db.execute(f"select * from {quoted}"):
                digest.update(repr(row).encode())
                digest.update(b"\n")
    return digest.hexdigest()


def table_counts(db_path: P) -> dict[str, int]:
    with closing(sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)) as db:
        names = [r[0] for r in db.execute("select name from sqlite_master where type='table'")]
        return {n: db.execute(f'select count(*) from "{n}"').fetchone()[0] for n in names}


def drill(export: P, key: P, cert: P, work: P, repo: P = REPO) -> dict:
    """Restore an export into `work` (must not exist) and check it end to end."""
    started = time.monotonic()
    export, key, cert, work, repo = export.absolute(), key.absolute(), cert.absolute(), work.absolute(), repo.absolute()
    meta = json.loads(export.with_suffix(".json").read_text())
    validate_sidecar(meta)
    cipher = export.read_bytes()
    if hashlib.sha256(cipher).hexdigest() != meta["cipher_sha256"]:
        fail("cipher_sha256")
    work.mkdir(mode=0o700)
    (work / "extract").mkdir(mode=0o700)
    extracted = unpack(cipher, meta, key, cert, work / "extract")
    restored = work / "restored"
    code = (f'import {{restoreBackup}} from "{repo}/src/local-console/backup.ts";'
            f'console.log(JSON.stringify(restoreBackup({json.dumps(str(extracted / "manifest.json"))},{json.dumps(str(restored))}).manifest))')
    result = subprocess.run(["bun", "--no-env-file", "-e", code], capture_output=True, text=True, timeout=300)
    if result.returncode != 0:
        fail("restore_failed")
    manifest = json.loads(result.stdout.strip().splitlines()[-1])
    db = restored / "brain.sqlite"
    with closing(sqlite3.connect(f"file:{db}?mode=ro", uri=True)) as conn:
        integrity = conn.execute("pragma integrity_check").fetchone()[0]
        paused = conn.execute("select pause_intent from control where singleton = 1").fetchone()[0] == 1
    counts = table_counts(db)
    expected = manifest["watermarks"]["counts"]
    mismatched = sorted(t for t, n in expected.items() if counts.get(t) != n)
    # The current Brain store must open the restored data without changing it (on a copy).
    probe = work / "probe.sqlite"
    shutil.copyfile(db, probe)
    before = logical_fingerprint(probe)
    code = (f'import {{LocalConsoleStore}} from "{repo}/src/local-console/store.ts";'
            f'const s=new LocalConsoleStore({{path:{json.dumps(str(probe))},snapshots:{json.dumps(str(work / "snapshots"))}}});s.close();console.log("opened")')
    opened = subprocess.run(["bun", "--no-env-file", "-e", code], capture_output=True, text=True, timeout=300)
    report = {
        "backup_id": meta["backup_id"], "captured_at": meta["captured_at"],
        "integrity": integrity, "tables_checked": len(expected), "count_mismatches": mismatched,
        "paused": paused, "store_opens": opened.returncode == 0,
        "store_left_db_unchanged": opened.returncode == 0 and logical_fingerprint(probe) == before,
        "restored_to": str(restored), "seconds": round(time.monotonic() - started, 1),
    }
    return {"status": drill_verdict(report), **report}


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="mode", required=True)
    for name in ("pull", "drill"):
        p = sub.add_parser(name)
        p.add_argument("--key", required=True)
        p.add_argument("--cert", required=True)
        p.add_argument("--repo", default=str(REPO))
    sub.choices["pull"].add_argument("--dest", required=True)
    sub.choices["pull"].add_argument("--keep", type=int, default=30)
    sub.choices["pull"].add_argument("--verifier", help="bundled backup-verifier.js (used instead of --repo)")
    sub.choices["drill"].add_argument("--export", required=True)
    sub.choices["drill"].add_argument("--work", required=True)
    a = parser.parse_args(argv)
    # launchd stops jobs with SIGTERM (logout, shutdown); turn it into SystemExit so decrypted work is removed.
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))
    try:
        if a.mode == "pull":
            verifier = P(a.verifier).absolute() if a.verifier else None
            result = pull(TatFetcher(), P(a.dest), P(a.key), P(a.cert), a.keep,
                          verify=lambda m: bun_verify(m, P(a.repo), verifier))
        else:
            result = drill(P(a.export), P(a.key), P(a.cert), P(a.work), P(a.repo))
    except PullError as refusal:
        print(json.dumps({"status": "refused", "error": refusal.args[0]}))
        return 2
    print(json.dumps(result))
    return 0 if result["status"] in ("pulled_verified", "up_to_date", "restore_verified") else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
